// Prescription PDF (pdfkit, pure JS — no browser, no Puppeteer).
// Arabic is drawn WORD BY WORD: each token is shaped with arabicPdf and
// placed at an explicit x position, in visual order (see arabicPdf.js
// for why whole lines must not go through doc.text() — pdfkit reverses
// the word order and eats the spaces). Numbers stay LTR inside their
// token, as Arabic readers expect.
const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');
const { shapeWord, visualTokens, logicalWords } = require('./arabicPdf');

const FONT_DIR = path.join(__dirname, '..', 'assets', 'fonts');
const REGULAR = path.join(FONT_DIR, 'NotoNaskhArabic-Regular.ttf');
const BOLD = path.join(FONT_DIR, 'NotoNaskhArabic-Bold.ttf');

// The repo is pushed through GitHub's API, which accepts text files only,
// so the fonts ship as base64 text (.ttf.b64) and are decoded to .ttf on
// first use when the binary is missing (e.g. after a fresh clone).
function ensureFont(ttfPath) {
  if (fs.existsSync(ttfPath)) return;
  const b64Path = ttfPath + '.b64';
  if (!fs.existsSync(b64Path)) throw new Error('Missing font file: ' + ttfPath);
  fs.writeFileSync(ttfPath, Buffer.from(fs.readFileSync(b64Path, 'utf8'), 'base64'));
}
ensureFont(REGULAR);
ensureFont(BOLD);

// 'YYYY-MM-DD' -> '1 ديسمبر 2026': words, not digits-and-dashes, because
// the font has no hyphen glyph and a written-out Arabic date reads better
// on a prescription anyway.
const MONTHS_AR = [
  'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
  'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر',
];
function formatDateAr(dateStr) {
  const [y, m, d] = (dateStr || '').split('-').map(Number);
  if (!y || !m || !d) return dateStr || '';
  return `${d} ${MONTHS_AR[m - 1]} ${y}`;
}

// Measure one shaped token at the current font/size.
function tokenWidth(doc, token) {
  return doc.widthOfString(token);
}

// Draw one line of logical text, right-aligned inside x..x+width.
// Tokens are drawn left-to-right in visual order with a real space
// between them. Returns the y after the line.
function drawLine(doc, text, x, y, width, fontSize) {
  const tokens = visualTokens(text);
  if (!tokens.length) return y + fontSize * 1.5;
  const spaceW = doc.widthOfString(' ');
  const widths = tokens.map((t) => tokenWidth(doc, t));
  const total = widths.reduce((a, b) => a + b, 0) + spaceW * (tokens.length - 1);
  let curX = x + width - total;
  for (let i = 0; i < tokens.length; i++) {
    doc.text(tokens[i], curX, y, { lineBreak: false });
    curX += widths[i] + spaceW;
  }
  return y + fontSize * 1.5;
}

// Draw (possibly multi-line) logical text right-aligned in x..x+width.
// Lines are wrapped by MEASURED width (not estimated), and lines stay
// in logical order top-to-bottom. Returns the y after the last line.
function drawAr(doc, text, x, y, width, fontSize, bold = false) {
  doc.font(bold ? 'Arabic-Bold' : 'Arabic').fontSize(fontSize);
  const spaceW = doc.widthOfString(' ');
  const words = logicalWords(text);
  if (!words.length) return y + fontSize * 1.5;
  const lines = [];
  let line = [];
  let lineW = 0;
  for (const w of words) {
    const shaped = shapeWord(w);
    const wW = tokenWidth(doc, shaped);
    const add = line.length ? spaceW + wW : wW;
    if (line.length && lineW + add > width) {
      lines.push(line);
      line = [w];
      lineW = wW;
    } else {
      line.push(w);
      lineW += add;
    }
  }
  if (line.length) lines.push(line);
  for (const ln of lines) {
    y = drawLine(doc, ln.join(' '), x, y, width, fontSize);
  }
  return y;
}

// Draw a short value inside a table cell, right-aligned, on one line.
// Shrinks the font (down to 8pt) rather than overflowing the cell.
function drawCell(doc, text, x, y, width, fontSize, bold = false) {
  let size = fontSize;
  doc.font(bold ? 'Arabic-Bold' : 'Arabic').fontSize(size);
  const tokens = visualTokens(text);
  const spaceW = doc.widthOfString(' ');
  let total = tokens.reduce((a, t) => a + tokenWidth(doc, t), 0) + spaceW * Math.max(0, tokens.length - 1);
  while (total > width - 8 && size > 8) {
    size -= 1;
    doc.fontSize(size);
    total = tokens.reduce((a, t) => a + tokenWidth(doc, t), 0) + doc.widthOfString(' ') * Math.max(0, tokens.length - 1);
  }
  let curX = x + width - 4 - total;
  const widths = tokens.map((t) => tokenWidth(doc, t));
  const sp = doc.widthOfString(' ');
  for (let i = 0; i < tokens.length; i++) {
    doc.text(tokens[i], curX, y, { lineBreak: false });
    curX += widths[i] + sp;
  }
}

// data: { clinic, doctor, patient, date, diagnosis, items: [{drug_name,
// dosage, frequency, duration_days, notes}] } — returns a Buffer.
function buildPrescriptionPdf(data) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.registerFont('Arabic', REGULAR);
    doc.registerFont('Arabic-Bold', BOLD);

    const W = doc.page.width - 80; // usable width
    const X = 40;
    let y = 40;

    // Header: clinic name + address/phone, then a divider.
    y = drawAr(doc, data.clinic.name, X, y, W, 20, true);
    y = drawAr(doc, `${data.clinic.address} ـ ${data.clinic.phone}`, X, y + 2, W, 11);
    y += 6;
    doc.moveTo(X, y).lineTo(X + W, y).stroke();
    y += 14;

    // Title.
    y = drawAr(doc, 'روشتة طبية', X, y, W, 16, true);
    y += 6;

    // Doctor / patient / date block.
    y = drawAr(doc, `الطبيب: ${data.doctor.name} ـ ${data.doctor.specialty}`, X, y, W, 12);
    y = drawAr(doc, `المريض: ${data.patient.name}`, X, y, W, 12);
    y = drawAr(doc, `التاريخ: ${formatDateAr(data.date)}`, X, y, W, 12);
    y += 8;

    // Diagnosis.
    y = drawAr(doc, `التشخيص: ${data.diagnosis || '—'}`, X, y, W, 12, true);
    y += 10;

    // Items table. Columns laid out right-to-left: drug | dosage |
    // frequency | duration | notes.
    const cols = [
      { key: 'drug_name', title: 'الدواء', w: 150 },
      { key: 'dosage', title: 'الجرعة', w: 85 },
      { key: 'frequency', title: 'التكرار', w: 105 },
      { key: 'duration_days', title: 'المدة بالأيام', w: 60 },
      { key: 'notes', title: 'ملاحظات', w: 115 },
    ];
    const rowH = 24;
    const headY = y;
    // Header row (filled).
    doc.rect(X, headY, W, rowH).fill('#e8edf3');
    let cx = X + W;
    doc.fillColor('#14213d');
    for (const c of cols) {
      cx -= c.w;
      drawCell(doc, c.title, cx, headY + 6, c.w, 11, true);
    }
    doc.fillColor('#000000');
    y = headY + rowH;
    for (const item of data.items) {
      doc.rect(X, y, W, rowH).stroke();
      cx = X + W;
      for (const c of cols) {
        cx -= c.w;
        const val = c.key === 'duration_days' ? String(item[c.key] ?? '') : (item[c.key] || '');
        drawCell(doc, val, cx, y + 6, c.w, 11);
      }
      y += rowH;
    }
    y += 16;

    // Footer: signature + clinic line.
    y = drawAr(doc, `توقيع الطبيب: ${data.doctor.name}`, X, y, W, 12);
    y = drawAr(doc, `هذه الروشتة صادرة من ${data.clinic.name} ـ للاستفسار: ${data.clinic.phone}`, X, y + 8, W, 10);

    doc.end();
  });
}

module.exports = { buildPrescriptionPdf };
