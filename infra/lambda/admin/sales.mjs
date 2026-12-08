/**
 * GET /api/admin/sales: sales for the Sales & products tab. Square is the only source of revenue.
 *
 * Counting rules:
 * - Every completed Square order counts once, at Square's net amount, on the day Square closed it.
 *   Totals therefore match Square.
 * - An order paid by a website preorder's online payment (matched by payment id) is labelled
 *   'preorder' or 'special', and takes its products from the preorder: Square only has a custom amount.
 * - Everything else is 'walkup', including preorders paid at pickup through Square.
 * - Preorders that weren't prepaid online add nothing to sales. The ones with no Square sale to
 *   match are returned apart, as assumedCash, for one tile that stays out of every total.
 * - A refund is its own negative Square order. It counts on the refund day, under the original sale's channel.
 */

import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { createHash } from 'crypto';

const ssm = new SSMClient({});
const TOKEN_PARAM = process.env.SQUARE_TOKEN_PARAM || '/knead-bake/square-access-token';
const ENV_PARAM = process.env.SQUARE_ENV_PARAM || '/knead-bake/square-environment';
const LOCATION_PARAM = process.env.SQUARE_LOCATION_PARAM || '/knead-bake/square-location-id';
const SQUARE_BASE = { production: 'https://connect.squareup.com', sandbox: 'https://connect.squareupsandbox.com' };
const SQUARE_VERSION = '2024-12-18';
const TZ = 'America/Chicago';
const CACHE_TTL_MS = 10 * 60 * 1000;
const MIN_REFRESH_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 7000;
const WINDOW_CONCURRENCY = 4;
const INACTIVE_STATUSES = new Set(['CANCELLED', 'REJECTED']);
const HANDOFF_MATCH_MS = 15 * 60 * 1000;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

class SetupError extends Error {}

export const centralYmd = (date) => new Date(date).toLocaleDateString('en-CA', { timeZone: TZ });

export function addDaysYmd(ymd, days) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Name key that lines up Square item names with website product names. */
export function productKey(name) {
  return String(name || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/\bsourdough\b|\bloaf\b|\bbread\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// ── Square ──

let credentials = null;
async function getParam(name, decrypt) {
  const out = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: decrypt }));
  return out.Parameter?.Value || '';
}

async function squareCredentials() {
  if (credentials) return credentials;
  let accessToken;
  try {
    accessToken = await getParam(TOKEN_PARAM, true);
  } catch (e) {
    if (e?.name === 'ParameterNotFound') throw new SetupError(`The Square access token isn't in AWS (Parameter Store: ${TOKEN_PARAM}).`);
    if (e?.name === 'AccessDeniedException') throw new SetupError('The admin function can\'t read the Square token yet. Run the infra deploy.');
    throw e;
  }
  let environment = 'sandbox';
  try {
    const raw = (await getParam(ENV_PARAM, false)).trim().toLowerCase();
    if (SQUARE_BASE[raw]) environment = raw;
  } catch (e) {
    if (e?.name !== 'ParameterNotFound') throw e;
  }
  let locationId = '';
  try {
    locationId = await getParam(LOCATION_PARAM, true);
  } catch (e) {
    if (e?.name !== 'ParameterNotFound') throw e;
  }
  credentials = { accessToken, environment, locationId };
  return credentials;
}

async function square(path, body) {
  const { accessToken, environment } = await squareCredentials();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(`${SQUARE_BASE[environment]}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Square-Version': SQUARE_VERSION, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    credentials = null;
    throw new SetupError('Square refused the access token. It may have been revoked or be for the wrong environment.');
  }
  if (res.status === 403) {
    throw new SetupError('The Square token can\'t read orders. Give it the ORDERS_READ permission (a personal access token has it).');
  }
  if (!res.ok) {
    const detail = data.errors?.[0]?.detail || `HTTP ${res.status}`;
    throw new Error(`Square: ${detail}`);
  }
  return data;
}

async function locationIds() {
  try {
    const data = await square('/v2/locations');
    const ids = (data.locations || []).filter(l => l.status !== 'INACTIVE').map(l => l.id);
    if (ids.length) return ids.slice(0, 10);
  } catch (e) {
    if (!(e instanceof SetupError)) throw e;
  }
  const { locationId } = await squareCredentials();
  if (!locationId) throw new SetupError('No Square location found. Add /knead-bake/square-location-id or give the token MERCHANT_PROFILE_READ.');
  return [locationId];
}

/** Completed Square orders closed in [startIso, endIso). One cursor walk per window. */
async function searchOrders(locations, startIso, endIso) {
  const orders = [];
  let cursor;
  do {
    const data = await square('/v2/orders/search', {
      location_ids: locations,
      limit: 1000,
      cursor,
      query: {
        filter: {
          state_filter: { states: ['COMPLETED'] },
          date_time_filter: { closed_at: { start_at: startIso, end_at: endIso } },
        },
        sort: { sort_field: 'CLOSED_AT', sort_order: 'ASC' },
      },
    });
    orders.push(...(data.orders || []));
    cursor = data.cursor;
  } while (cursor);
  return orders;
}

// Month windows, fetched a few at a time, so years of history fit in one request.
export function monthWindows(fromYmd, toYmd) {
  const windows = [];
  let start = fromYmd;
  while (start <= toYmd) {
    const [y, m] = start.split('-').map(Number);
    const nextMonth = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`;
    const end = nextMonth > addDaysYmd(toYmd, 1) ? addDaysYmd(toYmd, 1) : nextMonth;
    windows.push([start, end]);
    start = nextMonth;
  }
  return windows;
}

async function squareOrders(fromYmd, toYmd) {
  const locations = await locationIds();
  // A day either side in UTC; the exact Central day is applied per order.
  const windows = monthWindows(addDaysYmd(fromYmd, -1), addDaysYmd(toYmd, 1));
  const out = [];
  for (let i = 0; i < windows.length; i += WINDOW_CONCURRENCY) {
    const batch = await Promise.all(windows.slice(i, i + WINDOW_CONCURRENCY)
      .map(([s, e]) => searchOrders(locations, `${s}T00:00:00Z`, `${e}T00:00:00Z`)));
    out.push(...batch.flat());
  }
  return out;
}

// ── Merge ──

const FEE_LABEL = 'Online card fee';
const money = (m) => Number(m?.amount) || 0;
const quantity = (li) => Math.round(Number(li.quantity) || 0);

// What the order brought in: sales minus returns, as Square reports it.
export function orderNetCents(order) {
  if (order.net_amounts?.total_money) return money(order.net_amounts.total_money);
  const refunded = (order.refunds || []).filter(r => r.status !== 'REJECTED' && r.status !== 'FAILED').reduce((n, r) => n + money(r.amount_money), 0);
  return money(order.total_money) - refunded;
}

/** Split cents by weight; the parts always add up to exactly cents. */
export function allocate(cents, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  let usedWeight = 0;
  let usedCents = 0;
  return weights.map((w, i) => {
    usedWeight += total ? w : 1;
    const upTo = i === weights.length - 1 ? cents : Math.round((cents * usedWeight) / (total || weights.length));
    const part = upTo - usedCents;
    usedCents = upTo;
    return part;
  });
}

/**
 * Square orders as rows of { date, channel, product, qty, cents } plus per-order records
 * for counts. Pure, so it can be tested without AWS.
 */
export function mergeSales({ preorders, squareOrders, catalogNames = [], fromYmd, toYmd }) {
  const nameByKey = new Map(catalogNames.map(n => [productKey(n), n]));
  const display = (name) => nameByKey.get(productKey(name)) || String(name || 'Custom amount').trim();
  const byPaymentId = new Map(preorders.filter(o => o.squarePaymentId && o.squarePaymentId !== 'unknown').map(o => [o.squarePaymentId, o]));

  // Month windows can overlap at the edges; an order must never count twice.
  const unique = [...new Map(squareOrders.map(o => [o.id, o])).values()];
  const preorderByTender = (o) => (o.tenders || []).flatMap(t => [t.payment_id, t.id]).map(id => byPaymentId.get(id)).find(Boolean);
  const preorderBySquareId = new Map(unique.map(o => [o.id, preorderByTender(o)]));
  // A refund has no tenders of its own: follow it to the original order, or to the payment it refunds.
  const preorderFor = (o) => preorderBySquareId.get(o.id)
    || (o.returns || []).map(r => preorderBySquareId.get(r.source_order_id)).find(Boolean)
    || (o.refunds || []).map(r => byPaymentId.get(r.tender_id)).find(Boolean);
  const refundedBySource = new Map();
  for (const o of unique) {
    const source = (o.returns || []).map(r => r.source_order_id).find(Boolean);
    if (source && source !== o.id) refundedBySource.set(source, (refundedBySource.get(source) || 0) - orderNetCents(o));
  }

  const rows = new Map(); // date|channel|product -> row
  const add = (date, channel, product, qty, cents) => {
    if (!qty && !cents) return;
    const key = `${date}|${channel}|${product}`;
    const row = rows.get(key) || { date, channel, product, qty: 0, cents: 0 };
    row.qty += qty;
    row.cents += cents;
    rows.set(key, row);
  };
  const orders = [];
  const unmatched = new Map();

  for (const so of unique) {
    const date = centralYmd(so.closed_at || so.created_at);
    if (date < fromYmd || date > toYmd) continue;
    const cents = orderNetCents(so);
    const preorder = preorderFor(so);
    const channel = !preorder ? 'walkup' : preorder.orderType === 'SPECIAL' ? 'special' : 'preorder';

    if (preorder) {
      const paid = preorder.totalCents + preorder.feeCents;
      const sign = Math.abs(cents) >= paid ? Math.sign(cents) : cents > 0 ? 1 : 0; // a partial refund returns money, not loaves
      const fee = Math.abs(cents) >= paid ? Math.sign(cents) * preorder.feeCents : 0;
      add(date, channel, FEE_LABEL, 0, fee);
      const parts = allocate(cents - fee, preorder.items.map(i => i.price * i.qty));
      preorder.items.forEach((i, n) => add(date, channel, display(i.name), sign * i.qty, parts[n]));
      if (!preorder.items.length) add(date, channel, 'Custom amount', 0, cents - fee);
    } else {
      const lines = [
        ...(so.line_items || []).map(li => ({ li, sign: 1 })),
        ...(so.returns || []).flatMap(r => r.return_line_items || []).map(li => ({ li, sign: -1 })),
      ];
      let left = cents;
      for (const { li, sign } of lines) {
        if (li.name && !nameByKey.has(productKey(li.name))) unmatched.set(display(li.name), (unmatched.get(display(li.name)) || 0) + 1);
        add(date, channel, display(li.name || li.variation_name), sign * quantity(li), sign * money(li.total_money));
        left -= sign * money(li.total_money);
      }
      add(date, channel, lines.length ? 'Tips and adjustments' : 'Custom amount', 0, left);
    }

    // Refunds, and sales later refunded in full, count as money but not as a sale.
    const total = money(so.total_money);
    const isSale = total > 0 && (refundedBySource.get(so.id) || 0) < total;
    const who = preorder ? String(preorder.phone || '').replace(/\D/g, '').slice(-10) || String(preorder.email || '').trim().toLowerCase() : '';
    // A short one-way key, so the page can count repeat customers for any date range without contact details.
    const customer = who ? createHash('sha256').update(who).digest('hex').slice(0, 12) : '';
    orders.push({ date, channel, cents, isSale, ...(customer ? { customer } : {}) });
  }

  return {
    rows: [...rows.values()].sort((a, b) => a.date.localeCompare(b.date) || a.channel.localeCompare(b.channel) || b.cents - a.cents),
    orders,
    unmatchedSquareItems: [...unmatched.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([name, count]) => ({ name, count })),
  };
}

// Same products and quantities, however the lines are split.
function itemsSignature(items) {
  const qty = new Map();
  for (const i of items) qty.set(productKey(i.name), (qty.get(productKey(i.name)) || 0) + i.qty);
  return [...qty].map(([key, n]) => `${key}×${n}`).sort().join('|');
}

/**
 * Preorders due for pickup in the range that weren't prepaid and have no Square sale to match:
 * assumed paid in cash, as { date, cents } by pickup day. A Square sale with the same items, rung up
 * within 15 minutes of the preorder being marked paid or picked up, is taken as its payment.
 * Never part of sales.
 */
export function assumedCash({ preorders, squareOrders, fromYmd, toYmd }) {
  const salesBySignature = new Map();
  for (const so of new Map(squareOrders.map(o => [o.id, o])).values()) {
    const sig = itemsSignature((so.line_items || []).map(li => ({ name: li.name, qty: quantity(li) })));
    if (!salesBySignature.has(sig)) salesBySignature.set(sig, []);
    salesBySignature.get(sig).push({ id: so.id, at: Date.parse(so.closed_at || so.created_at || '') });
  }
  const used = new Set();
  const inSquare = (o) => {
    const times = [o.paidAt, o.pickedUpAt].map(t => Date.parse(t || '')).filter(Number.isFinite);
    const gap = (sale) => Math.min(...times.map(t => Math.abs(t - sale.at)));
    const match = (salesBySignature.get(itemsSignature(o.items)) || [])
      .filter(sale => !used.has(sale.id) && gap(sale) <= HANDOFF_MATCH_MS)
      .sort((a, b) => gap(a) - gap(b))[0];
    if (match) used.add(match.id);
    return Boolean(match);
  };
  return preorders
    .filter(o => !o.squarePaymentId && o.orderType !== 'SPECIAL' && !INACTIVE_STATUSES.has(String(o.status || '').toUpperCase())
      && o.pickupDate >= fromYmd && o.pickupDate <= toYmd)
    .filter(o => !inSquare(o))
    .map(o => ({ date: o.pickupDate, cents: o.totalCents }));
}

// ── Handler ──

const cache = new Map();

async function build(fromYmd, toYmd, { scanSalesOrders, listCatalogNames }) {
  const [preorderItems, squareList, catalogNames] = await Promise.all([
    scanSalesOrders(fromYmd, toYmd),
    squareOrders(fromYmd, toYmd),
    listCatalogNames(),
  ]);
  const preorders = preorderItems.map((o) => {
    const items = (Array.isArray(o.items) ? o.items : [])
      .filter(i => i && Number(i.qty) > 0)
      .map(i => ({ name: i.name || '', qty: Math.round(Number(i.qty)), price: Number(i.price) || 0 }));
    return {
      pickupDate: o.pickupDate || '',
      status: o.status || '',
      paidAt: o.paidAt || '',
      pickedUpAt: o.pickedUpAt || '',
      orderType: o.orderType || '',
      squarePaymentId: o.squarePaymentId || '',
      phone: o.phone || '',
      email: o.email || '',
      items,
      totalCents: Math.round(Number(o.totalCents) || items.reduce((n, i) => n + i.price * i.qty, 0) * 100),
      feeCents: Math.round(Number(o.processingFeeCents) || 0),
    };
  });
  return {
    connected: true,
    from: fromYmd,
    to: toYmd,
    updatedAt: new Date().toISOString(),
    ...mergeSales({ preorders, squareOrders: squareList, catalogNames, fromYmd, toYmd }),
    assumedCash: assumedCash({ preorders, squareOrders: squareList, fromYmd, toYmd }),
  };
}

export async function getSales(query = {}, { response, scanSalesOrders, listCatalogNames }) {
  const today = centralYmd(new Date());
  const from = YMD.test(query.from || '') ? query.from : addDaysYmd(today, -168);
  const to = YMD.test(query.to || '') && query.to <= today ? query.to : today;
  if (from > to) return response(400, { message: '"from" must be on or before "to".' });
  if (from < '2015-01-01') return response(400, { message: '"from" is too far back.' });

  const key = `${from}:${to}`;
  const hit = cache.get(key);
  const now = Date.now();
  const refresh = query.refresh === '1';
  if (hit && (now - hit.at < CACHE_TTL_MS) && !(refresh && now - hit.at > MIN_REFRESH_MS)) {
    return response(200, { _nocache: true, ...hit.data });
  }
  try {
    const data = await build(from, to, { scanSalesOrders, listCatalogNames });
    cache.set(key, { at: now, data });
    return response(200, { _nocache: true, ...data });
  } catch (e) {
    if (e instanceof SetupError) return response(200, { _nocache: true, connected: false, problem: e.message });
    console.error('Sales report failed:', e);
    return response(502, { message: e.name === 'AbortError' ? 'Square took too long to answer. Try again.' : (e.message || 'Could not load sales.') });
  }
}
