import React, { useState, forwardRef, useImperativeHandle } from 'react';
import { useQuery } from '@tanstack/react-query';
import jsPDF from 'jspdf';
import { base44 } from '@/api/base44Client';
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Loader2, FileText } from "lucide-react";
import { formatPHDateTime, formatPHDateShort } from '@/lib/dateUtils';
import PhotoThumb from '@/components/audit/PhotoThumb';
import { normalizeChecklistCategory, isQaConductedTemplate } from '@/lib/checklistCategories';
import { formatScore, answerCounts, submissionScore, auditResult, itemPoints, STORE_PASS_THRESHOLD } from '@/lib/auditScore';
import { drawPdfText, splitPdfText } from '@/lib/pdfText';
import { QA_LOGO_URL, brandLogoUrl, drawQaPdfHeader } from '@/lib/qaPdfHeader';
import { auditTypeLabel, isWalkthrough, walkthroughNotes } from '@/lib/auditTypes';
import SubmissionCaparPanel from '@/components/capar/SubmissionCaparPanel';

const isHeicUrl = (url = '') => /\.heic($|\?)/i.test(url);

async function fetchImageBase64(url) {
  // HEIC cannot be decoded by jsPDF — skip to avoid crashing the export.
  if (isHeicUrl(url)) return null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    const resp = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!resp.ok) return null;
    const blob = await resp.blob();
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

const ROMAN_NUMERAL_VALUES = [
  [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'],
  [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'],
  [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
];
function toRomanNumeral(num) {
  let n = num;
  let result = '';
  for (const [value, symbol] of ROMAN_NUMERAL_VALUES) {
    while (n >= value) {
      result += symbol;
      n -= value;
    }
  }
  return result;
}

// A note the way it was typed — QA lay theirs out with line breaks, blank
// lines and indents — minus blank lines before or after it.
const noteText = (value) => String(value || '').replace(/^\s*\n/, '').trimEnd();

export function ScoreBadge({ score }) {
  if (score == null) return null;
  const color = score >= 80 ? 'bg-green-100 text-green-700' : score >= 50 ? 'bg-yellow-100 text-yellow-700' : 'bg-red-100 text-red-700';
  return <Badge className={`${color} border-0 font-bold text-base px-3 py-1`}>{formatScore(score)}</Badge>;
}

// PASS / FAIL against the checklist's pass mark, or N/A for a checklist
// that isn't graded pass/fail — see auditResult().
export function AuditResultBadge({ result }) {
  if (!result) return null;
  const color = result === 'PASS' ? 'bg-green-100 text-green-700' : result === 'FAIL' ? 'bg-red-100 text-red-700' : 'bg-slate-100 text-slate-600';
  return <Badge className={`${color} border-0 font-bold`}>{result}</Badge>;
}

const SubmissionDetail = forwardRef(function SubmissionDetail(
  { submission: listedSubmission, templates, user, hideExportButton, onExportingChange },
  ref
) {
  // Dashboards list submissions without their photo lists and notes (see
  // AUDIT_SUBMISSION_FIELDS in base44Client), so fetch the full row when one
  // of those is opened. If that fetch fails, fall back to the listed row
  // rather than spinning forever.
  const isPartial = listedSubmission.item_photos === undefined;
  const fullQuery = useQuery({
    queryKey: ['audit-submission-full', listedSubmission.id],
    queryFn: () => base44.entities.AuditSubmission.get(listedSubmission.id),
    enabled: isPartial,
  });
  const loadingFull = isPartial && fullQuery.isPending;
  const submission = isPartial ? { ...listedSubmission, ...(fullQuery.data || {}) } : listedSubmission;
  const template = templates.find(t => t.id === submission.template_id);
  // A walkthrough has a note per section instead of graded answers.
  const walkthrough = isWalkthrough(submission);
  const notes = walkthrough ? walkthroughNotes(template, submission) : [];
  const counts = answerCounts(submission);
  const score = submissionScore(submission);
  const isQaViewer = user?.user_type === 'admin' || user?.department_name === 'Quality Assurance';
  const isMysteryShopperTemplate = normalizeChecklistCategory(template?.checklist_category) === 'mystery_shopper';
  // QA/admin default to the full item-by-item scored breakdown (they need
  // it to grade and verify) but can switch to the same summary a store sees
  // via the toggle below — e.g. to generate that condensed version
  // themselves. A store viewer has no toggle: summary is the only option.
  const qualifiesForSummary = !!template?.requires_audit_type && !isMysteryShopperTemplate && !walkthrough;
  // QA checklists don't record location — also hidden for older QA
  // submissions that captured one before that changed.
  const showLocation = !!submission.location && !template?.requires_audit_type;
  // A Mystery Shopper audit's date is the day the shopper visited (picked
  // on the form), not when it was uploaded — shown as a plain date since
  // there's no real time of day behind it.
  const auditDateLabel = isMysteryShopperTemplate ? 'Date Conducted' : 'Date';
  const auditDateText = isMysteryShopperTemplate
    ? formatPHDateShort(submission.submission_date || submission.created_date)
    : formatPHDateTime(submission.submission_date || submission.created_date);
  const [viewMode, setViewMode] = useState('detailed');
  const useSummaryView = qualifiesForSummary && (!isQaViewer || viewMode === 'summary');
  const sectionsWithDeviations = (template?.sections || []).map(sec => {
    let deviationCounter = 0;
    const items = (sec.items || []).map(item => {
      const isNo = submission.answers?.[item.id] === 'NO';
      return { item, isNo, num: isNo ? ++deviationCounter : null };
    });
    const failedItems = items.filter(i => i.isNo);
    return {
      sec,
      items,
      hasDeviation: failedItems.length > 0,
    };
  });
  const [exportingPdf, setExportingPdfState] = useState(false);
  const setExportingPdf = (val) => {
    setExportingPdfState(val);
    onExportingChange?.(val);
  };

  const handleExportPdf = async () => {
    // Exporting before the full row arrives would print a PDF without its
    // photos and notes.
    if (loadingFull) return;
    setExportingPdf(true);
    try {
      // Letter, the paper QA prints on: an A4 page printed on Letter loses
      // its bottom edge (the last lines and the page footer), while a Letter
      // page still prints whole on A4.
      const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'letter' });
      const pageW = doc.internal.pageSize.getWidth();
      const pageH = doc.internal.pageSize.getHeight();
      const margin = 12;
      const contentW = pageW - margin * 2;
      const brandLogoSrc = brandLogoUrl(submission.brand);
      const [qaLogo, brandLogo] = await Promise.all([
        fetchImageBase64(QA_LOGO_URL),
        brandLogoSrc ? fetchImageBase64(brandLogoSrc) : null,
      ]);

      let y = 8;

      const addPageIfNeeded = (needed = 10) => {
        if (y + needed > pageH - 10) {
          doc.addPage();
          y = 12;
        }
      };

      // Wrapped text, a page's worth at a time: lines that don't fit above
      // the footer carry on to the next page, rather than the whole block
      // being drawn in one go and running over the footer. `top` is the gap
      // from y to the first baseline, `bottom` the gap left below the last;
      // `fill` paints a background behind each page's share of the lines.
      const drawLines = (lines, x, { top = 4, bottom = 2, fill } = {}) => {
        const lineH = (doc.getFontSize() * doc.getLineHeightFactor()) / doc.internal.scaleFactor;
        let rest = lines;
        while (rest.length) {
          addPageIfNeeded(top + bottom);
          const fits = Math.max(1, Math.floor((pageH - 10 - y - top - bottom) / lineH) + 1);
          const part = rest.slice(0, fits);
          rest = rest.slice(part.length);
          const height = top + (part.length - 1) * lineH + bottom;
          if (fill) {
            doc.setFillColor(...fill);
            doc.rect(margin, y, contentW, height, 'F');
          }
          drawPdfText(doc, part, x, y + top);
          y += height;
          if (rest.length) {
            doc.addPage();
            y = 12;
          }
        }
      };

      // QA logo left, the brand's logo right, the title between them. The
      // line under the company name reads Quality Assurance whoever exports.
      y = drawQaPdfHeader(doc, {
        margin,
        top: y,
        qaLogo,
        brandLogo,
        heading: submission.template_title || 'Audit Form',
      });

      // Summary row — Submitted by / Branch / Date each have a fixed-width
      // slot since they share one row; a long value wraps onto extra lines
      // within its own column (jsPDF text has no auto-wrap/clip of its own,
      // so without this it would run straight into the next field) rather
      // than being cut off. The row grows to fit whichever field wraps the
      // most. Location gets its own full-width row inside the same bordered
      // container instead of a separate block below it.
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      const submittedByWrapped = splitPdfText(doc, submission.submitted_by_name || submission.submitted_by_email || '-', 48);
      const brandWrapped = submission.brand ? splitPdfText(doc, submission.brand, 74) : [];

      const hasLocation = showLocation;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      const locationWrapped = hasLocation ? splitPdfText(doc, submission.location, contentW - 26) : [];
      const firstRowLines = Math.max(1, submittedByWrapped.length, brandWrapped.length);
      const firstRowHeight = Math.max(16, 9 + firstRowLines * 4);
      const locationRowHeight = hasLocation ? (locationWrapped.length * 4 + 6) : 0;
      const boxHeight = firstRowHeight + locationRowHeight;

      doc.setDrawColor(226, 232, 240);
      doc.setFillColor(248, 250, 252);
      doc.roundedRect(margin, y, contentW, boxHeight, 2, 2, 'FD');

      // The grade isn't up here: the average and NCF come after the Areas
      // of Concern at the end.
      const drawInfoField = (label, value, x) => {
        doc.setTextColor(100, 116, 139);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.5);
        doc.text(label, x, y + 5);
        doc.setTextColor(30, 41, 59);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(8);
        drawPdfText(doc, value, x, y + 10);
      };
      drawInfoField('Submitted by', submittedByWrapped, margin + 4);
      if (submission.brand) drawInfoField('Branch / Brand', brandWrapped, margin + 56);
      drawInfoField(auditDateLabel, auditDateText, pageW - margin - 55);

      // YES/NO/NA item counts, on the detailed export only (a walkthrough
      // has none).
      if (!useSummaryView && !walkthrough) {
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(8);
        doc.setTextColor(22, 163, 74);
        doc.text(`YES: ${counts.yes}`, pageW - margin - 6, y + 5, { align: 'right' });
        doc.setTextColor(239, 68, 68);
        doc.text(`NO: ${counts.no}`, pageW - margin - 6, y + 10, { align: 'right' });
        doc.setTextColor(148, 163, 184);
        doc.text(`N/A: ${counts.na}`, pageW - margin - 6, y + 15, { align: 'right' });
      }

      if (hasLocation) {
        doc.setDrawColor(226, 232, 240);
        doc.line(margin + 4, y + firstRowHeight, margin + contentW - 4, y + firstRowHeight);
        doc.setTextColor(100, 116, 139);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.5);
        doc.text('Location', margin + 4, y + firstRowHeight + 5);
        doc.setTextColor(30, 41, 59);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(8);
        drawPdfText(doc, locationWrapped, margin + 22, y + firstRowHeight + 5);
      }

      y += boxHeight + 4;

      if (walkthrough) {
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(8);
        doc.setTextColor(51, 65, 85);
        doc.text('AUDIT TYPE: WALKTHROUGH', margin + 1, y + 3);
        doc.setFont('helvetica', 'normal');
        y += 8;
      }

      // Item photos — shared by both the detailed and summary section renderers below
      const drawItemPhotoGrid = async (urls) => {
        const imgW = 30, imgH = 22, gap = 3;
        addPageIfNeeded(imgH + 4);
        let px = margin + 2;
        for (const url of urls) {
          if (px + imgW > pageW - margin) {
            px = margin + 2;
            y += imgH + gap;
            addPageIfNeeded(imgH + 4);
          }
          const b64 = await fetchImageBase64(url);
          if (b64) {
            try { doc.addImage(b64, 'JPEG', px, y, imgW, imgH); }
            catch { /* unsupported format — leave blank slot */ }
          } else {
            // Placeholder for missing/unsupported photo so the slot isn't invisible
            doc.setFillColor(241, 245, 249);
            doc.rect(px, y, imgW, imgH, 'F');
            doc.setDrawColor(203, 213, 225);
            doc.rect(px, y, imgW, imgH, 'S');
            doc.setTextColor(148, 163, 184);
            doc.setFont('helvetica', 'normal');
            doc.setFontSize(6);
            doc.text(isHeicUrl(url) ? 'HEIC' : 'N/A', px + imgW / 2, y + imgH / 2, { align: 'center' });
          }
          px += imgW + gap;
        }
        y += imgH + 4;
      };

      // A section heading, with room for its first line so it isn't left
      // alone at the foot of a page.
      const drawSectionHeading = (title) => {
        addPageIfNeeded(20);
        doc.setFillColor(241, 245, 249);
        doc.setDrawColor(226, 232, 240);
        doc.roundedRect(margin, y, contentW, 8, 1.5, 1.5, 'FD');
        doc.setTextColor(51, 65, 85);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(8);
        drawPdfText(doc, title?.toUpperCase() || '', margin + 3, y + 5.5);
        y += 10;
      };

      // Sections
      if (walkthrough) {
        // Only the sections QA wrote a note for.
        if (!notes.length) {
          addPageIfNeeded(8);
          doc.setTextColor(100, 116, 139);
          doc.setFont('helvetica', 'italic');
          doc.setFontSize(8);
          doc.text('No notes added.', margin + 2, y + 4);
          y += 8;
        }
        for (const { section, note } of notes) {
          drawSectionHeading(section.title);
          doc.setTextColor(30, 41, 59);
          doc.setFont('helvetica', 'normal');
          doc.setFontSize(8.5);
          drawLines(splitPdfText(doc, noteText(note), contentW - 4), margin + 2, { top: 3.5, bottom: 2 });
          y += 4;
        }
      } else if (template?.sections) {
        for (const { sec, items, hasDeviation } of sectionsWithDeviations) {
          drawSectionHeading(sec.title);

          if (useSummaryView) {
            if (!hasDeviation) {
              addPageIfNeeded(6);
              doc.setTextColor(100, 116, 139);
              doc.setFont('helvetica', 'italic');
              doc.setFontSize(8);
              doc.text('No noted deviation.', margin + 2, y + 4);
              y += 8;
            } else {
              // Each finding is QA's own note on it, numbered per area — not
              // the checklist question it was raised under.
              for (const { item, num } of items.filter(i => i.isNo)) {
                const note = noteText(submission.no_comments?.[item.id]);
                const numeral = `${toRomanNumeral(num)}.`;
                doc.setFontSize(8);
                doc.setFont('helvetica', 'bold');
                const indent = doc.getTextWidth(numeral) + 1.5;
                doc.setFont('helvetica', note ? 'normal' : 'italic');
                const noteLines = splitPdfText(doc, note || 'No notes added.', contentW - 4 - indent);
                // The numeral goes on the same page as the note's first line.
                addPageIfNeeded(6);
                doc.setTextColor(30, 30, 30);
                doc.setFont('helvetica', 'bold');
                doc.text(numeral, margin + 2, y + 4);
                doc.setFont('helvetica', note ? 'normal' : 'italic');
                if (!note) doc.setTextColor(100, 116, 139);
                drawLines(noteLines, margin + 2 + indent);

                const itemPhotoUrls = submission.item_photos?.[item.id];
                if (itemPhotoUrls?.length) await drawItemPhotoGrid(itemPhotoUrls);
                y += 2;
              }
            }
          } else {
            for (const [idx, item] of (sec.items || []).entries()) {
              const ans = submission.answers?.[item.id];
              doc.setFont('helvetica', 'normal');
              doc.setFontSize(8);
              const label = `${idx + 1}. ${item.label}`;
              const wrappedLabel = splitPdfText(doc, label, contentW - 25);
              // Taller for a question that wraps, so the background, the
              // divider and the page-break check cover every line of it.
              const rowH = 8 + (wrappedLabel.length - 1) * 3.5;
              addPageIfNeeded(rowH + 2);

              const bg = idx % 2 === 0 ? [255, 255, 255] : [248, 250, 252];
              doc.setFillColor(...bg);
              doc.rect(margin, y, contentW, rowH, 'F');
              doc.setDrawColor(230, 230, 230);
              doc.line(margin, y + rowH, margin + contentW, y + rowH);

              doc.setTextColor(60, 60, 60);
              drawPdfText(doc, wrappedLabel, margin + 2, y + 5);

              // Answer badge
              if (ans) {
                const badgeColor = ans === 'YES' ? [220, 252, 231] : ans === 'NO' ? [254, 226, 226] : [241, 245, 249];
                const textColor = ans === 'YES' ? [21, 128, 61] : ans === 'NO' ? [185, 28, 28] : [100, 116, 139];
                doc.setFillColor(...badgeColor);
                doc.roundedRect(pageW - margin - 15, y + 1.5, 13, 5, 1.5, 1.5, 'F');
                doc.setTextColor(...textColor);
                doc.setFont('helvetica', 'bold');
                doc.setFontSize(7);
                doc.text(ans === 'NA' ? 'N/A' : ans, pageW - margin - 8.5, y + 5.5, { align: 'center' });
              }

              y += rowH;

              // NO comment
              const noComment = noteText(submission.no_comments?.[item.id]);
              if (ans === 'NO' && noComment) {
                doc.setTextColor(220, 38, 38);
                doc.setFont('helvetica', 'italic');
                doc.setFontSize(7);
                const commentWrapped = splitPdfText(doc, `  >> ${noComment}`, contentW - 4);
                drawLines(commentWrapped, margin + 2, { top: 3.5, bottom: 1.5, fill: [254, 242, 242] });
                y += 2;
              }

              // Item photos
              const itemPhotoUrls = submission.item_photos?.[item.id];
              if (itemPhotoUrls?.length) await drawItemPhotoGrid(itemPhotoUrls);
            }
          }
          y += 4;
        }
      }

      // Areas of Concern: each section's YES / NO / N/A in points (an item
      // worth 5 counts 5), the totals the score is worked out from, so the
      // Total row's YES ÷ (YES + NO) is the average under it.
      // A walkthrough isn't graded: no Areas of Concern, Average or NCF.
      const areaRows = (walkthrough ? [] : template?.sections || [])
        .filter(sec => sec.items?.length)
        .map(sec => {
          const row = { title: sec.title || '', yes: 0, no: 0, na: 0 };
          for (const item of sec.items) {
            const key = { YES: 'yes', NO: 'no', NA: 'na' }[submission.answers?.[item.id]];
            if (key) row[key] += itemPoints(item);
          }
          return row;
        });
      if (areaRows.length) {
        const total = areaRows.reduce(
          (sum, row) => ({ yes: sum.yes + row.yes, no: sum.no + row.no, na: sum.na + row.na }),
          { yes: 0, no: 0, na: 0 },
        );
        const points = (value) => String(Math.round(value * 100) / 100);
        const numW = 20;
        const titleW = contentW - numW * 3;
        const rowH = 7;
        const drawRow = (titleLines, values, { height, fill, bold }) => {
          if (fill) {
            doc.setFillColor(...fill);
            doc.rect(margin, y, contentW, height, 'F');
          }
          doc.setDrawColor(226, 232, 240);
          doc.rect(margin, y, contentW, height, 'S');
          for (let i = 0; i < 3; i++) {
            const x = margin + titleW + numW * i;
            doc.line(x, y, x, y + height);
          }
          doc.setTextColor(51, 65, 85);
          doc.setFont('helvetica', bold ? 'bold' : 'normal');
          doc.setFontSize(8);
          drawPdfText(doc, titleLines, margin + 3, y + 4.6);
          values.forEach((value, i) => {
            doc.text(value, margin + titleW + numW * i + numW / 2, y + height / 2 + 1.1, { align: 'center' });
          });
          y += height;
        };
        const drawHeading = () => drawRow(['AREAS OF CONCERN'], ['YES', 'NO', 'N/A'], { height: rowH, fill: [241, 245, 249], bold: true });
        // A row that doesn't fit carries on to the next page under the
        // column headings again.
        const drawArea = (title, values, { fill, bold } = {}) => {
          doc.setFont('helvetica', bold ? 'bold' : 'normal');
          doc.setFontSize(8);
          const titleLines = splitPdfText(doc, title, titleW - 6);
          const lineH = (doc.getFontSize() * doc.getLineHeightFactor()) / doc.internal.scaleFactor;
          const height = rowH + (titleLines.length - 1) * lineH;
          if (y + height > pageH - 10) {
            doc.addPage();
            y = 12;
            drawHeading();
          }
          drawRow(titleLines, values, { height, fill, bold });
        };

        // The headings and the first areas start on the same page.
        addPageIfNeeded(rowH * 3 + 2);
        drawHeading();
        areaRows.forEach((row, idx) => drawArea(
          row.title.toUpperCase(),
          [row.yes, row.no, row.na].map(points),
          { fill: idx % 2 ? [248, 250, 252] : null },
        ));
        drawArea('TOTAL', [total.yes, total.no, total.na].map(points), { fill: [241, 245, 249], bold: true });
        y += 3;
      }

      // Average and NCF (the number of items marked NO). Store checklists
      // pass at 95% whatever their template says, as on the Audit Dashboard.
      const result = isQaConductedTemplate(template)
        ? auditResult(score, template)
        : (score == null || score === '' ? null : Number(score) >= STORE_PASS_THRESHOLD ? 'PASS' : 'FAIL');
      const average = formatScore(score) || '-';
      const averageText = result === 'PASS' ? `PASSED ${average}`
        : result === 'FAIL' ? `FAILED ${average}`
        : result === 'N/A' ? `${average} (NOT GRADED)`
        : average;
      const averageColor = result === 'PASS' ? [21, 128, 61] : result === 'FAIL' ? [185, 28, 28] : [30, 41, 59];
      if (!walkthrough) {
        addPageIfNeeded(14);
        doc.setFillColor(248, 250, 252);
        doc.setDrawColor(226, 232, 240);
        doc.roundedRect(margin, y, contentW, 11, 1.5, 1.5, 'FD');
        doc.line(margin + contentW / 2, y + 2, margin + contentW / 2, y + 9);
        const drawTotal = (label, value, color, x) => {
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(8);
          doc.setTextColor(100, 116, 139);
          doc.text(label, x, y + 7);
          const valueX = x + doc.getTextWidth(label) + 2.5;
          doc.setFontSize(10.5);
          doc.setTextColor(...color);
          doc.text(value, valueX, y + 7.1);
        };
        drawTotal('AVERAGE:', averageText, averageColor, margin + 5);
        drawTotal('NCF:', String(counts.no), [30, 41, 59], margin + contentW / 2 + 5);
        y += 11 + 6;
      }

      // Extra fields
      const addTextField = (label, value) => {
        const text = noteText(value);
        if (!text) return;
        // The label plus the first line, so the label isn't left alone at
        // the foot of a page.
        addPageIfNeeded(14);
        doc.setTextColor(100, 116, 139);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(7);
        doc.text(label.toUpperCase(), margin, y + 4);
        y += 6;
        doc.setTextColor(60, 60, 60);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        drawLines(splitPdfText(doc, text, contentW), margin, { bottom: 4 });
      };

      addTextField('Others', submission.others);
      addTextField('Concerns and Recommendations', submission.concerns_recommendations);
      addTextField('Updates', submission.updates);

      // Deviation photos
      const addPhotos = async (label, urls) => {
        if (!urls?.length) return;
        const imgW = 42, imgH = 32, gap = 4;
        // The label and the first row of photos start on the same page.
        addPageIfNeeded(8 + imgH + 4);
        doc.setTextColor(100, 116, 139);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(7);
        doc.text(label.toUpperCase(), margin, y + 4);
        y += 8;
        let x = margin;
        for (const url of urls) {
          addPageIfNeeded(imgH + 4);
          const b64 = await fetchImageBase64(url);
          if (b64) {
            try { doc.addImage(b64, 'JPEG', x, y, imgW, imgH); }
            catch { /* unsupported format — skip */ }
          }
          x += imgW + gap;
          if (x + imgW > pageW - margin) {
            x = margin;
            y += imgH + gap;
          }
        }
        if (x > margin) y += imgH + 6;
      };

      await addPhotos('Deviations', submission.deviations_photo_urls);
      await addPhotos('Updates Attachment', submission.updates_attachment_urls);

      // Signatures
      const hasSigs = submission.signature1_photo_url || submission.signature1_name || submission.signature2_photo_url || submission.signature2_name;
      if (hasSigs) {
        addPageIfNeeded(40);
        doc.setTextColor(100, 116, 139);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(7);
        doc.text('SIGNATURES', margin, y + 4);
        y += 8;

        const sigW = (contentW - 8) / 2;
        for (const [i, sig] of [
          { photo: submission.signature1_photo_url, name: submission.signature1_name, pos: submission.signature1_position },
          { photo: submission.signature2_photo_url, name: submission.signature2_name, pos: submission.signature2_position },
        ].entries()) {
          const sx = margin + i * (sigW + 8);
          doc.setDrawColor(200, 200, 200);
          doc.rect(sx, y, sigW, 36, 'S');
          if (sig.photo) {
            const b64 = await fetchImageBase64(sig.photo);
            if (b64) {
              try { doc.addImage(b64, 'PNG', sx + 2, y + 2, sigW - 4, 22); }
              catch { /* unsupported format — skip */ }
            }
          }
          doc.setTextColor(30, 30, 30);
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(8);
          drawPdfText(doc, sig.name || '', sx + sigW / 2, y + 28, { align: 'center' });
          doc.setFont('helvetica', 'normal');
          doc.setFontSize(7);
          doc.setTextColor(100, 116, 139);
          drawPdfText(doc, sig.pos || '', sx + sigW / 2, y + 33, { align: 'center' });
        }
        y += 42;
      }

      // Footer on every page: accent line and page numbers
      const totalPages = doc.internal.getNumberOfPages();
      for (let p = 1; p <= totalPages; p++) {
        doc.setPage(p);
        doc.setDrawColor(226, 232, 240);
        doc.line(margin, pageH - 8, pageW - margin, pageH - 8);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7);
        doc.setTextColor(148, 163, 184);
        doc.text(`Page ${p} of ${totalPages}`, pageW - margin, pageH - 4, { align: 'right' });
      }

      const filename = `${submission.template_title || 'audit'}_${formatPHDateShort(submission.submission_date || submission.created_date)}.pdf`.replace(/\s+/g, '_').replace(/\//g, '-');
      doc.save(filename);
    } finally {
      setExportingPdf(false);
    }
  };

  useImperativeHandle(ref, () => ({ exportPdf: handleExportPdf, exportingPdf }));

  if (loadingFull) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <Card className="border-2 border-slate-200">
        <CardContent className="p-5 flex flex-wrap gap-6 items-center">
          {walkthrough
            ? <Badge className="bg-slate-100 text-slate-700 border-0 font-bold">Walkthrough</Badge>
            : <ScoreBadge score={score} />}
          {submission.is_draft && (
            <>
              {!walkthrough && <AuditResultBadge result={auditResult(score, template)} />}
              <Badge className="bg-amber-100 text-amber-700 border-0 font-bold">Draft — not yet submitted</Badge>
            </>
          )}
          <div>
            <p className="text-xs text-slate-500">Submitted by</p>
            <p className="font-semibold text-slate-900">{submission.submitted_by_name || submission.submitted_by_email}</p>
          </div>
          {submission.brand && (
            <div>
              <p className="text-xs text-slate-500">Branch / Brand</p>
              <p className="font-semibold text-slate-900">{submission.brand}</p>
            </div>
          )}
          {submission.audit_type && (
            <div>
              <p className="text-xs text-slate-500">Audit Type</p>
              <p className="font-semibold text-slate-900">{auditTypeLabel(submission.audit_type)}</p>
            </div>
          )}
          {submission.visit_number && (
            <div>
              <p className="text-xs text-slate-500">Visit</p>
              <p className="font-semibold text-slate-900 capitalize">{submission.visit_number} Visit</p>
            </div>
          )}
          {submission.commitment_date && (
            <div>
              <p className="text-xs text-slate-500">Commitment Date</p>
              <p className="font-semibold text-slate-900">{formatPHDateShort(submission.commitment_date)}</p>
            </div>
          )}
          <div>
            <p className="text-xs text-slate-500">{auditDateLabel}</p>
            <p className="font-semibold text-slate-900">{auditDateText}</p>
          </div>
          {showLocation && (
            <div>
              <p className="text-xs text-slate-500">Location</p>
              <p className="font-semibold text-slate-900">{submission.location}</p>
            </div>
          )}
          {!walkthrough && (
            <div className="flex gap-3 text-sm">
              <span className="text-green-600 font-bold">✓ {counts.yes} YES</span>
              <span className="text-red-500 font-bold">✗ {counts.no} NO</span>
              <span className="text-slate-400 font-bold">— {counts.na} N/A</span>
            </div>
          )}
          <div className="ml-auto flex items-center gap-3">
            {qualifiesForSummary && isQaViewer && (
              <div className="flex items-center rounded-lg border border-slate-200 bg-slate-50 p-0.5">
                <button
                  type="button"
                  onClick={() => setViewMode('detailed')}
                  className={`px-3 py-1 text-xs font-semibold rounded-md transition-colors ${viewMode === 'detailed' ? 'bg-white shadow-sm text-slate-900' : 'text-slate-500 hover:text-slate-700'}`}
                >
                  Detailed
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('summary')}
                  className={`px-3 py-1 text-xs font-semibold rounded-md transition-colors ${viewMode === 'summary' ? 'bg-white shadow-sm text-slate-900' : 'text-slate-500 hover:text-slate-700'}`}
                >
                  Summary
                </button>
              </div>
            )}
            {!hideExportButton && (
              <Button onClick={handleExportPdf} disabled={exportingPdf} className="bg-[#1fd655] hover:bg-[#1bc14c] text-slate-900 font-bold gap-2">
                {exportingPdf ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileText className="w-4 h-4" />}
                Export PDF
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {/* A failed QA audit's CAPAR: where it stands, or (QA) send one */}
      <SubmissionCaparPanel submission={submission} template={template} user={user} />

      {walkthrough ? (
        <Card className="border-2 border-slate-200">
          <CardContent className="p-5 space-y-5">
            {notes.length === 0 ? (
              <p className="text-sm text-slate-500 italic">No notes added.</p>
            ) : notes.map(({ section, note }) => (
              <div key={section.id}>
                <p className="text-sm font-bold uppercase tracking-wide text-[#1fd655] mb-1.5">{section.title}</p>
                <p className="text-sm text-slate-800 whitespace-pre-wrap break-words">{noteText(note)}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      ) : useSummaryView ? (
        <Card className="border-2 border-slate-200">
          <CardContent className="p-5 space-y-5">
            {sectionsWithDeviations.map(({ sec, items, hasDeviation }) => (
              <div key={sec.id}>
                <p className="text-sm font-bold uppercase tracking-wide text-[#1fd655] mb-1.5">{sec.title}</p>
                {!hasDeviation ? (
                  <p className="text-sm text-slate-500 italic">No noted deviation.</p>
                ) : (
                  <div className="space-y-3">
                    {items.filter(i => i.isNo).map(({ item, num }) => {
                      const note = noteText(submission.no_comments?.[item.id]);
                      const photos = submission.item_photos?.[item.id];
                      return (
                        <div key={item.id}>
                          <div className="flex gap-1.5 text-sm text-slate-900">
                            <span className="shrink-0 font-bold">{toRomanNumeral(num)}.</span>
                            {note
                              ? <p className="min-w-0 whitespace-pre-wrap break-words">{note}</p>
                              : <p className="italic text-slate-400">No notes added.</p>}
                          </div>
                          {photos?.length > 0 && (
                            <div className="flex flex-wrap gap-2 mt-2">
                              {photos.map((url, i) => (
                                <PhotoThumb key={i} url={url} alt={`Item photo ${i+1}`} className="h-20 w-20 object-cover rounded-md border border-slate-200" />
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}
          </CardContent>
        </Card>
      ) : (
        template?.sections?.map(sec => (
          <Card key={sec.id} className="border-2 border-slate-200">
            <CardHeader className="pb-2 pt-4 px-5">
              <CardTitle className="text-sm font-bold uppercase tracking-wide text-[#1fd655]">{sec.title}</CardTitle>
            </CardHeader>
            <CardContent className="px-5 pb-4 space-y-1">
              {(sec.items || []).map((item, idx) => {
                const ans = submission.answers?.[item.id];
                const noComment = noteText(submission.no_comments?.[item.id]);
                const photos = submission.item_photos?.[item.id];
                return (
                  <div key={item.id} className="py-2 border-b border-slate-100 last:border-0">
                    <div className="flex items-center justify-between gap-3">
                      <p className="text-sm text-slate-800 flex-1">{idx + 1}. {item.label}</p>
                      <span className={`px-3 py-0.5 rounded-md text-xs font-bold flex-shrink-0 ${
                        ans === 'YES' ? 'bg-green-100 text-green-700'
                        : ans === 'NO' ? 'bg-red-100 text-red-700'
                        : ans === 'NA' ? 'bg-slate-100 text-slate-500'
                        : 'bg-slate-50 text-slate-300'
                      }`}>
                        {ans === 'NA' ? 'N/A' : (ans || '—')}
                      </span>
                    </div>
                    {ans === 'NO' && noComment && (
                      <p className="mt-1 text-xs text-red-600 bg-red-50 rounded px-2 py-1 whitespace-pre-wrap break-words">{noComment}</p>
                    )}
                    {photos?.length > 0 && (
                      <div className="flex flex-wrap gap-2 mt-2">
                        {photos.map((url, i) => (
                          <PhotoThumb key={i} url={url} alt={`Item photo ${i+1}`} className="h-20 w-20 object-cover rounded-md border border-slate-200" />
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </CardContent>
          </Card>
        ))
      )}

      {/* Extra fields detail */}
      <Card className="border-2 border-slate-200">
        <CardContent className="p-5 space-y-5">
          {submission.others && (
            <div><p className="text-xs font-semibold text-slate-500 uppercase mb-1">Others</p><p className="text-sm text-slate-800 whitespace-pre-wrap">{submission.others}</p></div>
          )}
          {submission.concerns_recommendations && (
            <div><p className="text-xs font-semibold text-slate-500 uppercase mb-1">Concerns and Recommendations</p><p className="text-sm text-slate-800 whitespace-pre-wrap">{submission.concerns_recommendations}</p></div>
          )}
          {submission.deviations_photo_urls?.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-slate-500 uppercase mb-2">Deviations</p>
              <div className="flex flex-wrap gap-2">
                {submission.deviations_photo_urls.map((url, i) => (
                  <PhotoThumb key={i} url={url} alt={`Deviation ${i+1}`} className="h-32 w-32 object-cover rounded-md border border-slate-200" />
                ))}
              </div>
            </div>
          )}
          {submission.updates && (
            <div><p className="text-xs font-semibold text-slate-500 uppercase mb-1">Updates</p><p className="text-sm text-slate-800 whitespace-pre-wrap">{submission.updates}</p></div>
          )}
          {submission.updates_attachment_urls?.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-slate-500 uppercase mb-2">Updates Attachment</p>
              <div className="flex flex-wrap gap-2">
                {submission.updates_attachment_urls.map((url, i) => (
                  <PhotoThumb key={i} url={url} alt={`Update ${i+1}`} className="h-32 w-32 object-cover rounded-md border border-slate-200" />
                ))}
              </div>
            </div>
          )}
          {(submission.signature1_name || submission.signature1_photo_url || submission.signature2_name || submission.signature2_photo_url) && (
            <div>
              <p className="text-xs font-semibold text-slate-500 uppercase mb-3">Signatures</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                {[
                  { label: 'Signature 1', photo: submission.signature1_photo_url, name: submission.signature1_name, pos: submission.signature1_position },
                  { label: 'Signature 2', photo: submission.signature2_photo_url, name: submission.signature2_name, pos: submission.signature2_position },
                ].map((sig, i) => (
                  <div key={i} className="border-2 border-slate-200 rounded-lg p-4 space-y-2">
                    <p className="text-xs font-semibold text-slate-600">{sig.label}</p>
                    {sig.photo && <PhotoThumb url={sig.photo} alt={sig.label} className="h-28 object-contain rounded border border-slate-200 bg-slate-50 w-full" />}
                    {sig.name && <p className="text-sm font-semibold text-slate-900">{sig.name}</p>}
                    {sig.pos && <p className="text-xs text-slate-500">{sig.pos}</p>}
                  </div>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
   </div>
  );
});

export default SubmissionDetail;