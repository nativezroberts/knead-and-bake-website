/**
 * Printable order checklists (PDF). Attached to the owner emails, and opened by the
 * admin Print buttons (bundled for the browser through src/js/checklist-pdf.js).
 *   buildOverallPdf: bake totals, then one packing card per customer
 *   buildPickupPdf:  at-the-table pickup list
 *   buildPrintPdf:   both lists in one file, asking the viewer to print on open
 *
 * All take { event, orders, showPayment, logo } and return a Uint8Array.
 *   event:       { name, pickupDate, pickupWindow?, pickupLocation? }
 *   orders:      active orders from buildDailySummary
 *   showPayment: true for the Saturday market, where orders can be unpaid.
 *                Special markets are prepaid, so they skip the labels.
 *   logo:        PNG bytes (Buffer or ArrayBuffer)
 */
import PDFDocument from 'pdfkit';

// The browser must register fonts on this same copy of pdfkit (src/js/checklist-pdf.js).
export { registerStdFonts } from 'pdfkit';

const C = { ink: '#1F2420', muted: '#635F55', line: '#CFC8B8', green: '#105433', cran: '#8E2B3A', tint: '#F5F2EA', note: '#F5E6C0' };
const M = 40;
const W = 612 - M * 2;
const BOTTOM = 792 - 54;

// The built-in PDF fonts only cover Windows-1252. Swap accents they lack for the
// plain letter and drop the rest (emoji), which would print as garbage.
const CP1252_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
const printable = (ch) => (ch >= ' ' && ch <= '~') || (ch >= '\u00a1' && ch <= '\u00ff') || CP1252_EXTRA.includes(ch);
const clean = (v) => [...String(v ?? '').normalize('NFC').replace(/\s+/g, ' ')]
  .map((ch) => (printable(ch) ? ch : [...ch.normalize('NFD')].filter(printable).join('')))
  .join('').replace(/ {2,}/g, ' ').trim();

const shortName = (n) => clean(n).replace(/\bSourdough\b\s*/g, '').trim() || clean(n);
const nameOf = (o) => clean(o.name) || 'Customer';
const money = (cents) => `$${(Number(cents || 0) / 100).toFixed(2)}`;
const isPaid = (o) => o.paymentStatus === 'PAID';
const phone = (p) => { const d = String(p || '').replace(/\D/g, '').slice(-10); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(p || ''); };
// First name, then last name
const byAZ = (orders) => orders.slice().sort((a, b) => nameOf(a).localeCompare(nameOf(b), 'en', { sensitivity: 'base' }));
const bySku = (items) => (items || []).slice().sort((a, b) => String(a.sku || a.name).localeCompare(String(b.sku || b.name)));
const count = (items) => (items || []).reduce((s, i) => s + Number(i.qty || 0), 0);
const longDate = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

function totalsOf(orders) {
  const map = new Map();
  for (const o of orders) for (const i of o.items || []) {
    const t = map.get(i.sku || i.name) || { sku: i.sku, name: i.name, qty: 0 };
    t.qty += Number(i.qty || 0);
    map.set(i.sku || i.name, t);
  }
  return bySku([...map.values()]);
}

function header(doc, { event, title, logo }) {
  const x = M + 62;
  doc.image(logo, M, 32, { width: 52 });
  doc.font('Helvetica-Bold').fontSize(10).fillColor(C.cran).text(clean(event.name).toUpperCase(), x, 34, { characterSpacing: 0.8 });
  doc.font('Times-Bold').fontSize(24).fillColor(C.green).text(title, x, 46);
  doc.font('Helvetica').fontSize(10.5).fillColor(C.ink)
    .text(['Pickup ' + longDate(event.pickupDate), clean(event.pickupWindow), clean(event.pickupLocation)].filter(Boolean).join('  ·  '), x, 73, { width: M + W - x, height: 24, ellipsis: true });
}

/** Renders the given lists into one PDF. Each list starts a new page with its own page numbers. */
function render(lists, input, { title, print = false }) {
  const doc = new PDFDocument({ size: 'LETTER', margin: 0, bufferPages: true, autoFirstPage: false, info: { Title: `${clean(input.event.name)} - ${title}`, Author: 'Knead & Bake TX' } });
  return new Promise((resolve, reject) => {
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('error', reject);
    doc.on('end', () => {
      const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let at = 0;
      for (const c of chunks) { out.set(c, at); at += c.length; }
      resolve(out);
    });
    for (const list of lists) {
      const first = doc.bufferedPageRange().count;
      doc.addPage();
      header(doc, { ...input, title: list.title });
      list.draw(doc, input);
      const pages = doc.bufferedPageRange().count - first;
      for (let i = 0; i < pages; i++) {
        doc.switchToPage(first + i);
        doc.font('Helvetica').fontSize(8.5).fillColor(C.muted)
          .text(`${clean(input.event.name)} · ${list.title}`, M, 762, { lineBreak: false })
          .text(`Page ${i + 1} of ${pages}`, M, 762, { width: W, align: 'right', lineBreak: false });
      }
    }
    // Standard "print when opened" action; viewers that ignore it just show the PDF.
    if (print) doc._root.data.OpenAction = { Type: 'Action', S: 'Named', N: 'Print' };
    doc.end();
  });
}

const box = (doc, x, y, s) => doc.roundedRect(x, y, s, s, 2.5).lineWidth(1.3).strokeColor(C.ink).stroke();
const rule = (doc, y, color = C.line, w = 0.7) => doc.moveTo(M, y).lineTo(M + W, y).lineWidth(w).strokeColor(color).stroke();
const heading = (doc, text, sub, y) => {
  doc.font('Times-Bold').fontSize(16).fillColor(C.green).text(text, M, y, { lineBreak: false });
  if (sub) doc.font('Helvetica').fontSize(10).fillColor(C.muted).text(sub, M, y + 20);
  return y + (sub ? 38 : 24);
};
function stats(doc, y, cells) {
  const w = (W - 12 * (cells.length - 1)) / cells.length;
  cells.forEach(([v, l], i) => {
    const x = M + i * (w + 12);
    doc.roundedRect(x, y, w, 42, 5).fillColor(C.tint).fill();
    doc.font('Helvetica-Bold').fontSize(17).fillColor(C.ink).text(v, x, y + 7, { width: w, align: 'center' });
    doc.font('Helvetica').fontSize(9).fillColor(C.muted).text(l, x, y + 27, { width: w, align: 'center' });
  });
  return y + 58;
}
function note(doc, raw, x, y, w) {
  const text = clean(raw);
  doc.font('Helvetica-Bold').fontSize(10);
  const h = doc.heightOfString(`Note: ${text}`, { width: w - 12 }) + 7;
  doc.roundedRect(x, y, w, h, 3).fillColor(C.note).fill();
  doc.fillColor(C.ink).text(`Note: ${text}`, x + 6, y + 4, { width: w - 12 });
  return h;
}
const noteHeight = (doc, text, w) => (clean(text) ? doc.font('Helvetica-Bold').fontSize(10).heightOfString(`Note: ${clean(text)}`, { width: w - 12 }) + 11 : 0);

/** One line of bold text, shrunk to fit so long customer names stay readable. */
function fitBold(doc, text, x, y, w, size) {
  let s = size;
  doc.font('Helvetica-Bold').fontSize(s);
  while (s > 8 && doc.widthOfString(text) > w) doc.fontSize(s -= 0.5);
  doc.fillColor(C.ink).text(text, x, y + (size - s) * 0.7, { width: w + 1, height: s + 1, ellipsis: true });
}

/** Payment label: outlined PAID, or solid DUE so it stands out on a black and white print. */
function payLabel(doc, order, x, y) {
  const paid = isPaid(order);
  const text = paid ? 'PAID' : `PAYMENT DUE ${money(order.totalCents)}`;
  doc.font('Helvetica-Bold').fontSize(9);
  const w = doc.widthOfString(text) + 12;
  doc.roundedRect(x, y, w, 15, 3);
  if (paid) doc.lineWidth(1).strokeColor(C.green).stroke();
  else doc.fillColor(C.cran).fill();
  doc.fillColor(paid ? C.green : '#FFFFFF').text(text, x + 6, y + 4, { lineBreak: false });
}

function drawOverall(doc, { orders, showPayment = false }) {
  const totals = totalsOf(orders);
  const unpaid = orders.filter((o) => !isPaid(o));
  let y = stats(doc, 102, [
    [String(orders.length), showPayment ? 'orders' : 'paid orders'],
    [String(count(totals)), 'items to make'],
    [String(orders.filter((o) => clean(o.notes)).length), 'orders with notes'],
    ...(showPayment ? [[money(unpaid.reduce((s, o) => s + Number(o.totalCents || 0), 0)), `to collect (${unpaid.length} order${unpaid.length === 1 ? '' : 's'})`]] : []),
  ]);

  const cols = [M + W - 190, M + W - 120, M + W - 50];
  y = heading(doc, '1. Bake', 'Check off each item as it is baked, then bagged.', y);
  const head = (yy) => {
    doc.font('Helvetica-Bold').fontSize(9).fillColor(C.muted).text('ITEM', M, yy, { lineBreak: false });
    ['MAKE', 'BAKED', 'BAGGED'].forEach((t, i) => doc.text(t, cols[i], yy, { width: 50, align: 'center', lineBreak: false }));
    rule(doc, yy + 14, C.ink, 1);
    return yy + 15;
  };
  y = head(y);
  for (const t of totals) {
    if (y + 27 > BOTTOM) { doc.addPage(); y = head(M); }
    doc.font('Helvetica').fontSize(12.5).fillColor(C.ink).text(shortName(t.name), M, y + 8, { width: cols[0] - M - 8, height: 14, ellipsis: true });
    doc.font('Helvetica-Bold').fontSize(16).text(String(t.qty), cols[0], y + 6, { width: 50, align: 'center' });
    box(doc, cols[1] + 17, y + 6, 15);
    box(doc, cols[2] + 17, y + 6, 15);
    y += 27; rule(doc, y);
  }

  doc.addPage();
  y = heading(doc, '2. Pack by customer', 'Check each item as it goes in the bag. Check the big box when the order is complete.', M);
  const gap = 16; const cw = (W - gap) / 2;
  // Two columns, filled left to right so A-Z reads across the page.
  const sorted = byAZ(orders);
  const itemHeight = (it) => Math.max(17, doc.font('Helvetica').fontSize(11).heightOfString(shortName(it.name), { width: cw - 80 }) + 5);
  const cardTop = showPayment ? 49 : 32;
  const cardHeight = (o) => cardTop + (o.items || []).reduce((s, it) => s + itemHeight(it), 0) + noteHeight(doc, o.notes, cw - 20) + 6;
  for (let i = 0; i < sorted.length; i += 2) {
    const pair = sorted.slice(i, i + 2);
    const h = Math.max(...pair.map(cardHeight));
    if (y + h > BOTTOM) { doc.addPage(); y = M; }
    pair.forEach((o, k) => {
      const x = M + k * (cw + gap);
      doc.roundedRect(x, y, cw, h, 5).lineWidth(0.8).strokeColor(C.line).stroke();
      box(doc, x + 10, y + 8, 16);
      const n = count(o.items);
      fitBold(doc, nameOf(o), x + 34, y + 11, cw - 100, 12.5);
      doc.font('Helvetica').fontSize(9.5).fillColor(C.muted).text(`${n} item${n === 1 ? '' : 's'}`, x + cw - 62, y + 13, { width: 52, align: 'right' });
      if (showPayment) payLabel(doc, o, x + 34, y + 28);
      let yy = y + cardTop;
      for (const it of bySku(o.items)) {
        box(doc, x + 34, yy + 1, 10);
        doc.font('Helvetica-Bold').fontSize(11).fillColor(C.ink).text(`${it.qty}`, x + 50, yy + 1.5, { width: 16, align: 'right' });
        doc.font('Helvetica').text(shortName(it.name), x + 72, yy + 1.5, { width: cw - 80 });
        yy += itemHeight(it);
      }
      if (clean(o.notes)) note(doc, o.notes, x + 10, yy + 1, cw - 20);
    });
    y += h + 9;
  }
}

function drawPickup(doc, { orders, showPayment = false }) {
  const sorted = byAZ(orders);
  const unpaid = orders.filter((o) => !isPaid(o));
  const status = showPayment && unpaid.length ? `${unpaid.length} still need${unpaid.length === 1 ? 's' : ''} payment` : 'all paid';
  let y = 100;
  doc.font('Helvetica').fontSize(10.5).fillColor(C.ink)
    .text(`${orders.length} order${orders.length === 1 ? '' : 's'}, ${status}. Listed A-Z by first name. Check the box when the customer picks up.`, M, y);
  y += 22;
  const xi = M + 210; const wi = M + W - xi;
  const head = (yy) => {
    doc.font('Helvetica-Bold').fontSize(9).fillColor(C.muted).text('CUSTOMER', M + 34, yy, { lineBreak: false }).text('ORDER', xi, yy, { lineBreak: false });
    rule(doc, yy + 14, C.ink, 1);
    return yy + 15;
  };
  y = head(y);
  sorted.forEach((o) => {
    const items = bySku(o.items);
    const h = Math.max(showPayment ? 60 : 42, 14 + items.length * 15 + noteHeight(doc, o.notes, wi));
    if (y + h > BOTTOM - 12) { doc.addPage(); y = head(M); } // leaves room for the tally
    box(doc, M + 2, y + 10, 20);
    fitBold(doc, nameOf(o), M + 34, y + 8, xi - M - 44, 14);
    doc.font('Helvetica').fontSize(10).fillColor(C.muted).text(phone(o.phone), M + 34, y + 25, { lineBreak: false });
    if (showPayment) payLabel(doc, o, M + 34, y + 39);
    let yy = y + 8;
    for (const it of items) {
      doc.font('Helvetica-Bold').fontSize(12).fillColor(C.ink).text(String(it.qty), xi, yy, { width: 16, align: 'right' });
      doc.font('Helvetica').text(shortName(it.name), xi + 22, yy, { width: wi - 22, height: 13, ellipsis: true });
      yy += 15;
    }
    if (clean(o.notes)) note(doc, o.notes, xi, yy + 1, wi);
    y += h; rule(doc, y);
  });
  doc.font('Helvetica-Bold').fontSize(12).fillColor(C.ink).text(`Picked up: ______ of ${orders.length}`, M, y + 13, { lineBreak: false })
    .text('Not picked up: ______', M + 230, y + 13, { lineBreak: false });
}

const OVERALL = { title: 'Overall Order Checklist', draw: drawOverall };
const PICKUP = { title: 'Market Pickup List', draw: drawPickup };

export const buildOverallPdf = (input) => render([OVERALL], input, { title: OVERALL.title });
export const buildPickupPdf = (input) => render([PICKUP], input, { title: PICKUP.title });
export const buildPrintPdf = (input) => render([OVERALL, PICKUP], input, { title: 'Order Checklists', print: true });
