import { drawPdfText, splitPdfText } from '@/lib/pdfText';

// The header at the top of QA's PDFs (audit checklists, QA Dashboard store
// detail): QA's logo on the left, the audited brand's logo on the right,
// the title lines centred between them.

export const QA_LOGO_URL = '/assets/qa-logo.png';

// Brand logos for the top right, by brand name as set in Admin › Brands
// (case and apostrophes don't matter). To add one, put the image in
// public/assets/brands/ and add a line here. A brand without a logo here
// leaves the top right empty. Angels Pizza Express uses Angel's Pizza's.
const BRAND_LOGOS = [
  { url: '/assets/brands/angels-pizza.png', names: ['Angels Pizza', 'Angels Pizza Express'] },
  { url: '/assets/brands/figaro-coffee.png', names: ['Figaro Coffee', 'Figaro'] },
  { url: '/assets/brands/koobideh-kebabs.png', names: ['Koobideh Kebabs', 'Koobideh Kebab'] },
  { url: '/assets/brands/tien-mas.png', names: ["Tien Ma's", 'Tien Ma'] },
];

const brandKey = (name) => String(name || '')
  .toLowerCase()
  .replace(/['’`]/g, '')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const BRAND_LOGO_URLS = new Map(
  BRAND_LOGOS.flatMap(({ url, names }) => names.map(name => [brandKey(name), url])),
);

// A submission's brand reads "Angels Pizza - SM North, Quezon City"; the
// brand is the part before " - ". Department checklists hold a department
// name there, which has no logo.
export function brandLogoUrl(brandLabel) {
  const brandName = String(brandLabel || '').split(' - ')[0];
  return BRAND_LOGO_URLS.get(brandKey(brandName)) || null;
}

// As large as fits in the box without stretching, centred vertically and
// against the box's left or right edge. 'FAST' compresses a PNG logo inside
// the PDF; without it jsPDF stores the raw pixels (about 1 MB a logo).
function drawLogo(doc, dataUrl, x, y, boxW, boxH, align) {
  if (!dataUrl) return;
  try {
    const { width, height, fileType } = doc.getImageProperties(dataUrl);
    const scale = Math.min(boxW / width, boxH / height);
    const w = width * scale;
    const h = height * scale;
    const left = align === 'right' ? x + boxW - w : x;
    doc.addImage(dataUrl, fileType || 'PNG', left, y + (boxH - h) / 2, w, h, undefined, 'FAST');
  } catch {
    // An image jsPDF can't read: leave the spot empty rather than fail the export.
  }
}

const QA_LOGO_W = 24;
const BRAND_LOGO_W = 34;
const LOGO_H = 22;

// Draws the header on the current page from y = top and returns the y below
// its rule. `heading` (e.g. the checklist title) wraps rather than running
// under a logo.
export function drawQaPdfHeader(doc, { margin, top = 8, qaLogo, brandLogo, department, heading }) {
  const pageW = doc.internal.pageSize.getWidth();
  drawLogo(doc, qaLogo, margin, top, QA_LOGO_W, LOGO_H, 'left');
  drawLogo(doc, brandLogo, pageW - margin - BRAND_LOGO_W, top, BRAND_LOGO_W, LOGO_H, 'right');

  // The same width either side of centre, so the title stays centred.
  const textW = pageW - margin * 2 - BRAND_LOGO_W * 2 - 8;
  const centerX = pageW / 2;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(30, 41, 59);
  doc.text('FIGARO CULINARY GROUP, INC.', centerX, top + 5, { align: 'center' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(100, 116, 139);
  drawPdfText(doc, String(department || 'QUALITY ASSURANCE').toUpperCase(), centerX, top + 10.5, { align: 'center' });

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.setTextColor(51, 65, 85);
  const headingLines = splitPdfText(doc, String(heading || '').toUpperCase(), textW).slice(0, 3);
  drawPdfText(doc, headingLines, centerX, top + 16.5, { align: 'center' });
  const lineH = (doc.getFontSize() * doc.getLineHeightFactor()) / doc.internal.scaleFactor;
  const textBottom = top + 16.5 + (headingLines.length - 1) * lineH;

  const ruleY = Math.max(top + LOGO_H, textBottom + 2) + 3;
  doc.setDrawColor(226, 232, 240);
  doc.line(margin, ruleY, pageW - margin, ruleY);
  return ruleY + 5;
}
