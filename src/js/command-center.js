/**
 * Command Center — the Today and Pickups tabs on the admin page.
 * Today: the current or next market at a glance. Pickups: a big-button checklist
 * for handing out preorders at the market table.
 * Reads the existing admin API; pickups are saved with
 * POST /api/admin/orders/{id}/pay and a { pickedUp } body.
 */

import { getMarketInfo } from './market-dates.js';
import {
  buildConfirmationText, buildPickupReminderText, buildSmsHref, getFirstName,
} from './text-confirmation.js';

const TZ = 'America/Chicago';
// Market hours and pickup cutoff as published in content/site-config.json.
const MARKET_OPEN_HOUR = 9;
const PICKUP_CUTOFF_HOUR = 12;
const LOW_STOCK_QTY = 3; // same threshold as the Inventory tab badge
// How long a finished save is re-applied to refreshed data: a refresh can carry a
// snapshot taken before the save, or before the pickup-date index caught up.
const RECENT_SAVE_MS = 15000;

const svg = (paths, size = 18, width = 2) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICONS = {
  message: svg('<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>'),
  alert: svg('<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>'),
  clock: svg('<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>'),
  box: svg('<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>'),
  info: svg('<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>'),
  check: svg('<polyline points="20 6 9 17 4 12"/>', 16, 3),
  arrow: svg('<line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>', 18, 2.2),
};

// ── Formatting helpers ──

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Wall-clock time in Central, as a local Date (same approach as market-dates.js).
function centralNow() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
}

function toYmd(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function ymdToUtcNoon(ymd) {
  return new Date(`${ymd}T12:00:00Z`);
}

function addDaysYmd(ymd, days) {
  const d = ymdToUtcNoon(ymd);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Sunday that starts the admin summary week containing ymd.
function weekStartOf(ymd) {
  return addDaysYmd(ymd, -ymdToUtcNoon(ymd).getUTCDay());
}

function formatDay(ymd) {
  return ymdToUtcNoon(ymd).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function money(cents) {
  const n = Math.round(Number(cents) || 0);
  return (n / 100).toLocaleString('en-US', {
    style: 'currency', currency: 'USD', minimumFractionDigits: n % 100 ? 2 : 0, maximumFractionDigits: 2,
  });
}

function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

function sum(list, pick) {
  return list.reduce((total, x) => total + (Number(pick(x)) || 0), 0);
}

function isPaid(order) {
  return String(order.paymentStatus || '').toUpperCase() === 'PAID' || order.paid === true;
}

function isPaidOnline(order) {
  return isPaid(order) && String(order.paymentMethod || '').toUpperCase() === 'SQUARE';
}

// "Jalapeño Cheddar Sourdough" -> "Jalapeño Cheddar"; "Sourdough Starter (Jar)" -> "Starter (Jar)"
function shortItemName(name) {
  return String(name || '').replace(/^Sourdough\s+/i, '').replace(/\s+Sourdough$/i, '').trim();
}

function itemsText(order) {
  return (order.items || []).map(item => `${item.qty}× ${shortItemName(item.name)}`).join(' · ');
}

function firstNames(orders, max = 3) {
  const names = orders.map(o => getFirstName(o.name) || 'Customer');
  return names.length > max ? `${names.slice(0, max).join(', ')} +${names.length - max} more` : names.join(', ');
}

function timeUntil(now, hour) {
  const end = new Date(now);
  end.setHours(hour, 0, 0, 0);
  const mins = Math.max(0, Math.round((end - now) / 60000));
  const h = Math.floor(mins / 60);
  return h ? `${h} h ${mins % 60} m` : `${mins} m`;
}

// Where the market day stands: 'upcoming' (not today), 'before' 9 AM, 'open' until noon, 'pastCutoff'.
// After 1 PM getMarketInfo() already points at the next market, so that reads as 'upcoming'.
function marketPhase(marketYmd) {
  const now = centralNow();
  if (marketYmd !== toYmd(now)) return { kind: 'upcoming', now };
  const hour = now.getHours() + now.getMinutes() / 60;
  if (hour < MARKET_OPEN_HOUR) return { kind: 'before', now };
  if (hour < PICKUP_CUTOFF_HOUR) return { kind: 'open', now };
  return { kind: 'pastCutoff', now };
}

function tally(orders) {
  const waiting = orders.filter(o => !o.pickedUpAt);
  const unpaid = orders.filter(o => !isPaid(o));
  return {
    total: orders.length,
    picked: orders.length - waiting.length,
    waiting,
    unpaid,
    untexted: waiting.filter(o => !o.textedAt),
    dueCents: sum(orders, o => o.totalCents),
    paidCents: sum(orders.filter(isPaid), o => o.totalCents),
    toCollectCents: sum(unpaid, o => o.totalCents),
    itemsAll: sum(orders, o => o.totalQty),
    itemsWaiting: sum(waiting, o => o.totalQty),
  };
}

function pct(part, whole) {
  return whole ? Math.round((part / whole) * 1000) / 10 : 0;
}

// ── Command Center ──

export function createCommandCenter({ authFetch, apiBase, showToast, openTab, onOrdersChanged = () => {} }) {
  const state = {
    market: null,      // { ymd, preorderOpen, skipped }
    orders: [],        // active orders for the market day, sorted by name
    following: null,   // { ymd, orders } for the market after it
    products: [],      // inventory, for sold-out and low-stock alerts
    filter: 'waiting',
    query: '',
    busy: new Set(),           // order ids with a save in flight
    markedPaid: new Set(),     // orders marked paid by a pickup tap, so undo can clear both
    handoffs: new Map(),       // orderId -> { body, pickedUpAt, doneAt } for recent pickup saves
    pendingTexted: new Map(),  // orderId -> { textedAt, doneAt } for recent texted saves
    liveUsers: null,           // people on the site now (Google Analytics), null if unavailable
    loading: null,
  };

  const $ = (id) => document.getElementById(id);

  async function getJson(url) {
    const res = await authFetch(url);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Request failed.');
    return data;
  }

  async function fetchOrdersFor(ymd) {
    const data = await getJson(`${apiBase}/api/admin/preorders/summary?weekStart=${encodeURIComponent(weekStartOf(ymd))}`);
    return (data.summary?.orders || []).filter(order => order.pickupDate === ymd);
  }

  // People on the site in the last 30 minutes. Optional: Today works without Analytics.
  async function fetchLiveUsers() {
    try {
      const res = await authFetch(`${apiBase}/api/admin/analytics?view=realtime`);
      if (!res.ok) return null;
      const data = await res.json();
      return data.connected ? Number(data.realtime?.activeUsers) || 0 : null;
    } catch {
      return null;
    }
  }

  async function fetchProducts() {
    const data = await getJson(`${apiBase}/api/admin/inventory`);
    return (data.products || []).filter(p => p.available && !p.archived);
  }

  const findOrder = (orderId) => state.orders.find(o => o.orderId === orderId);

  // Re-apply saves still in flight or finished in the last few seconds, so a refresh
  // that started before them can't put an order back to waiting or untexted.
  function reapplyRecentSaves(orders) {
    const now = Date.now();
    const byId = new Map(orders.map(o => [o.orderId, o]));
    for (const [id, handoff] of state.handoffs) {
      if (handoff.doneAt && now - handoff.doneAt > RECENT_SAVE_MS) {
        state.handoffs.delete(id);
      } else if (byId.has(id)) {
        applyHandoff(byId.get(id), handoff.body, handoff.pickedUpAt);
      }
    }
    for (const [id, texted] of state.pendingTexted) {
      if (texted.doneAt && now - texted.doneAt > RECENT_SAVE_MS) {
        state.pendingTexted.delete(id);
      } else if (byId.has(id) && !byId.get(id).textedAt) {
        byId.get(id).textedAt = texted.textedAt;
      }
    }
    return orders;
  }

  async function loadData() {
    const info = await getMarketInfo();
    const ymd = info?.nextMarket?.dateISO;
    if (!ymd) throw new Error('Could not work out the next market date.');
    const followingYmd = addDaysYmd(ymd, 7);

    const [orders, followingOrders, products] = await Promise.all([
      fetchOrdersFor(ymd),
      fetchOrdersFor(followingYmd),
      fetchProducts(),
    ]);

    state.market = {
      ymd,
      preorderOpen: !!info.preorderOpen,
      skipped: info.skippedThisWeek ? { date: info.skippedDate, reason: info.skipReason } : null,
    };
    state.orders = reapplyRecentSaves(orders)
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' }));
    state.following = { ymd: followingYmd, orders: followingOrders };
    state.products = products;
  }

  // Fetched on its own, so a slow or broken Analytics never holds up the orders.
  async function refreshLiveUsers() {
    state.liveUsers = await fetchLiveUsers();
    const el = $('cc-today-live');
    if (el) el.innerHTML = liveUsersHtml();
  }

  function liveUsersHtml() {
    return state.liveUsers == null ? '' : ` · <span class="tr-live" aria-hidden="true"></span>${state.liveUsers} on site now`;
  }

  // One load at a time, shared by both tabs; a silent reload keeps the current
  // screen until new data arrives.
  async function load({ silent = false } = {}) {
    if (state.loading) return state.loading;
    refreshLiveUsers();
    const views = ['today', 'pickups'];
    const errorEls = views.map(v => $(`cc-${v}-error`)).filter(Boolean);
    const statusEls = views.map(v => $(`cc-${v}-status`)).filter(Boolean);
    if (!silent) statusEls.forEach(el => el.classList.remove('hidden'));
    errorEls.forEach(el => el.classList.add('hidden'));

    state.loading = (async () => {
      try {
        await loadData();
        renderActive();
      } catch (e) {
        errorEls.forEach((el) => {
          el.textContent = e.message || 'Could not load the Command Center.';
          el.classList.remove('hidden');
        });
      } finally {
        statusEls.forEach(el => el.classList.add('hidden'));
        state.loading = null;
      }
    })();
    return state.loading;
  }

  // ── Today ──

  function heroHtml(t, phase) {
    const { market } = state;
    const day = formatDay(market.ymd);

    if (phase.kind === 'upcoming') {
      const pill = market.preorderOpen ? `Orders close ${day.split(',')[0]} 9 AM` : 'Orders closed';
      return `
        <section class="cc-hero" aria-label="Next market">
          <div class="cc-hero__top">
            <span class="cc-eyebrow">Next market · ${escapeHtml(day)}</span>
            <span class="cc-pill">${escapeHtml(pill)}</span>
          </div>
          <div class="cc-big">
            <span class="cc-big__num">${t.total}</span>
            <span class="cc-big__label">${t.total === 1 ? 'preorder' : 'preorders'} so far</span>
          </div>
          <div class="cc-hero__stats">
            <div><strong>${t.itemsAll}</strong><span>${t.itemsAll === 1 ? 'item' : 'items'} ordered</span></div>
            <div><strong>${money(t.dueCents)}</strong><span>total, ${money(t.paidCents)} paid</span></div>
          </div>
          <button type="button" class="cc-btn-gold" data-cc-open="pickups">See the pickup list ${ICONS.arrow}</button>
        </section>`;
    }

    const time = {
      before: { value: '9 AM', label: 'market opens' },
      open: { value: timeUntil(phase.now, PICKUP_CUTOFF_HOUR), label: 'until the noon pickup cutoff' },
      pastCutoff: { value: 'Past noon', label: 'unclaimed orders can go to walk-ups' },
    }[phase.kind];

    return `
      <section class="cc-hero" aria-label="Market status">
        <div class="cc-hero__top">
          <span class="cc-eyebrow">Castell Street Market</span>
          <span class="cc-pill">${phase.kind === 'before' ? 'Opens 9 AM' : 'Open till 1 PM'}</span>
        </div>
        <div class="cc-big">
          <span class="cc-big__num">${t.picked}<span class="cc-big__of"> of ${t.total}</span></span>
          <span class="cc-big__label">preorders picked up</span>
        </div>
        <div class="cc-bar" role="progressbar" aria-label="Preorders picked up" aria-valuemin="0" aria-valuemax="${t.total}" aria-valuenow="${t.picked}"><span style="width:${pct(t.picked, t.total)}%"></span></div>
        <div class="cc-hero__stats">
          <div><strong>${money(t.paidCents)}</strong><span>paid of ${money(t.dueCents)}</span></div>
          <div><strong>${escapeHtml(time.value)}</strong><span>${escapeHtml(time.label)}</span></div>
        </div>
        <button type="button" class="cc-btn-gold" data-cc-open="pickups">Open pickups · ${t.waiting.length} waiting ${ICONS.arrow}</button>
      </section>`;
  }

  function attentionRows(t, phase) {
    const rows = [];
    const soldOut = state.products.filter(p => (Number(p.currentQty) || 0) <= 0);
    const low = state.products.filter(p => {
      const qty = Number(p.currentQty) || 0;
      return qty > 0 && qty <= LOW_STOCK_QTY;
    });

    if (state.market.skipped) {
      const { date, reason } = state.market.skipped;
      rows.push({ tone: 'ok', icon: 'info', title: `No market ${date}`, note: reason || 'Marked as a skip date.' });
    }
    if (phase.kind === 'pastCutoff' && t.waiting.length) {
      rows.push({
        tone: 'alert', icon: 'clock',
        title: `${plural(t.waiting.length, 'order')} not picked up by noon`,
        note: firstNames(t.waiting),
        action: { label: 'View', tab: 'pickups', filter: 'waiting' },
      });
    }
    if (t.untexted.length) {
      rows.push({
        tone: 'gold', icon: 'message',
        title: `${plural(t.untexted.length, 'order')} not texted`,
        note: firstNames(t.untexted),
        action: { label: 'Text them', tab: 'pickups', filter: 'untexted' },
      });
    }
    if (soldOut.length) {
      rows.push({
        tone: 'alert', icon: 'alert',
        title: soldOut.length === 1 ? `${shortItemName(soldOut[0].name)} is sold out online` : `${soldOut.length} items sold out online`,
        note: soldOut.length === 1 ? 'Add stock to reopen preorders.' : soldOut.map(p => shortItemName(p.name)).join(', '),
        action: { label: 'Inventory', tab: 'inventory' },
      });
    }
    if (low.length) {
      rows.push({
        tone: 'gold', icon: 'box',
        title: `${plural(low.length, 'item')} running low online`,
        note: low.map(p => `${shortItemName(p.name)} (${Number(p.currentQty)} left)`).join(', '),
        action: { label: 'Inventory', tab: 'inventory' },
      });
    }
    if (!rows.length) {
      rows.push({ tone: 'ok', icon: 'check', title: 'Nothing needs attention', note: 'Every order is texted and online stock looks fine.' });
    }
    return rows;
  }

  function attentionHtml(rows) {
    return rows.map(row => `
      <div class="cc-attn__row">
        <span class="cc-attn__icon cc-attn__icon--${row.tone}">${ICONS[row.icon]}</span>
        <div class="cc-attn__text">
          <strong>${escapeHtml(row.title)}</strong>
          <span>${escapeHtml(row.note)}</span>
        </div>
        ${row.action ? `<button type="button" class="cc-btn-outline" data-cc-open="${row.action.tab}"${row.action.filter ? ` data-cc-filter="${row.action.filter}"` : ''}>${escapeHtml(row.action.label)}</button>` : ''}
      </div>`).join('');
  }

  function statHtml(label, value, note) {
    return `
      <div class="cc-stat">
        <span class="cc-stat__label">${escapeHtml(label)}</span>
        <span class="cc-stat__value">${escapeHtml(value)}</span>
        <span class="cc-stat__note">${escapeHtml(note)}</span>
      </div>`;
  }

  function renderToday() {
    const body = $('cc-today-body');
    if (!body || !state.market) return;
    const t = tally(state.orders);
    const phase = marketPhase(state.market.ymd);
    const onMarketDay = phase.kind !== 'upcoming';
    const following = state.following || { ymd: addDaysYmd(state.market.ymd, 7), orders: [] };
    const soldOutCount = state.products.filter(p => (Number(p.currentQty) || 0) <= 0).length;
    const lowCount = state.products.filter(p => {
      const qty = Number(p.currentQty) || 0;
      return qty > 0 && qty <= LOW_STOCK_QTY;
    }).length;
    const today = centralNow();

    body.innerHTML = `
      <div class="cc-head">
        <div>
          <h2 class="cc-title">Today</h2>
          <p class="cc-sub">${escapeHtml(formatDay(toYmd(today)))}${onMarketDay ? ' · Market day' : ''}<span id="cc-today-live">${liveUsersHtml()}</span></p>
        </div>
        <button type="button" class="btn btn--outline btn--sm" data-cc-refresh>Refresh</button>
      </div>
      ${heroHtml(t, phase)}
      <h3 class="cc-section-title">Needs attention</h3>
      <div class="cc-attn">${attentionHtml(attentionRows(t, phase))}</div>
      <div class="cc-stats">
        ${onMarketDay
          ? statHtml('Items still to hand out', String(t.itemsWaiting), `${plural(t.waiting.length, 'order')} waiting`)
          : statHtml('Items ordered', String(t.itemsAll), plural(t.total, 'order'))}
        ${statHtml('Still to collect', money(t.toCollectCents), plural(t.unpaid.length, 'unpaid order'))}
        ${statHtml(`${formatDay(following.ymd)} so far`, String(following.orders.length), plural(sum(following.orders, o => o.totalQty), 'item'))}
        ${statHtml('Online stock', soldOutCount ? `${soldOutCount} sold out` : 'In stock', lowCount ? `${lowCount} running low` : 'Nothing running low')}
      </div>`;
  }

  // ── Pickups ──

  function visibleOrders() {
    const q = state.query.trim().toLowerCase();
    return state.orders.filter(order => {
      const done = !!order.pickedUpAt;
      const inFilter = {
        waiting: !done,
        picked: done,
        untexted: !done && !order.textedAt,
        all: true,
      }[state.filter] ?? !done;
      return inFilter && (!q || String(order.name || '').toLowerCase().includes(q));
    });
  }

  function orderRowHtml(order) {
    const id = escapeHtml(order.orderId);
    const done = !!order.pickedUpAt;
    const paid = isPaid(order);
    const busy = state.busy.has(order.orderId);
    const first = getFirstName(order.name) || 'customer';
    const smsBody = order.textedAt ? buildPickupReminderText(order) : buildConfirmationText(order, { paid });
    const sms = done ? '' : buildSmsHref(order.phone, smsBody);
    const tags = [
      !done && !order.textedAt ? '<span class="cc-tag">Not texted</span>' : '',
      paid
        ? `<span class="cc-tag cc-tag--paid">${isPaidOnline(order) ? 'Paid online' : 'Paid'}</span>`
        : `<span class="cc-tag cc-tag--due">Due ${money(order.totalCents)}</span>`,
    ].join('');
    const pickLabel = done
      ? `${ICONS.check}<span>Picked up</span>`
      : `<span>Picked up</span>${paid ? '' : `<small>&amp; paid ${money(order.totalCents)}</small>`}`;

    return `
      <article class="cc-order${done ? ' is-done' : ''}">
        <div class="cc-order__top">
          <div class="cc-order__who">
            <span class="cc-order__name">${escapeHtml(order.name || 'Customer')}</span>
            <span class="cc-order__total">${money(order.totalCents)}</span>
          </div>
          ${sms ? `<a class="cc-icon-btn" href="${escapeHtml(sms)}" data-cc-text="${id}" aria-label="Text ${escapeHtml(first)}">${ICONS.message}</a>` : ''}
          <button type="button" class="cc-pick" data-cc-pick="${id}" aria-pressed="${done}"${busy ? ' disabled' : ''}>${pickLabel}</button>
        </div>
        <div class="cc-order__meta">${tags}${escapeHtml(itemsText(order))}</div>
        ${order.notes ? `<div class="cc-order__note">Note: ${escapeHtml(order.notes)}</div>` : ''}
      </article>`;
  }

  function renderPickupList() {
    const list = $('cc-pickups-list');
    if (!list) return;
    if (!state.orders.length) {
      list.innerHTML = `<p class="cc-empty">No preorders for ${escapeHtml(formatDay(state.market.ymd))} yet.</p>`;
      return;
    }
    const rows = visibleOrders();
    list.innerHTML = rows.length
      ? rows.map(orderRowHtml).join('')
      : '<p class="cc-empty">No pickups match.</p>';
  }

  function renderPickups() {
    if (!state.market) return;
    const t = tally(state.orders);
    const phase = marketPhase(state.market.ymd);
    const day = formatDay(state.market.ymd);
    const timeNote = {
      upcoming: `market is ${day}`,
      before: 'market opens at 9 AM',
      open: `${timeUntil(phase.now, PICKUP_CUTOFF_HOUR)} until the noon cutoff`,
      pastCutoff: 'past the noon cutoff',
    }[phase.kind];

    const sub = $('cc-pickups-sub');
    if (sub) sub.textContent = `${day} · ${plural(t.total, 'order')} · pay at pickup · noon cutoff`;

    const progress = $('cc-pickups-progress');
    if (progress) {
      progress.innerHTML = `
        <div class="cc-progress">
          <div class="cc-progress__top">
            <span><strong class="cc-progress__num">${t.picked}</strong> of ${t.total} picked up</span>
            <span><strong>${money(t.paidCents)}</strong> <span class="cc-muted">paid of ${money(t.dueCents)}</span></span>
          </div>
          <div class="cc-bar cc-bar--light" role="progressbar" aria-label="Preorders picked up" aria-valuemin="0" aria-valuemax="${t.total}" aria-valuenow="${t.picked}"><span style="width:${pct(t.picked, t.total)}%"></span></div>
          <span class="cc-progress__note">${t.waiting.length} waiting · ${escapeHtml(timeNote)}</span>
        </div>`;
    }

    if (state.filter === 'untexted' && !t.untexted.length) state.filter = 'waiting';
    const chips = [
      ['waiting', 'Waiting', t.waiting.length],
      ['picked', 'Picked up', t.picked],
      ['all', 'All', t.total],
      ...(t.untexted.length ? [['untexted', 'Not texted', t.untexted.length]] : []),
    ];
    const chipsEl = $('cc-pickups-chips');
    if (chipsEl) {
      chipsEl.innerHTML = chips.map(([key, label, count]) =>
        `<button type="button" class="cc-chip" data-cc-filter="${key}" aria-pressed="${state.filter === key}">${label} ${count}</button>`).join('');
    }

    const search = $('cc-pickups-search');
    if (search && search.value !== state.query) search.value = state.query;
    renderPickupList();
  }

  function renderActive() {
    if (!$('panel-today')?.classList.contains('hidden')) renderToday();
    if (!$('panel-pickups')?.classList.contains('hidden')) renderPickups();
  }

  function applyHandoff(order, body, pickedUpAt) {
    order.pickedUpAt = body.pickedUp ? pickedUpAt : '';
    if (body.paid === true) Object.assign(order, { paid: true, paymentStatus: 'PAID', paymentMethod: 'MANUAL' });
    if (body.paid === false) Object.assign(order, { paid: false, paymentStatus: 'UNPAID', paymentMethod: '' });
  }

  async function togglePickup(orderId) {
    const order = findOrder(orderId);
    if (!order || state.busy.has(orderId)) return;

    const pickingUp = !order.pickedUpAt;
    const body = { pickedUp: pickingUp };
    // Saturday preorders are paid at the table, so handing one over also marks it paid.
    if (pickingUp && !isPaid(order)) body.paid = true;
    // Undoing a handover that marked it paid puts the payment back too.
    if (!pickingUp && state.markedPaid.has(orderId)) body.paid = false;

    const before = {
      pickedUpAt: order.pickedUpAt, paid: order.paid, paymentStatus: order.paymentStatus, paymentMethod: order.paymentMethod,
    };
    const handoff = { body, pickedUpAt: pickingUp ? new Date().toISOString() : '', doneAt: 0 };
    state.handoffs.set(orderId, handoff);
    applyHandoff(order, body, handoff.pickedUpAt);
    state.busy.add(orderId);
    renderPickups();

    try {
      const res = await authFetch(`${apiBase}/api/admin/orders/${encodeURIComponent(orderId)}/pay`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'Could not save the pickup.');
      handoff.pickedUpAt = data.pickedUpAt || '';
      handoff.doneAt = Date.now();
      // A refresh may have swapped in new order objects while this was saving.
      [order, findOrder(orderId)].forEach(o => o && applyHandoff(o, body, handoff.pickedUpAt));
      if (body.paid === true) state.markedPaid.add(orderId);
      if (body.paid === false) state.markedPaid.delete(orderId);
      onOrdersChanged();
      const first = getFirstName(order.name) || 'Customer';
      showToast(pickingUp
        ? `${first} picked up${body.paid ? ` · ${money(order.totalCents)} marked paid` : ''}`
        : `${first} is back on the waiting list`);
    } catch (e) {
      state.handoffs.delete(orderId);
      [order, findOrder(orderId)].forEach(o => o && Object.assign(o, before));
      showToast(e.message || 'Could not save the pickup.', 'error', 4000);
    } finally {
      state.busy.delete(orderId);
      renderPickups();
    }
  }

  // Tapping Text opens Messages. A first text is the order confirmation, so record it;
  // a reminder to someone already texted changes nothing.
  function markTexted(orderId) {
    const order = findOrder(orderId);
    if (!order || order.textedAt) return;
    const pending = { textedAt: new Date().toISOString(), doneAt: 0 };
    order.textedAt = pending.textedAt;
    state.pendingTexted.set(orderId, pending);

    authFetch(`${apiBase}/api/admin/orders/${encodeURIComponent(orderId)}/texted`, {
      method: 'POST',
      body: JSON.stringify({ texted: true }),
      keepalive: true,
    })
      .then(async (res) => {
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.message || 'Could not mark the order as texted.');
        }
        pending.doneAt = Date.now();
        onOrdersChanged();
      })
      .catch((e) => {
        state.pendingTexted.delete(orderId);
        [order, findOrder(orderId)].forEach((o) => { if (o) o.textedAt = ''; });
        showToast(e.message || 'Could not mark the order as texted.', 'error', 4000);
      })
      .finally(() => renderActive());

    // Re-render after Messages opens, so the link isn't replaced mid-tap.
    setTimeout(renderActive, 400);
  }

  function handleClick(e) {
    const pick = e.target.closest('[data-cc-pick]');
    if (pick) {
      togglePickup(pick.dataset.ccPick);
      return;
    }
    const text = e.target.closest('[data-cc-text]');
    if (text) {
      markTexted(text.dataset.ccText);
      return; // let the sms: link open Messages
    }
    const open = e.target.closest('[data-cc-open]');
    if (open) {
      if (open.dataset.ccFilter) state.filter = open.dataset.ccFilter;
      openTab(open.dataset.ccOpen);
      return;
    }
    const chip = e.target.closest('[data-cc-filter]');
    if (chip) {
      state.filter = chip.dataset.ccFilter;
      renderPickups();
      return;
    }
    if (e.target.closest('[data-cc-refresh]')) load();
  }

  function init() {
    $('panel-today')?.addEventListener('click', handleClick);
    $('panel-pickups')?.addEventListener('click', handleClick);
    $('cc-pickups-search')?.addEventListener('input', (e) => {
      state.query = e.target.value;
      renderPickupList();
    });

    // Coming back to the page (for example from Messages) refreshes the numbers.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden || state.busy.size || $('admin-content')?.classList.contains('hidden')) return;
      if (!$('panel-today')?.classList.contains('hidden') || !$('panel-pickups')?.classList.contains('hidden')) {
        load({ silent: true });
      }
    });
  }

  // Tabs call these on every visit; once data is on screen, reloads are silent.
  return {
    init,
    loadToday: () => load({ silent: !!state.market }),
    loadPickups: () => load({ silent: !!state.market }),
  };
}
