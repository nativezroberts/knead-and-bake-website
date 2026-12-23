import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildOverallPdf, buildPickupPdf, buildPrintPdf } from '../lambda/scheduler/order-checklist.mjs';
import { buildRawEmail } from '../lambda/scheduler/raw-email.mjs';

const logo = readFileSync(new URL('../lambda/scheduler/logo.png', import.meta.url));
const event = { name: 'Christmas Market', pickupDate: '2026-12-24' };
const order = (over = {}) => ({
  name: 'Ana Ruiz', phone: '8305550100', notes: '', paymentStatus: 'PAID', totalCents: 2000,
  items: [{ sku: 'CL-001', name: 'Classic Plain Sourdough', qty: 2 }], ...over,
});
const isPdf = (bytes, buf = Buffer.from(bytes)) => buf.subarray(0, 5).toString() === '%PDF-' && buf.subarray(-6).toString().includes('%%EOF');

test('builds both PDFs, with and without payment labels', async () => {
  const orders = [order(), order({ name: 'Ben Cole', paymentStatus: 'UNPAID' })];
  for (const showPayment of [true, false]) {
    assert.ok(isPdf(await buildOverallPdf({ event, orders, showPayment, logo })));
    assert.ok(isPdf(await buildPickupPdf({ event, orders, showPayment, logo })));
  }
});

test('print PDF holds both lists and asks to print', async () => {
  const pdf = Buffer.from(await buildPrintPdf({ event, orders: [order()], logo })).toString('latin1');
  assert.match(pdf, /\/Count 3\b/); // bake page + packing page + pickup page
  assert.match(pdf, /\/N \/Print/);
});

test('survives missing fields, emoji, long names and many items', async () => {
  const items = Array.from({ length: 14 }, (_, i) => ({ name: `Item ${i}`, qty: 1 }));
  const orders = [
    order({ name: '', phone: '', notes: undefined, items: [] }),
    order({ name: 'Zoë Őri 🎄', notes: 'Merry 🎅\n\nChristmas '.repeat(20), items }),
    order({ name: 'Maximiliana Featherstonehaugh-Worthington III' }),
  ];
  assert.ok(isPdf(await buildOverallPdf({ event, orders, showPayment: true, logo })));
  assert.ok(isPdf(await buildPickupPdf({ event, orders, showPayment: true, logo })));
});

test('raw email keeps the subject on one header and carries the attachment', () => {
  const content = Buffer.from('%PDF-test');
  const raw = buildRawEmail({
    from: 'a@example.com', to: 'b@example.com', subject: 'Crème\r\nBcc: x@example.com', text: 'hi', html: '<p>hi</p>',
    attachments: [{ filename: 'List.pdf', content }],
  }).toString();
  assert.ok(!/^Bcc:/m.test(raw));
  assert.ok(raw.includes('filename="List.pdf"'));
  assert.ok(raw.includes(content.toString('base64')));
});
