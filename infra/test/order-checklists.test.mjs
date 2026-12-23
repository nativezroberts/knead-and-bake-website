import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOverallPdf, buildPickupPdf } from '../lambda/scheduler/order-checklist.mjs';
import { buildRawEmail } from '../lambda/scheduler/raw-email.mjs';

const event = { name: 'Christmas Market', pickupDate: '2026-12-24' };
const order = (over = {}) => ({
  name: 'Ana Ruiz', phone: '8305550100', notes: '', paymentStatus: 'PAID', totalCents: 2000,
  items: [{ sku: 'CL-001', name: 'Classic Plain Sourdough', qty: 2 }], ...over,
});
const isPdf = (buf) => buf.subarray(0, 5).toString() === '%PDF-' && buf.subarray(-6).toString().includes('%%EOF');

test('builds both PDFs, with and without payment labels', async () => {
  const orders = [order(), order({ name: 'Ben Cole', paymentStatus: 'UNPAID' })];
  for (const showPayment of [true, false]) {
    assert.ok(isPdf(await buildOverallPdf({ event, orders, showPayment })));
    assert.ok(isPdf(await buildPickupPdf({ event, orders, showPayment })));
  }
});

test('survives missing fields, emoji, long names and many items', async () => {
  const items = Array.from({ length: 14 }, (_, i) => ({ name: `Item ${i}`, qty: 1 }));
  const orders = [
    order({ name: '', phone: '', notes: undefined, items: [] }),
    order({ name: 'Zoë Őri 🎄', notes: 'Merry 🎅\n\nChristmas '.repeat(20), items }),
    order({ name: 'Maximiliana Featherstonehaugh-Worthington III' }),
  ];
  assert.ok(isPdf(await buildOverallPdf({ event, orders, showPayment: true })));
  assert.ok(isPdf(await buildPickupPdf({ event, orders, showPayment: true })));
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
