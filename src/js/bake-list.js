/**
 * Bake list tab: what to bake for a market day, from the preorders plus a
 * walk-up buffer per product, with the dough that takes.
 * Reads GET /api/admin/preorders/summary, GET /api/admin/inventory and
 * /content/menu.json. Buffers and the dough formula stay in this browser.
 */

import { getMarketInfo } from './market-dates.js';

const STORE_KEY = 'kb.bakeList.v1';
const DEFAULT_FORMULA = { loafGrams: 900, water: 75, levain: 20, salt: 2 };
const FORMULA_FIELDS = [
  { key: 'loafGrams', label: 'Loaf weight', unit: 'g', min: 100, max: 3000 },
  { key: 'water', label: 'Water', unit: '%', min: 0, max: 150 },
  { key: 'levain', label: 'Levain', unit: '%', min: 0, max: 100 },
  { key: 'salt', label: 'Salt', unit: '%', min: 0, max: 10 },
];

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function addDaysYmd(ymd, days) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Sunday that starts the admin summary week containing ymd.
function weekStartOf(ymd) {
  return addDaysYmd(ymd, -new Date(`${ymd}T12:00:00Z`).getUTCDay());
}

function formatDay(ymd) {
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

// "Classic Plain Sourdough" reads as "Classic Plain" on a bake list: everything here is sourdough.
export const shortName = (name) => String(name || '').replace(/^Sourdough\s+|\s+Sourdough$/i, '').trim() || String(name || '');
const nameKey = (name) => String(name || '').trim().toLowerCase();
const isLoafCategory = (category) => /loaves?$/.test(String(category || '')) && category !== 'non-loaf';

/**
 * The catalog the bake list groups by: inventory fields over menu.json defaults
 * (the public site's rule), keyed by lower-case name because order lines carry names.
 */
export function buildCatalog(menuItems = [], inventory = []) {
  const bySku = new Map(menuItems.map(item => [item.sku, { ...item }]));
  for (const inv of inventory) {
    const base = bySku.get(inv.sku) || {};
    const merged = { ...base };
    for (const [k, v] of Object.entries(inv)) if (v !== undefined && v !== '') merged[k] = v;
    bySku.set(inv.sku, merged);
  }
  // On sale: in inventory (or every menu item when inventory is empty), available, not archived.
  const inInventory = new Set(inventory.map(i => i.sku));
  return [...bySku.values()].filter(p => p.name).map(p => ({
    ...p,
    onSale: (!inInventory.size || inInventory.has(p.sku)) && p.available !== false && !p.archived,
  }));
}

/**
 * Rows to bake: every product on sale or ordered, preordered + buffer.
 * Loaves and everything else are kept apart because only loaves need dough.
 */
export function buildBakeList(orders, catalog, buffers = {}) {
  const ordered = new Map();
  for (const order of orders) {
    for (const item of order.items || []) {
      const qty = Math.max(0, Math.round(Number(item.qty) || 0));
      if (!qty) continue;
      const key = nameKey(item.name);
      const row = ordered.get(key) || { name: item.name, pre: 0 };
      row.pre += qty;
      ordered.set(key, row);
    }
  }

  const byName = new Map(catalog.map(p => [nameKey(p.name), p]));
  const rows = new Map();
  for (const p of catalog) {
    if (p.onSale) rows.set(nameKey(p.name), { key: nameKey(p.name), name: p.name, loaf: isLoafCategory(p.category), pre: 0 });
  }
  // Ordered lines are always baked, even for a product taken off sale or renamed since.
  for (const [key, o] of ordered) {
    if (!rows.has(key)) {
      const known = byName.get(key);
      rows.set(key, { key, name: o.name, loaf: known ? isLoafCategory(known.category) : false, unknown: !known, pre: 0 });
    }
    rows.get(key).pre = o.pre;
  }

  const list = [...rows.values()].map((r) => {
    const buf = Math.max(0, Math.round(Number(buffers[r.key]) || 0));
    return { ...r, buf, bake: r.pre + buf };
  }).sort((a, b) => b.bake - a.bake || b.pre - a.pre || a.name.localeCompare(b.name));

  const loaves = list.filter(r => r.loaf);
  const others = list.filter(r => !r.loaf);
  const total = (rows2, key) => rows2.reduce((n, r) => n + r[key], 0);
  return {
    loaves,
    others,
    loafPre: total(loaves, 'pre'),
    loafBuf: total(loaves, 'buf'),
    loafBake: total(loaves, 'bake'),
  };
}

/** Dough for n loaves from baker's percentages (water, levain and salt as % of flour). */
/** The next market and the one after it, stepping over skipped Saturdays. */
export function marketDates(next, skipDates = []) {
  const skip = new Set(skipDates);
  let following = addDaysYmd(next, 7);
  for (let i = 0; i < 12 && skip.has(following); i++) following = addDaysYmd(following, 7);
  return [next, following];
}

export function doughFor(loaves, formula) {
  const f = { ...DEFAULT_FORMULA, ...formula };
  const dough = loaves * f.loafGrams;
  const flour = dough / (1 + (f.water + f.levain + f.salt) / 100);
  return { dough, flour, water: flour * f.water / 100, levain: flour * f.levain / 100, salt: flour * f.salt / 100 };
}

function grams(g) {
  return g >= 1000 ? `${(g / 1000).toFixed(1)} kg` : `${Math.round(g)} g`;
}

function readStore() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
    return { buffers: saved.buffers || {}, formula: { ...DEFAULT_FORMULA, ...saved.formula } };
  } catch {
    return { buffers: {}, formula: { ...DEFAULT_FORMULA } };
  }
}

function writeStore(store) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
  } catch { /* private mode or full: keep working for this visit */ }
}

export function createBakeListView({ authFetch, apiBase }) {
  const store = readStore();
  // ymd is the date the shown orders belong to; requested is the chip tapped, which wins once it loads.
  const state = { dates: [], ymd: null, requested: null, preorderOpen: false, orders: [], catalog: [] };
  let latest = 0; // the newest load wins
  const $ = (id) => document.getElementById(id);

  async function getJson(url) {
    let res;
    try {
      res = await authFetch(url);
    } catch (e) {
      throw e instanceof TypeError ? new Error('Couldn’t reach the server. Check your connection, then refresh.') : e;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Request failed.');
    return data;
  }

  async function fetchMenu() {
    try {
      const res = await fetch('/content/menu.json', { cache: 'no-cache' });
      return res.ok ? (await res.json()).items || [] : [];
    } catch {
      return [];
    }
  }

  function stepper(r) {
    return `
      <div class="bk-step">
        <button type="button" data-bk-buf="${escapeHtml(r.key)}" data-bk-delta="-1" aria-label="One fewer walk-up ${escapeHtml(r.name)}"${r.buf ? '' : ' disabled'}>&minus;</button>
        <span aria-live="polite">+${r.buf}</span>
        <button type="button" data-bk-buf="${escapeHtml(r.key)}" data-bk-delta="1" aria-label="One more walk-up ${escapeHtml(r.name)}">+</button>
      </div>`;
  }

  function rowsHtml(rows) {
    return rows.map(r => `
      <div class="bk-row">
        <div class="bk-row__name">
          <strong>${escapeHtml(shortName(r.name))}</strong>
          <span>${r.pre} preordered${r.unknown ? ' · not in the catalog' : ''}</span>
        </div>
        ${stepper(r)}
        <span class="bk-row__bake">${r.bake}</span>
      </div>`).join('');
  }

  function render() {
    const body = $('bk-body');
    if (!body || !state.ymd) return;
    const list = buildBakeList(state.orders, state.catalog, store.buffers);
    const dough = doughFor(list.loafBake, store.formula);
    const pct = (n) => (list.loafBake ? (n / list.loafBake) * 100 : 0).toFixed(1);
    const orderCount = state.orders.length;
    const closes = state.ymd === state.dates[0]
      ? (state.preorderOpen ? `preorders close ${formatDay(state.ymd).split(',')[0]} 9 AM` : 'preorders closed')
      : 'more orders may come in';

    $('bk-sub').textContent = `For pickup ${formatDay(state.ymd)}`;
    body.innerHTML = `
      <section class="cc-hero bk-hero" aria-label="Loaves to bake">
        <div class="cc-big"><span class="cc-big__num">${list.loafBake}</span><span class="cc-big__label">${list.loafBake === 1 ? 'loaf' : 'loaves'} to bake</span></div>
        <div class="bk-split" role="img" aria-label="${list.loafPre} preordered and ${list.loafBuf} walk-up loaves">
          <span style="width:${pct(list.loafPre)}%"></span><span class="bk-split__buf" style="width:${pct(list.loafBuf)}%"></span>
        </div>
        <div class="bk-legend"><span><i></i>${list.loafPre} preordered</span><span><i class="bk-legend__buf"></i>${list.loafBuf} walk-up buffer</span></div>
        <span class="bk-hero__note">${orderCount} ${orderCount === 1 ? 'order' : 'orders'} so far · ${closes}</span>
      </section>

      <section class="tr-card bk-card" aria-labelledby="bk-loaves">
        <div class="bk-head"><h3 id="bk-loaves">Loaves</h3><span>Walk-up buffer</span><span>Bake</span></div>
        ${list.loaves.length ? rowsHtml(list.loaves) : '<p class="cc-empty">No loaves on sale or ordered.</p>'}
      </section>

      ${list.others.length ? `
      <section class="tr-card bk-card" aria-labelledby="bk-others">
        <div class="bk-head"><h3 id="bk-others">Everything else</h3><span>Walk-up buffer</span><span>Make</span></div>
        ${rowsHtml(list.others)}
      </section>` : ''}

      <section class="tr-card bk-card" aria-labelledby="bk-dough">
        <div class="bk-dough__top"><h3 id="bk-dough">Dough for ${list.loafBake} ${list.loafBake === 1 ? 'loaf' : 'loaves'}</h3><strong>${grams(dough.dough)} total</strong></div>
        <div class="bk-amounts">
          <div><span>Flour</span><strong>${grams(dough.flour)}</strong></div>
          <div><span>Water</span><strong>${grams(dough.water)}</strong></div>
          <div><span>Levain</span><strong>${grams(dough.levain)}</strong></div>
          <div><span>Salt</span><strong>${grams(dough.salt)}</strong></div>
        </div>
        <details class="bk-formula">
          <summary>Formula: ${store.formula.loafGrams} g loaves, ${store.formula.water}% water, ${store.formula.levain}% levain, ${store.formula.salt}% salt</summary>
          <div class="bk-formula__fields">
            ${FORMULA_FIELDS.map(f => `
              <label>${f.label} (${f.unit})
                <input type="number" inputmode="decimal" data-bk-formula="${f.key}" data-no-dirty min="${f.min}" max="${f.max}" step="1" value="${store.formula[f.key]}">
              </label>`).join('')}
          </div>
        </details>
      </section>
      <p class="tr-note">Walk-up buffers and the formula are saved on this device. Special-market orders have their own bake list in the Special Markets tab.</p>`;
  }

  function renderDates() {
    const wrap = $('bk-dates');
    if (!wrap) return;
    const pressed = state.requested || state.ymd;
    wrap.innerHTML = state.dates.map(ymd => `
      <button type="button" class="cc-chip" data-bk-date="${ymd}" aria-pressed="${ymd === pressed}">${escapeHtml(formatDay(ymd))}</button>`).join('');
  }

  async function load() {
    const mine = ++latest;
    const status = $('bk-status');
    const error = $('bk-error');
    status.textContent = state.ymd ? 'Updating…' : 'Loading the bake list…';
    status.classList.remove('hidden');
    error.classList.add('hidden');
    try {
      const info = await getMarketInfo();
      const next = info?.nextMarket?.dateISO;
      if (!next) throw new Error('Could not work out the next market date.');
      const dates = marketDates(next, info.skipDates);
      const want = state.requested || state.ymd;
      const ymd = dates.includes(want) ? want : next;
      const [summary, inventory, menu] = await Promise.all([
        getJson(`${apiBase}/api/admin/preorders/summary?weekStart=${encodeURIComponent(weekStartOf(ymd))}`),
        getJson(`${apiBase}/api/admin/inventory`),
        fetchMenu(),
      ]);
      if (mine !== latest) return;
      Object.assign(state, {
        dates,
        ymd,
        requested: null,
        preorderOpen: !!info.preorderOpen,
        orders: (summary.summary?.orders || []).filter(o => o.pickupDate === ymd),
        catalog: buildCatalog(menu, inventory.products || []),
      });
      renderDates();
      render();
    } catch (e) {
      if (mine !== latest) return;
      // Keep showing the date whose orders are on screen.
      state.requested = null;
      renderDates();
      error.textContent = e.message || 'Could not load the bake list.';
      error.classList.remove('hidden');
    } finally {
      if (mine === latest) status.classList.add('hidden');
    }
  }

  function printSheet() {
    if (!state.ymd) return;
    const list = buildBakeList(state.orders, state.catalog, store.buffers);
    const dough = doughFor(list.loafBake, store.formula);
    const table = (title, rows) => (rows.length ? `
      <h2>${title}</h2>
      <table><thead><tr><th>Item</th><th>Preordered</th><th>Walk-up</th><th>Bake</th></tr></thead>
      <tbody>${rows.map(r => `<tr><td>${escapeHtml(shortName(r.name))}</td><td>${r.pre}</td><td>${r.buf}</td><td><strong>${r.bake}</strong></td></tr>`).join('')}</tbody></table>` : '');
    const win = window.open('', '_blank');
    if (!win) return;
    win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Bake list ${escapeHtml(state.ymd)}</title>
      <style>body{font:14px/1.4 -apple-system,'Segoe UI',sans-serif;margin:24px;color:#1F2420}h1{margin:0 0 4px}h2{margin:20px 0 6px;font-size:16px}
      table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #ccc;padding:6px 8px;text-align:right}th:first-child,td:first-child{text-align:left}</style></head>
      <body><h1>Bake list · pickup ${escapeHtml(formatDay(state.ymd))}</h1>
      <p>${list.loafBake} loaves (${list.loafPre} preordered + ${list.loafBuf} walk-up) · ${state.orders.length} orders</p>
      ${table('Loaves', list.loaves)}${table('Everything else', list.others)}
      <h2>Dough</h2><p>${grams(dough.dough)} total: flour ${grams(dough.flour)}, water ${grams(dough.water)}, levain ${grams(dough.levain)}, salt ${grams(dough.salt)}
      (${store.formula.loafGrams} g loaves)</p></body></html>`);
    win.document.close();
    win.focus();
    win.print();
  }

  function init() {
    const panel = $('panel-bake');
    if (!panel) return;
    panel.addEventListener('click', (e) => {
      const date = e.target.closest('[data-bk-date]');
      if (date && date.dataset.bkDate !== (state.requested || state.ymd)) {
        state.requested = date.dataset.bkDate;
        renderDates();
        load();
        return;
      }
      const step = e.target.closest('[data-bk-buf]');
      if (step) {
        const key = step.dataset.bkBuf;
        const delta = Number(step.dataset.bkDelta);
        store.buffers[key] = Math.max(0, (Number(store.buffers[key]) || 0) + delta);
        if (!store.buffers[key]) delete store.buffers[key];
        writeStore(store);
        render();
        // Keep focus on the same button after the re-render.
        const again = [...panel.querySelectorAll('[data-bk-buf]')]
          .find(b => b.dataset.bkBuf === key && b.dataset.bkDelta === String(delta));
        const plus = [...panel.querySelectorAll('[data-bk-buf][data-bk-delta="1"]')].find(b => b.dataset.bkBuf === key);
        (again && !again.disabled ? again : plus)?.focus();
        return;
      }
      if (e.target.closest('[data-bk-print]')) printSheet();
    });
    panel.addEventListener('change', (e) => {
      const input = e.target.closest('[data-bk-formula]');
      if (!input) return;
      const field = FORMULA_FIELDS.find(f => f.key === input.dataset.bkFormula);
      const value = Number(input.value);
      store.formula[field.key] = Number.isFinite(value)
        ? Math.min(field.max, Math.max(field.min, value))
        : DEFAULT_FORMULA[field.key];
      writeStore(store);
      render();
      panel.querySelector('.bk-formula')?.setAttribute('open', '');
      panel.querySelector(`[data-bk-formula="${field.key}"]`)?.focus();
    });
  }

  return { init, load };
}
