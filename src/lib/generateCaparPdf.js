import jsPDF from 'jspdf';
import { drawPdfText, splitPdfText } from '@/lib/pdfText';
import { QA_LOGO_URL } from '@/lib/qaPdfHeader';
import { caparStatusLabel, findingText, formatCaparDay, verifiedByText } from '@/lib/capar';
import { formatPHDate, formatPHDateTime } from '@/lib/dateUtils';
import { formatScore } from '@/lib/auditScore';

// A CAPAR as QA's printed form, laid out like STORE CAPAR TEMPLATE.xlsx
// (CPAR-1): legal size, landscape, the same header, columns and remarks,
// with the store's photos of evidence in their column.

const DOC_CONTROL = [
  ['Document Code:', 'FCSI-FM-QA-015.1'],
  ['Revision No.:', '1'],
  ['Page No.:', ''], // filled in per page at the end
  ['Effective Date:', 'May 08, 2024'],
];

// Column widths in mm, filling the 335.6 mm between the margins.
const COLUMNS = [
  { key: 'no', width: 9, align: 'center' },
  { key: 'details', width: 44 },
  { key: 'root_cause', width: 38 },
  { key: 'corrective_action', width: 36 },
  { key: 'evidence_photos', width: 34 },
  { key: 'date_corrected', width: 19, align: 'center' },
  { key: 'preventive_action', width: 36 },
  { key: 'implementation_date', width: 22, align: 'center' },
  { key: 'responsible_person', width: 25 },
  { key: 'verified_by', width: 30 },
  { key: 'verification_result', width: 42.6 },
];

// The template's header cells: [first column, last column, first row, last row, text].
const HEADER_CELLS = [
  [0, 0, 0, 2, 'No.'],
  [1, 1, 0, 2, 'DETAILS OF NON-CONFORMANCE'],
  [2, 8, 0, 0, 'TO BE ACCOMPLISHED BY THE AUDITEE/ MANAGER'],
  [9, 10, 0, 1, 'TO BE ACCOMPLISHED BY OPERATIONS MANAGER/ AREA MANAGER/ FRANCHISE SUPPORT OFFICER'],
  [2, 2, 1, 2, 'ROOT CAUSE ANALYSIS'],
  [3, 5, 1, 1, 'DETAILS OF IMMEDIATE ACTION'],
  [6, 8, 1, 1, 'DETAILS OF CORRECTIVE ACTION PLAN'],
  [3, 3, 2, 2, 'CORRECTIVE ACTION'],
  [4, 4, 2, 2, 'PHOTO OF EVIDENCE'],
  [5, 5, 2, 2, 'DATE CORRECTED'],
  [6, 6, 2, 2, 'PREVENTIVE ACTION'],
  [7, 7, 2, 2, 'IMPLEMENTATION DATE'],
  [8, 8, 2, 2, 'RESPONSIBLE PERSON'],
  [9, 9, 2, 2, 'VERIFIED BY/DATE'],
  [10, 10, 2, 2, 'RESULTS OF VERIFICATION'],
];
const HEADER_ROW_HEIGHTS = [8, 7, 9];

const MARGIN = 10;
const TEXT_SIZE = 7;
const PAD = 1.8;
const PHOTO_SIZE = 15;
const PHOTO_GAP = 1;

const blobToDataUrl = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onloadend = () => resolve(reader.result);
  reader.onerror = reject;
  reader.readAsDataURL(blob);
});

// An image as a data URL, or null when it can't be fetched or read (HEIC
// can't go in a PDF). Photos are scaled down to keep the PDF small; the
// logo keeps its transparency.
async function loadImage(url, { downscale = true } = {}) {
  if (!url || /\.heic($|\?)/i.test(url)) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const response = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) return null;
    const blob = await response.blob();
    if (downscale && typeof document !== 'undefined' && typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(blob);
        const scale = Math.min(1, 900 / Math.max(bitmap.width, bitmap.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close?.();
        return canvas.toDataURL('image/jpeg', 0.75);
      } catch {
        // Fall back to the image as it is.
      }
    }
    return await blobToDataUrl(blob);
  } catch {
    return null;
  }
}

// Draws an image as large as fits in the box, centred, without stretching.
function drawImageIn(doc, dataUrl, x, y, boxW, boxH) {
  if (!dataUrl) return false;
  try {
    const { width, height, fileType } = doc.getImageProperties(dataUrl);
    const scale = Math.min(boxW / width, boxH / height);
    const w = width * scale;
    const h = height * scale;
    doc.addImage(dataUrl, fileType || 'JPEG', x + (boxW - w) / 2, y + (boxH - h) / 2, w, h, undefined, 'FAST');
    return true;
  } catch {
    return false;
  }
}

const lineHeight = (doc) => (doc.getFontSize() * doc.getLineHeightFactor()) / doc.internal.scaleFactor;


const safeFileName = (value) => String(value || '').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim();

export async function downloadCaparPdf(capar) {
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'legal' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const contentW = pageW - MARGIN * 2;
  const bottom = pageH - MARGIN - 5;

  const rows = Array.isArray(capar.items) ? capar.items : [];
  // "Verified by" and the results only once the AM/OM has verified it.
  const verified = ['with_qa', 'closed'].includes(capar.status) && !!capar.verified_by_name;

  const [logo, photos] = await Promise.all([
    loadImage(QA_LOGO_URL, { downscale: false }),
    Promise.all(rows.map(row => Promise.all((Array.isArray(row.evidence_photos) ? row.evidence_photos : []).slice(0, 5).map(url => loadImage(url))))),
  ]);

  const columnX = [];
  COLUMNS.reduce((x, column) => { columnX.push(x); return x + column.width; }, MARGIN);

  // The title and the form's document control block, on every page.
  const drawTitle = () => {
    drawImageIn(doc, logo, MARGIN, 7, 24, 18);
    doc.setTextColor(30, 41, 59);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(12);
    doc.text('FIGARO COFFEE SYSTEMS INC.', pageW / 2, 14, { align: 'center' });
    doc.setFontSize(11);
    doc.text('CORRECTIVE & PREVENTIVE ACTION REPORT (CPAR-1)', pageW / 2, 21, { align: 'center' });

    const boxX = pageW - MARGIN - 72;
    doc.setDrawColor(148, 163, 184);
    doc.setLineWidth(0.2);
    doc.setFontSize(7.5);
    DOC_CONTROL.forEach(([label, value], index) => {
      const rowY = 6 + index * 5;
      doc.rect(boxX, rowY, 26, 5);
      doc.rect(boxX + 26, rowY, 46, 5);
      doc.setFont('helvetica', 'bold');
      doc.text(label, boxX + 1.5, rowY + 3.5);
      doc.setFont('helvetica', 'normal');
      if (value) doc.text(value, boxX + 27.5, rowY + 3.5);
    });
    doc.setDrawColor(226, 232, 240);
    doc.line(MARGIN, 29, pageW - MARGIN, 29);
    return 32;
  };

  // Store, auditor, rating, auditee and date, as on the form (first page).
  const drawInfo = (top) => {
    const auditee = [capar.auditee_name, capar.auditee_position].filter(Boolean).join(', ');
    const rating = `${formatScore(capar.score)} (pass mark ${formatScore(capar.pass_threshold)}) / ${capar.ncf_count} NCF${capar.ncf_count === 1 ? '' : 's'}`;
    const cells = [
      ['STORE/BRANCH:', capar.store_label || capar.store_name],
      ['NAME OF AUDITOR:', capar.auditor_name || capar.auditor_email || ''],
      ['AUDIT RATING/NCF:', rating],
      ['NAME OF AUDITEE:', auditee],
      ['DATE & TIME OF AUDIT:', capar.audit_date ? formatPHDateTime(capar.audit_date) : ''],
      ['CHECKLIST:', capar.template_title || ''],
    ];
    const cellW = contentW / 3;
    let y = top;
    for (let start = 0; start < cells.length; start += 3) {
      const line = cells.slice(start, start + 3);
      doc.setFontSize(8.5);
      doc.setFont('helvetica', 'normal');
      const wrapped = line.map(([, value]) => splitPdfText(doc, value || '', cellW - 4).slice(0, 2));
      const rowH = Math.max(11, 6.5 + Math.max(...wrapped.map(lines => lines.length)) * lineHeight(doc));
      line.forEach(([label], index) => {
        const x = MARGIN + index * cellW;
        doc.setDrawColor(203, 213, 225);
        doc.rect(x, y, cellW, rowH);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(6.5);
        doc.setTextColor(100, 116, 139);
        doc.text(label, x + 2, y + 3.5);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8.5);
        doc.setTextColor(15, 23, 42);
        drawPdfText(doc, wrapped[index], x + 2, y + 7.5);
      });
      y += rowH;
    }
    return y + 4;
  };

  const drawTableHeader = (top) => {
    const rowTops = [top, top + HEADER_ROW_HEIGHTS[0], top + HEADER_ROW_HEIGHTS[0] + HEADER_ROW_HEIGHTS[1]];
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.3);
    for (const [firstCol, lastCol, firstRow, lastRow, text] of HEADER_CELLS) {
      const x = columnX[firstCol];
      const w = columnX[lastCol] + COLUMNS[lastCol].width - x;
      const y = rowTops[firstRow];
      const h = rowTops[lastRow] + HEADER_ROW_HEIGHTS[lastRow] - y;
      doc.setFillColor(241, 245, 249);
      doc.setDrawColor(148, 163, 184);
      doc.rect(x, y, w, h, 'FD');
      doc.setTextColor(30, 41, 59);
      const lines = splitPdfText(doc, text, w - 2);
      const textH = lines.length * lineHeight(doc);
      drawPdfText(doc, lines, x + w / 2, y + (h - textH) / 2 + lineHeight(doc) * 0.75, { align: 'center' });
    }
    return top + HEADER_ROW_HEIGHTS.reduce((sum, h) => sum + h, 0);
  };

  const newPage = () => {
    doc.addPage();
    return drawTableHeader(drawTitle());
  };

  let y = drawTableHeader(drawInfo(drawTitle()));
  const tableTopOnLaterPages = 32 + HEADER_ROW_HEIGHTS.reduce((sum, h) => sum + h, 0);
  const tallestRow = bottom - tableTopOnLaterPages;

  doc.setFontSize(TEXT_SIZE);
  const lineH = lineHeight(doc);

  rows.forEach((row, index) => {
    const text = {
      no: String(row.no ?? index + 1),
      details: [row.section ? `[${row.section}]` : '', findingText(row), row.qa_note && row.item_label ? `Checklist item: ${row.item_label}` : '']
        .filter(Boolean).join('\n'),
      root_cause: row.root_cause,
      corrective_action: row.corrective_action,
      date_corrected: formatCaparDay(row.date_corrected),
      preventive_action: row.preventive_action,
      implementation_date: formatCaparDay(row.implementation_date),
      responsible_person: row.responsible_person,
      verified_by: verified ? [verifiedByText(capar), capar.verified_at ? formatPHDate(capar.verified_at) : ''].filter(Boolean).join('\n') : '',
      verification_result: verified ? row.verification_result : '',
    };
    const rowPhotos = (photos[index] || []).filter(Boolean);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(TEXT_SIZE);
    // A row taller than a whole page is cut short rather than run off it.
    const maxLines = Math.max(1, Math.floor((tallestRow - PAD * 2) / lineH));
    const wrapped = {};
    for (const column of COLUMNS) {
      if (column.key === 'evidence_photos') continue;
      let lines = splitPdfText(doc, text[column.key] || '', column.width - PAD * 2);
      if (lines.length > maxLines) lines = [...lines.slice(0, maxLines - 1), `${lines[maxLines - 1]}…`];
      wrapped[column.key] = lines;
    }
    const photoRows = Math.ceil(rowPhotos.length / 2);
    const photosH = photoRows ? photoRows * (PHOTO_SIZE + PHOTO_GAP) - PHOTO_GAP + PAD * 2 : 0;
    const textH = Math.max(...Object.values(wrapped).map(lines => lines.length)) * lineH + PAD * 2;
    const rowH = Math.min(tallestRow, Math.max(12, textH, photosH));

    if (y + rowH > bottom) y = newPage();

    COLUMNS.forEach((column, columnIndex) => {
      const x = columnX[columnIndex];
      // The page header leaves its own font size behind.
      doc.setFontSize(TEXT_SIZE);
      doc.setDrawColor(148, 163, 184);
      doc.rect(x, y, column.width, rowH);
      if (column.key === 'evidence_photos') {
        if (!rowPhotos.length) {
          doc.setFont('helvetica', 'italic');
          doc.setTextColor(148, 163, 184);
          doc.text('No photo', x + column.width / 2, y + PAD + lineH * 0.8, { align: 'center' });
          return;
        }
        rowPhotos.forEach((dataUrl, photoIndex) => {
          const photoX = x + PAD + (photoIndex % 2) * (PHOTO_SIZE + PHOTO_GAP);
          const photoY = y + PAD + Math.floor(photoIndex / 2) * (PHOTO_SIZE + PHOTO_GAP);
          if (photoY + PHOTO_SIZE <= y + rowH) drawImageIn(doc, dataUrl, photoX, photoY, PHOTO_SIZE, PHOTO_SIZE);
        });
        return;
      }
      doc.setFont('helvetica', column.key === 'no' ? 'bold' : 'normal');
      doc.setTextColor(15, 23, 42);
      const lines = wrapped[column.key];
      if (!lines.length) return;
      const textX = column.align === 'center' ? x + column.width / 2 : x + PAD;
      drawPdfText(doc, lines, textX, y + PAD + lineH * 0.8, column.align === 'center' ? { align: 'center' } : {});
    });
    y += rowH;
  });

  // Remarks (QA's, when they closed it), then where the CAPAR stands.
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  const remarkLines = splitPdfText(doc, capar.qa_remarks || '', contentW - 22);
  const remarksH = Math.max(14, remarkLines.length * lineHeight(doc) + 6);
  if (y + 4 + remarksH + 10 > bottom) {
    doc.addPage();
    y = drawTitle();
  }
  y += 4;
  doc.setDrawColor(148, 163, 184);
  doc.rect(MARGIN, y, contentW, remarksH);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(30, 41, 59);
  doc.text('Remarks:', MARGIN + 2, y + 4.5);
  doc.setFont('helvetica', 'normal');
  if (remarkLines.length) drawPdfText(doc, remarkLines, MARGIN + 20, y + 4.5);
  y += remarksH + 5;

  const standing = [
    `Status: ${caparStatusLabel(capar.status)}`,
    capar.store_submitted_at ? `Sent by the store ${formatPHDateTime(capar.store_submitted_at)}${capar.store_submitted_by_name ? ` (${capar.store_submitted_by_name})` : ''}` : '',
    capar.closed_at ? `Closed by ${capar.closed_by_name || 'QA'} ${formatPHDateTime(capar.closed_at)}` : '',
  ].filter(Boolean).join('   ·   ');
  doc.setFontSize(7.5);
  doc.setTextColor(100, 116, 139);
  drawPdfText(doc, splitPdfText(doc, standing, contentW), MARGIN, y);

  // Page numbers in the document control block, and a footer.
  const totalPages = doc.internal.getNumberOfPages();
  for (let page = 1; page <= totalPages; page += 1) {
    doc.setPage(page);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(30, 41, 59);
    doc.text(`${page} OF ${totalPages}`, pageW - MARGIN - 72 + 27.5, 6 + 2 * 5 + 3.5);
    doc.setFontSize(6.5);
    doc.setTextColor(148, 163, 184);
    doc.text(`Generated ${formatPHDateTime(new Date().toISOString())}`, MARGIN, pageH - 5);
    doc.text(`${capar.store_name} · ${capar.template_title || ''}`, pageW - MARGIN, pageH - 5, { align: 'right' });
  }

  const auditDay = capar.audit_date ? formatPHDate(capar.audit_date) : '';
  doc.save(`${safeFileName(`CAPAR - ${capar.store_name} - ${capar.template_title || 'QA audit'} - ${auditDay}`)}.pdf`);
}
