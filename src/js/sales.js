/**
 * Sales & products tab: Square sales, with prepaid website preorders labelled, from
 * GET /api/admin/sales (see infra/lambda/admin/sales.mjs for the counting rules).
 */

const COTTAGE_LIMIT_KEY = 'kb.sales.cottageLimit';
const DEFAULT_COTTAGE_LIMIT = 150000; // Texas, SB 541 (Sep 1, 2025); DSHS adjusts it for inflation
const ALL_TIME_FROM = '2023-01-01';
const REUSE_MS = 5 * 60 * 1000; // a range switch reuses loaded data this long; a tab revisit always refetches
const CHANNELS = [
  { key: 'preorder', label: 'Prepaid preorders', cls: 'sl-pre' },
  { key: 'walkup', label: 'At the market', cls: 'sl-walk' },
  { key: 'special', label: 'Prepaid special markets', cls: 'sl-special' },
];

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function addDaysYmd(ymd, days) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const todayCentral = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const shortDay = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const monthLabel = (ym) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' });

function dollars(cents, { compact = false } = {}) {
  const n = (Number(cents) || 0) / 100;
  if (compact && Math.abs(n) >= 10000) return `$${(n / 1000).toFixed(1)}k`;
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: n % 1 ? 2 : 0 });
}

// Saturday that ends the market week containing ymd.
export function weekEnding(ymd) {
  const day = new Date(`${ymd}T12:00:00Z`).getUTCDay();
  return addDaysYmd(ymd, (6 - day + 7) % 7);
}

/** The windows a range shows: current period and the one it is compared with. */
export function periodsFor(range, today) {
  if (range === 'ytd') {
    const year = today.slice(0, 4);
    const lastYear = String(Number(year) - 1);
    return { from: `${year}-01-01`, to: today, prevFrom: `${lastYear}-01-01`, prevTo: `${lastYear}${today.slice(4)}`, label: `Year to date, ${year}` };
  }
  if (range === 'all') return { from: ALL_TIME_FROM, to: today, prevFrom: null, prevTo: null, label: `All history since ${ALL_TIME_FROM.slice(0, 4)}` };
  // The last 12 finished market weeks (Sunday to Saturday), so the bars and the label agree.
  const isSaturday = new Date(`${today}T12:00:00Z`).getUTCDay() === 6;
  const to = isSaturday ? today : addDaysYmd(weekEnding(today), -7);
  const from = addDaysYmd(to, -83);
  return { from, to, prevFrom: addDaysYmd(from, -84), prevTo: addDaysYmd(from, -1), label: `Last 12 market weeks, ${shortDay(addDaysYmd(from, 6))} to ${shortDay(to)}` };
}

/** Totals for one window of the dataset. */
export function summarize(data, from, to) {
  const inside = (d) => d >= from && d <= to;
  const rows = data.rows.filter(r => inside(r.date));
  const orders = data.orders.filter(o => inside(o.date) && o.isSale !== false);
  const byChannel = Object.fromEntries(CHANNELS.map(c => [c.key, 0]));
  for (const r of rows) byChannel[r.channel] = (byChannel[r.channel] || 0) + r.cents;
  const gross = Object.values(byChannel).reduce((a, b) => a + b, 0);
  const preorders = orders.filter(o => o.channel !== 'walkup');
  const seen = new Map();
  for (const o of preorders) if (o.customer) seen.set(o.customer, (seen.get(o.customer) || 0) + 1);
  const prepaid = byChannel.preorder + byChannel.special;

  const products = new Map();
  for (const r of rows) {
    const p = products.get(r.product) || { name: r.product, qty: 0, cents: 0, preQty: 0, preCents: 0 };
    p.qty += r.qty;
    p.cents += r.cents;
    if (r.channel !== 'walkup') {
      p.preQty += r.qty;
      p.preCents += r.cents;
    }
    products.set(r.product, p);
  }
  return {
    gross,
    byChannel,
    preorderCount: preorders.length,
    walkupCount: orders.length - preorders.length,
    prepaid,
    avgPreorder: preorders.length ? Math.round(prepaid / preorders.length) : 0,
    customers: seen.size,
    repeat: [...seen.values()].filter(n => n > 1).length,
    products: [...products.values()].sort((a, b) => b.cents - a.cents),
  };
}

/** Bars by market week, or by month when there would be too many weeks. */
export function buckets(rows, from, to) {
  const byMonth = (Date.parse(to) - Date.parse(from)) / 86400000 > 26 * 7;
  const keyOf = (d) => (byMonth ? d.slice(0, 7) : weekEnding(d));
  const map = new Map();
  for (let d = keyOf(from); d <= keyOf(to);) {
    map.set(d, { key: d, preorder: 0, walkup: 0, special: 0 });
    d = byMonth ? (d.slice(5) === '12' ? `${Number(d.slice(0, 4)) + 1}-01` : `${d.slice(0, 4)}-${String(Number(d.slice(5)) + 1).padStart(2, '0')}`) : addDaysYmd(d, 7);
  }
  for (const r of rows) {
    if (r.date < from || r.date > to) continue;
    const b = map.get(keyOf(r.date));
    if (b) b[r.channel] = (b[r.channel] || 0) + r.cents;
  }
  const list = [...map.values()];
  // Long ranges start at the first sale, not years of empty bars.
  const first = list.findIndex(x => x.preorder || x.walkup || x.special);
  return { byMonth, list: byMonth && first > 0 ? list.slice(first) : list };
}

function niceTop(max) {
  const rough = Math.max(1, max / 4);
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map(m => m * power).find(s => s >= rough);
  return { step, top: Math.max(step, Math.ceil(max / step) * step) };
}

function readLimit() {
  try {
    return Number(localStorage.getItem(COTTAGE_LIMIT_KEY)) || DEFAULT_COTTAGE_LIMIT;
  } catch {
    return DEFAULT_COTTAGE_LIMIT;
  }
}

export function createSalesView({ authFetch, apiBase }) {
  const state = { range: '12w', data: null, fetched: null };
  let latest = 0;
  const $ = (id) => document.getElementById(id);

  function change(now, before) {
    if (before == null) return { text: '', cls: '' };
    if (!before) return { text: 'nothing in the period before', cls: '' };
    const pct = Math.round(((now - before) / before) * 100);
    return { text: `${pct >= 0 ? '+' : ''}${pct}% vs the period before`, cls: pct >= 0 ? 'tr-up' : 'tr-down' };
  }

  function kpi(label, value, note, cls = '') {
    return `<div class="cc-stat"><span class="cc-stat__label">${escapeHtml(label)}</span><span class="cc-stat__value">${escapeHtml(value)}</span><span class="cc-stat__note ${cls}">${escapeHtml(note)}</span></div>`;
  }

  function chartHtml(b) {
    const totals = b.list.map(x => x.preorder + x.walkup + x.special);
    const { top, step } = niceTop(Math.max(1, ...totals));
    const ticks = [];
    for (let v = top; v >= 0; v -= step) ticks.push(v);
    const best = b.list.reduce((m, x, i) => (totals[i] > totals[m] ? i : m), 0);
    const label = (x) => (b.byMonth ? monthLabel(x.key) : shortDay(x.key));
    return `
      <div class="sl-chart">
        <div class="sl-axis" aria-hidden="true">${ticks.map(t => `<span>${dollars(t, { compact: true })}</span>`).join('')}</div>
        <div class="sl-plot">
          <div class="sl-bars">
            ${b.list.map((x, i) => `
              <div class="sl-bar" role="img" aria-label="${escapeHtml(`${b.byMonth ? 'Month of' : 'Week ending'} ${label(x)}: ${dollars(totals[i])} (at the market ${dollars(x.walkup)}, prepaid preorders ${dollars(x.preorder)}${x.special ? `, prepaid special markets ${dollars(x.special)}` : ''})`)}" title="${escapeHtml(`${label(x)}: ${dollars(totals[i])}`)}">
                ${CHANNELS.slice().reverse().map(c => (x[c.key] ? `<span class="${c.cls}" style="height:${((x[c.key] / top) * 100).toFixed(2)}%"></span>` : '')).join('')}
              </div>`).join('')}
          </div>
          <div class="sl-xlabels" aria-hidden="true">${b.list.map((x, i) => `<span>${i % Math.ceil(b.list.length / 8) === 0 ? escapeHtml(label(x)) : ''}</span>`).join('')}</div>
        </div>
      </div>
      ${totals[best] ? `<p class="tr-note">Best ${b.byMonth ? 'month' : 'week'}: ${escapeHtml(label(b.list[best]))} at ${dollars(totals[best])}.</p>` : ''}`;
  }

  function limitHtml(data) {
    const today = todayCentral();
    const year = today.slice(0, 4);
    if (data.from > `${year}-01-01`) return '';
    const ytd = summarize(data, `${year}-01-01`, today).gross / 100;
    const limit = readLimit();
    const dayOfYear = (Date.parse(today) - Date.parse(`${year}-01-01`)) / 86400000 + 1;
    const pace = (ytd / dayOfYear) * 365;
    const used = Math.min(100, (ytd / limit) * 100);
    return `
      <section class="tr-card" aria-labelledby="sl-limit">
        <h3 id="sl-limit">Cottage food limit</h3>
        <div><strong class="sl-limit__num">${dollars(ytd * 100)}</strong> <span class="cc-muted">of ${dollars(limit * 100)} in ${year}</span></div>
        <div class="sl-limit__bar" role="img" aria-label="${used.toFixed(0)} percent of the annual limit used"><span style="width:${used.toFixed(1)}%"></span><i style="left:75%"></i><i class="sl-limit__red" style="left:90%"></i></div>
        <div class="sl-limit__foot"><strong>${used.toFixed(0)}% used</strong><span class="cc-muted">On pace for ${dollars(pace * 100, { compact: true })} by Dec 31</span></div>
        <p class="tr-note">Everything in Square, net of refunds. Cash that isn't rung up in Square isn't included. Texas set the limit at $150,000 from Sep 1, 2025 and adjusts it for inflation.
          <button type="button" class="sl-link" data-sl-limit>Change limit</button></p>
      </section>`;
  }

  function render() {
    const body = $('sl-body');
    const d = state.data;
    if (!body || !d) return;
    if (!d.connected) {
      body.innerHTML = d.notDeployed
        ? '<div class="tr-problem" role="status"><strong>Sales isn\'t switched on yet</strong><span>The Sales backend isn\'t deployed yet. Run the infra deploy, then refresh.</span></div>'
        : `<div class="tr-problem" role="status"><strong>Square isn't connected yet</strong><span>${escapeHtml(d.problem || 'Unknown problem.')}</span></div>`;
      return;
    }
    const p = periodsFor(state.range, todayCentral());
    const cur = summarize(d, p.from, p.to);
    const prev = p.prevFrom ? summarize(d, p.prevFrom, p.prevTo) : null;
    const gross = change(cur.gross, prev?.gross);
    const b = buckets(d.rows, p.from, p.to);
    const topProducts = cur.products.slice(0, 15);

    const cash = (d.assumedCash || []).filter(o => o.date >= p.from && o.date <= p.to); // shown once, never in a total
    const preProducts = cur.products.filter(x => x.preQty > 0).sort((x, y) => y.preQty - x.preQty).slice(0, 10);

    $('sl-sub').textContent = p.label;
    body.innerHTML = `
      <div class="tr-kpis">
        ${kpi('Square sales', dollars(cur.gross), gross.text || `${cur.preorderCount + cur.walkupCount} sales`, gross.cls)}
        ${kpi('Prepaid preorders', dollars(cur.byChannel.preorder), change(cur.byChannel.preorder, prev?.byChannel.preorder).text, change(cur.byChannel.preorder, prev?.byChannel.preorder).cls)}
        ${kpi('At the market', dollars(cur.byChannel.walkup), change(cur.byChannel.walkup, prev?.byChannel.walkup).text, change(cur.byChannel.walkup, prev?.byChannel.walkup).cls)}
        ${cur.byChannel.special ? kpi('Prepaid special markets', dollars(cur.byChannel.special), 'paid online') : ''}
        ${kpi('Prepaid orders', String(cur.preorderCount), `${dollars(cur.avgPreorder)} average order`)}
        ${kpi('Repeat customers', cur.customers ? `${Math.round((cur.repeat / cur.customers) * 100)}%` : '–', `${cur.repeat} of ${cur.customers} prepaid twice or more`)}
        ${kpi('Assumed cash at market', dollars(cash.reduce((n, o) => n + o.cents, 0)), `${cash.length} preorder${cash.length === 1 ? '' : 's'}, not in any total`)}
      </div>
      <div class="tr-grid">
        <section class="tr-card tr-card--wide" aria-labelledby="sl-weekly">
          <div class="sl-chart-head"><h3 id="sl-weekly">Sales by ${b.byMonth ? 'month' : 'market week'}</h3>
            <div class="sl-legend">${CHANNELS.filter(c => c.key !== 'special' || cur.byChannel.special).map(c => `<span><i class="${c.cls}"></i>${c.label}</span>`).join('')}</div></div>
          ${chartHtml(b)}
        </section>
        ${limitHtml(d)}
      </div>
      <div class="tr-grid">
        <section class="tr-card tr-card--wide" aria-labelledby="sl-products">
          <h3 id="sl-products">Products</h3>
          <table class="tr-table">
            <thead><tr><th scope="col">Product</th><th scope="col" class="num">Sold</th><th scope="col" class="num">Prepaid</th><th scope="col" class="num">Sales</th><th scope="col" class="num">Share</th></tr></thead>
            <tbody>${topProducts.map(x => `<tr><td>${escapeHtml(x.name)}</td><td class="num">${x.qty}</td><td class="num">${x.qty ? Math.round((x.preQty / x.qty) * 100) : 0}%</td><td class="num">${dollars(x.cents)}</td><td class="num">${cur.gross ? Math.round((x.cents / cur.gross) * 100) : 0}%</td></tr>`).join('') || '<tr><td colspan="5">No sales in this period.</td></tr>'}</tbody>
          </table>
          ${cur.products.length > topProducts.length ? `<p class="tr-note">Top ${topProducts.length} of ${cur.products.length} products.</p>` : ''}
        </section>
        <section class="tr-card" aria-labelledby="sl-pay">
          <h3 id="sl-pay">Prepaid online</h3>
          <div><strong class="sl-limit__num">${dollars(cur.prepaid)}</strong> <span class="cc-muted">${cur.gross ? ((cur.prepaid / cur.gross) * 100).toFixed(1) : 0}% of Square sales</span></div>
          <table class="tr-table">
            <thead><tr><th scope="col">Product</th><th scope="col" class="num">Prepaid</th><th scope="col" class="num">Sales</th></tr></thead>
            <tbody>${preProducts.map(x => `<tr><td>${escapeHtml(x.name)}</td><td class="num">${x.preQty}</td><td class="num">${dollars(x.preCents)}</td></tr>`).join('') || '<tr><td colspan="3">No prepaid orders in this period.</td></tr>'}</tbody>
          </table>
          <p class="tr-note">Already part of Square sales, not added on top. Preorders paid at pickup through Square count under At the market.</p>
          ${d.unmatchedSquareItems?.length ? `
            <h3>Square items not on the website</h3>
            <p class="tr-note">${d.unmatchedSquareItems.map(u => `${escapeHtml(u.name)} (${u.count})`).join(', ')}. Name them like the website product to merge them.</p>` : ''}
        </section>
      </div>
      <p class="tr-note">Updated ${escapeHtml(new Date(d.updatedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }))}. All sales come from Square, on the day they were charged (Central time). Assumed cash is preorders that weren't prepaid and couldn't be matched to a Square sale. Some may have been paid by card or never picked up.</p>`;
  }

  function renderRanges() {
    document.querySelectorAll('[data-sl-range]').forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.slRange === state.range)));
  }

  // One fetch covers the shown period, the period before and the year so far.
  function fetchWindow() {
    const today = todayCentral();
    const p = periodsFor(state.range, today);
    const from = [p.prevFrom || p.from, p.from, `${today.slice(0, 4)}-01-01`].sort()[0];
    return { from, to: today };
  }

  async function load({ refresh = false, rangeChange = false } = {}) {
    const mine = ++latest;
    const status = $('sl-status');
    const error = $('sl-error');
    status.textContent = state.data ? 'Updating…' : 'Loading sales…';
    status.classList.remove('hidden');
    error.classList.add('hidden');
    renderRanges();
    const w = fetchWindow();
    try {
      // Reuse what is already loaded when it covers the window.
      if (rangeChange && state.data?.connected && state.fetched && state.fetched.from <= w.from && state.fetched.to >= w.to
        && Date.now() - state.fetched.at < REUSE_MS) {
        render();
        return;
      }
      let res;
      try {
        res = await authFetch(`${apiBase}/api/admin/sales?from=${w.from}&to=${w.to}${refresh ? '&refresh=1' : ''}`);
      } catch (e) {
        throw e instanceof TypeError ? new Error('Couldn’t reach the server. Check your connection, then refresh.') : e;
      }
      const data = await res.json().catch(() => ({}));
      if (mine !== latest) return;
      if (res.status === 404) {
        state.data = { connected: false, notDeployed: true };
      } else if (!res.ok) {
        throw new Error(data.message || 'Could not load sales.');
      } else {
        state.data = data;
        state.fetched = data.connected ? { ...w, at: Date.now() } : null;
      }
      render();
    } catch (e) {
      if (mine !== latest) return;
      error.textContent = e.message || 'Could not load sales.';
      error.classList.remove('hidden');
    } finally {
      if (mine === latest) status.classList.add('hidden');
    }
  }

  function init() {
    const panel = $('panel-sales');
    if (!panel) return;
    panel.addEventListener('click', (e) => {
      const range = e.target.closest('[data-sl-range]');
      if (range && range.dataset.slRange !== state.range) {
        state.range = range.dataset.slRange;
        load({ rangeChange: true });
        return;
      }
      if (e.target.closest('[data-sl-refresh]')) {
        load({ refresh: true });
        return;
      }
      if (e.target.closest('[data-sl-limit]')) {
        const answer = window.prompt('Annual cottage food sales limit in dollars', String(readLimit()));
        const value = Number(String(answer ?? '').replace(/[$,\s]/g, ''));
        if (answer !== null && value > 0) {
          try { localStorage.setItem(COTTAGE_LIMIT_KEY, String(Math.round(value))); } catch { /* keep the default */ }
          render();
        }
      }
    });
  }

  return { init, load };
}
