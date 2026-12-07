/**
 * GET /api/admin/sales — one sales dataset for the Sales & products tab:
 * website preorders (DynamoDB) merged with completed Square orders.
 *
 * Counting rules (from how the market runs):
 * - A preorder counts once, on its pickup date, at its order total. A special-market
 *   order counts only once paid (checkout writes it before the card is charged).
 * - Paid online, its Square payment is skipped on the Square side (matched by payment id).
 * - Paid in person through Square POS: a POS sale with the same items, rung up within
 *   15 minutes of the preorder being marked paid or picked up (on any day), is taken as
 *   that preorder's payment and skipped. The preorder still counts on its pickup day.
 * - Any other preorder left unpaid online is assumed paid in cash.
 * - Every other completed Square order is a walk-up sale.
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
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const HANDOFF_MATCH_MS = 15 * 60 * 1000;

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

const money = (m) => Number(m?.amount) || 0;

function refundedCents(order) {
  return (order.refunds || []).filter(r => r.status !== 'REJECTED' && r.status !== 'FAILED').reduce((n, r) => n + money(r.amount_money), 0);
}

// Same products and quantities, however the lines are split.
function itemsSignature(items) {
  const qty = new Map();
  for (const i of items) qty.set(productKey(i.name), (qty.get(productKey(i.name)) || 0) + i.qty);
  return [...qty].map(([key, n]) => `${key}×${n}`).sort().join('|');
}

// What the order brought in. An exchange carries returns: its net amount (sales minus
// returns) is the change; otherwise the total less any refunds.
export function orderNetCents(order) {
  if ((order.returns || []).length && order.net_amounts?.total_money) return money(order.net_amounts.total_money);
  return money(order.total_money) - refundedCents(order);
}

/**
 * Merge preorders and Square orders into rows of { date, channel, product, qty, cents }
 * plus per-order records for counts. Pure, so it can be tested without AWS.
 */
export function mergeSales({ preorders, squareOrders, catalogNames = [], fromYmd, toYmd }) {
  const nameByKey = new Map(catalogNames.map(n => [productKey(n), n]));
  const display = (name) => nameByKey.get(productKey(name)) || String(name || 'Unnamed item').trim();
  const inRange = (ymd) => ymd >= fromYmd && ymd <= toYmd;

  const counts = (o) => !INACTIVE_STATUSES.has(String(o.status || '').toUpperCase())
    && (o.orderType !== 'SPECIAL' || String(o.paymentStatus || '').toUpperCase() === 'PAID');
  const active = preorders.filter(o => inRange(o.pickupDate) && counts(o));
  // Every online preorder payment, whatever its pickup date: a payment taken this week for
  // next Saturday is a preorder, not a walk-up, in every report.
  const onlinePaymentIds = new Set(preorders.map(o => o.squarePaymentId).filter(id => id && id !== 'unknown'));
  const byPaymentId = new Map(preorders.filter(o => o.squarePaymentId).map(o => [o.squarePaymentId, o]));
  // A refund on a preorder's own Square payment comes off that preorder, on its pickup day.
  const refundsByPreorder = new Map();
  const noteRefund = (preorder, so) => {
    const cents = refundedCents(so);
    if (cents) refundsByPreorder.set(preorder.orderId, (refundsByPreorder.get(preorder.orderId) || 0) + cents);
  };

  // Preorders not paid online but handed over (or marked paid) at the market: candidates
  // for a POS sale with the same items rung up at about the same time.
  // Any pickup date: a preorder for next Saturday can be paid at today's market.
  const handoffBySignature = new Map();
  for (const o of preorders.filter(counts)) {
    if (o.squarePaymentId && o.squarePaymentId !== 'unknown') continue;
    // Either moment can sit next to the POS sale: paid first and picked up later, or the reverse.
    const times = [o.paidAt, o.pickedUpAt].map(t => Date.parse(t || '')).filter(Number.isFinite);
    if (!times.length) continue;
    // Keyed by items only: a preorder can be paid the day before or collected late, so the
    // handoff time, not the scheduled pickup day, decides the match.
    const sig = itemsSignature(o.items);
    if (!handoffBySignature.has(sig)) handoffBySignature.set(sig, []);
    handoffBySignature.get(sig).push({ order: o, times });
  }

  const rows = new Map(); // date|channel|product -> row
  const add = (date, channel, product, qty, cents) => {
    const key = `${date}|${channel}|${product}`;
    const row = rows.get(key) || { date, channel, product, qty: 0, cents: 0 };
    row.qty += qty;
    row.cents += cents;
    rows.set(key, row);
  };
  const orders = [];
  const paidBy = new Map(); // preorder id -> 'online' | 'card at pickup' | 'cash (assumed)'
  const unmatched = new Map();
  let skippedOnline = 0;

  for (const so of squareOrders) {
    const date = centralYmd(so.closed_at || so.created_at);
    if (!inRange(date)) continue;
    const paymentIds = (so.tenders || []).flatMap(t => [t.payment_id, t.id]).filter(Boolean);
    const onlineId = paymentIds.find(id => onlinePaymentIds.has(id));
    if (onlineId) {
      skippedOnline += 1;
      noteRefund(byPaymentId.get(onlineId), so);
      continue;
    }
    const items = (so.line_items || []).map(li => ({ name: li.name || li.variation_name || 'Custom amount', qty: Math.round(Number(li.quantity) || 0) }));
    const closedAt = Date.parse(so.closed_at || so.created_at || '');
    const candidates = handoffBySignature.get(itemsSignature(items)) || [];
    let best = -1;
    let bestGap = Infinity;
    candidates.forEach((c, i) => {
      const gap = Math.min(...c.times.map(t => Math.abs(t - closedAt)));
      if (gap <= HANDOFF_MATCH_MS && gap < bestGap && !paidBy.has(c.order.orderId)) {
        best = i;
        bestGap = gap;
      }
    });
    if (best >= 0) {
      paidBy.set(candidates[best].order.orderId, 'card at pickup');
      noteRefund(candidates[best].order, so);
      continue;
    }
    const totalCents = orderNetCents(so);
    const lines = so.line_items || [];
    const returns = (so.returns || []).flatMap(r => r.return_line_items || []);
    const note = (name) => { if (!nameByKey.has(productKey(name))) unmatched.set(display(name), (unmatched.get(display(name)) || 0) + 1); };
    if (returns.length) {
      // Exchange: what was bought counts up, what was returned counts down, line by line.
      for (const li of lines) {
        note(li.name);
        add(date, 'walkup', display(li.name || li.variation_name || 'Custom amount'), Math.round(Number(li.quantity) || 0), money(li.total_money));
      }
      for (const rl of returns) {
        note(rl.name);
        add(date, 'walkup', display(rl.name || rl.variation_name || 'Custom amount'), -Math.round(Number(rl.quantity) || 0), -money(rl.total_money));
      }
    } else {
      const lineSum = lines.reduce((n, li) => n + money(li.total_money), 0);
      for (const li of lines) {
        note(li.name);
        // Spread refunds over the lines in proportion to their totals.
        const share = lineSum ? money(li.total_money) / lineSum : 0;
        add(date, 'walkup', display(li.name || li.variation_name || 'Custom amount'), Math.round(Number(li.quantity) || 0), Math.round(totalCents * share));
      }
      if (!lines.length) add(date, 'walkup', 'Custom amount', 0, totalCents);
    }
    orders.push({ date, channel: 'walkup', cents: totalCents });
  }

  const customers = new Map();
  for (const o of active) {
    const channel = o.orderType === 'SPECIAL' ? 'special' : 'preorder';
    const lineSum = o.items.reduce((n, i) => n + (Number(i.price) || 0) * i.qty * 100, 0);
    for (const i of o.items) {
      const share = lineSum ? ((Number(i.price) || 0) * i.qty * 100) / lineSum : 1 / o.items.length;
      add(o.pickupDate, channel, display(i.name), i.qty, Math.round(o.totalCents * share));
    }
    const refund = Math.min(o.totalCents, refundsByPreorder.get(o.orderId) || 0);
    if (refund) add(o.pickupDate, channel, 'Refunds', 0, -refund);
    if (!paidBy.has(o.orderId)) paidBy.set(o.orderId, o.squarePaymentId && o.squarePaymentId !== 'unknown' ? 'online' : 'cash (assumed)');
    const who = String(o.phone || '').replace(/\D/g, '').slice(-10) || String(o.email || '').trim().toLowerCase();
    // A short one-way key, so the page can count repeat customers for any date range without contact details.
    const customer = who ? createHash('sha256').update(who).digest('hex').slice(0, 12) : '';
    orders.push({ date: o.pickupDate, channel, cents: o.totalCents - refund, paidBy: paidBy.get(o.orderId), customer });
    if (who) customers.set(who, (customers.get(who) || 0) + 1);
  }

  const payment = { online: 0, 'card at pickup': 0, 'cash (assumed)': 0 };
  for (const o of orders) if (o.paidBy) payment[o.paidBy] += 1;

  return {
    rows: [...rows.values()].sort((a, b) => a.date.localeCompare(b.date) || a.channel.localeCompare(b.channel) || b.cents - a.cents),
    orders,
    customers: { total: customers.size, repeat: [...customers.values()].filter(n => n > 1).length },
    preorderPayments: payment,
    skippedOnlineSquareOrders: skippedOnline,
    unmatchedSquareItems: [...unmatched.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([name, count]) => ({ name, count })),
  };
}

// ── Handler ──

const cache = new Map();

async function build(fromYmd, toYmd, { scanOrdersByPickup, listCatalogNames }) {
  const [preorderItems, squareList, catalogNames] = await Promise.all([
    scanOrdersByPickup(fromYmd, toYmd),
    squareOrders(fromYmd, toYmd),
    listCatalogNames(),
  ]);
  const preorders = preorderItems.map(o => ({
    orderId: o.orderId,
    pickupDate: o.pickupDate,
    status: o.status,
    orderType: o.orderType || '',
    paymentStatus: o.paymentStatus || '',
    squarePaymentId: o.squarePaymentId || '',
    phone: o.phone || '',
    email: o.email || '',
    pickedUpAt: o.pickedUpAt || '',
    paidAt: o.paidAt || '',
    items: (Array.isArray(o.items) ? o.items : [])
      .filter(i => i && Number(i.qty) > 0)
      .map(i => ({ name: i.name || '', qty: Math.round(Number(i.qty)), price: Number(i.price) || 0 })),
    totalCents: Number(o.totalCents) > 0
      ? Math.round(Number(o.totalCents))
      : Math.round((Array.isArray(o.items) ? o.items : []).reduce((n, i) => n + (Number(i.price) || 0) * Math.round(Number(i.qty) || 0), 0) * 100),
  }));
  return {
    connected: true,
    from: fromYmd,
    to: toYmd,
    updatedAt: new Date().toISOString(),
    ...mergeSales({ preorders, squareOrders: squareList, catalogNames, fromYmd, toYmd }),
  };
}

export async function getSales(query = {}, { response, scanOrdersByPickup, listCatalogNames }) {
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
    const data = await build(from, to, { scanOrdersByPickup, listCatalogNames });
    cache.set(key, { at: now, data });
    return response(200, { _nocache: true, ...data });
  } catch (e) {
    if (e instanceof SetupError) return response(200, { _nocache: true, connected: false, problem: e.message });
    console.error('Sales report failed:', e);
    return response(502, { message: e.name === 'AbortError' ? 'Square took too long to answer. Try again.' : (e.message || 'Could not load sales.') });
  }
}
