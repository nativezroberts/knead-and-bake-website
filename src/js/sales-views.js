/**
 * Sections of the Sales tab built from the period, quarter and product analysis.
 * Each returns HTML; buttons carry data-sl-act, handled in sales.js.
 */

import { within, comparison, productTotals, productSeries, movers, quarterOf, marketDayRange } from './sales-periods.js';
import { offCount } from './sales-months.js';
import { escapeHtml, dollars, wholeDollars, signed, changeCell, longDay, shortDay } from './sales-format.js';

export const YEAR_COLORS = ['#1B7A4B', '#B88516', '#A89F8D']; // newest first
// Checked together for color-blind separation and contrast. A product keeps its color while selected.
export const PRODUCT_COLORS = ['#1B7A4B', '#B88516', '#3B6FB6', '#8E2B6A'];
export const VIEWS = [['overview', 'Overview'], ['quarters', 'Quarters & years'], ['products', 'Products'], ['market', 'At the market']];
const MEASURES = [['perMarket', 'Units per market day'], ['qty', 'Units'], ['cents', 'Sales']];

const chip = (act, label, on, extra = '') => `<button type="button" class="cc-chip sl-chip" data-sl-act="${escapeHtml(act)}" aria-pressed="${on}"${extra}>${label}</button>`;

export function viewNav(current) {
  return `<div class="sl-views" role="group" aria-label="Sales view">${VIEWS.map(([key, label]) => `<button type="button" data-sl-act="view:${key}" aria-pressed="${key === current}">${escapeHtml(label)}</button>`).join('')}</div>`;
}

export function glanceHtml(rows, current, off) {
  return `
    <section class="tr-card tr-gap" aria-labelledby="sl-glance">
      <h3 id="sl-glance">At a glance</h3>
      <div class="sl-scroll" tabindex="0" role="region" aria-labelledby="sl-glance"><table class="tr-table sl-periods">
        <thead><tr><th scope="col">Period</th><th scope="col" class="num">Net sales</th><th scope="col" class="num">Vs period before</th><th scope="col" class="num">Vs last year</th><th scope="col" class="num">Market days</th><th scope="col" class="num">Saturdays off</th><th scope="col" class="num">Sales</th><th scope="col" class="num">Avg sale</th><th scope="col" class="num">Per market day</th></tr></thead>
        <tbody>${rows.map(({ range, p, now, before, lastYear }) => `
          <tr${range === current ? ' class="sl-current"' : ''}><th scope="row"><button type="button" class="sl-link" data-sl-act="range:${range}">${escapeHtml(p.name)}</button> <span class="cc-muted">${escapeHtml(p.title || (p.from === p.to ? shortDay(p.from) : `${shortDay(p.from)} to ${shortDay(p.to)}`))}</span></th>
            <td class="num"><strong>${dollars(now.net)}</strong></td><td class="num">${changeCell(now.net, before)}</td><td class="num">${changeCell(now.net, lastYear)}</td>
            <td class="num">${now.marketDays}</td><td class="num">${offCount(off, p.from, p.to)}</td><td class="num">${now.sales.toLocaleString('en-US')}</td><td class="num">${now.sales ? dollars(now.average) : '–'}</td><td class="num">${now.marketDays ? wholeDollars(now.perMarketDay) : '–'}</td></tr>`).join('')}</tbody>
      </table></div>
      <p class="tr-note">Tap a period to see it in detail. Weeks run Sunday to Saturday. A period still in progress is compared with the same days of the one before.</p>
    </section>`;
}

// Bars grouped by quarter, one per year, so the same season sits side by side.
export function quartersHtml(quarters, off) {
  if (!quarters.length) return '';
  const years = [...new Set(quarters.map(q => q.year))].slice(-3).reverse(); // newest first, like YEAR_COLORS
  const shown = quarters.filter(q => years.includes(q.year));
  const top = Math.max(1, ...shown.map(q => q.net));
  const bar = (q, n) => {
    const x = shown.find(s => s.q === q && s.year === years[n]);
    if (!x) return '<div class="sl-qbar"></div>';
    const text = `${x.label}${x.done ? '' : ' so far'}: ${dollars(x.net)}, ${x.marketDays} market days`;
    return `<div class="sl-qbar" role="img" aria-label="${text}" title="${text}"><span class="sl-qbar__value">$${(x.net / 100000).toFixed(1)}K</span><span class="sl-qbar__fill" style="height:calc((100% - 18px) * ${(Math.max(0, x.net) / top).toFixed(4)});background:${YEAR_COLORS[n]}"></span></div>`;
  };
  const finished = quarters.filter(q => q.done && !q.partialStart);
  const best = finished.reduce((m, q) => (!m || q.net > m.net ? q : m), null);
  const bestDay = quarters.filter(q => q.marketDays).reduce((m, q) => (!m || q.perMarketDay > m.perMarketDay ? q : m), null);
  return `
    <section class="tr-card tr-gap" aria-labelledby="sl-quarters">
      <div class="sl-chart-head"><h3 id="sl-quarters">Quarter over quarter</h3>
        <div class="tr-legend">${years.slice().reverse().map(y => `<span><i class="sl-swatch" style="background:${YEAR_COLORS[years.indexOf(y)]}"></i>${y}</span>`).join('')}</div></div>
      <div class="sl-qchart">${[1, 2, 3, 4].map(q => `<div class="sl-qgroup"><div class="sl-qbars">${years.map((y, n) => n).reverse().map(n => bar(q, n)).join('')}</div><span class="sl-qlabel">Q${q}</span></div>`).join('')}</div>
      <div class="sl-scroll" tabindex="0" role="region" aria-labelledby="sl-quarters"><table class="tr-table sl-periods">
        <thead><tr><th scope="col">Quarter</th><th scope="col" class="num">Market days</th><th scope="col" class="num">Saturdays off</th><th scope="col" class="num">Sales</th><th scope="col" class="num">Net sales</th><th scope="col" class="num">Vs quarter before</th><th scope="col" class="num">Vs last year</th><th scope="col" class="num">Avg sale</th><th scope="col" class="num">Per market day</th><th scope="col" class="num">Per day vs quarter before</th><th scope="col" class="num">Per day vs last year</th></tr></thead>
        <tbody>${quarters.slice().reverse().map(q => `
          <tr><th scope="row">${q.label}${q.done ? '' : ' <span class="cc-muted">so far</span>'}</th><td class="num">${q.marketDays}</td><td class="num">${offCount(off, q.from, q.to)}</td><td class="num">${q.sales.toLocaleString('en-US')}</td><td class="num"><strong>${dollars(q.net)}</strong></td>
            <td class="num">${changeCell(q.net, q.before?.net)}</td><td class="num">${changeCell(q.net, q.lastYear?.net)}</td><td class="num">${q.sales ? dollars(q.average) : '–'}</td><td class="num">${q.marketDays ? wholeDollars(q.perMarketDay) : '–'}</td>
            <td class="num">${q.marketDays ? changeCell(q.perMarketDay, q.before?.perMarketDay) : '–'}</td><td class="num">${q.marketDays ? changeCell(q.perMarketDay, q.lastYear?.perMarketDay) : '–'}</td></tr>`).join('')}</tbody>
      </table></div>
      <p class="tr-note">${best ? `Best quarter: ${best.label} at ${dollars(best.net)}. ` : ''}${bestDay ? `Best per market day: ${bestDay.label} at ${wholeDollars(bestDay.perMarketDay)}. ` : ''}Per market day takes skipped Saturdays out of the comparison. A quarter in progress is compared with the same number of days.</p>
    </section>`;
}

/** Products on offer in the overlay picker: the range's best sellers plus anything already picked. */
export function overlayChoices(totals, picks) {
  const names = totals.products.slice(0, 12).map(p => p.name);
  return [...names, ...picks.filter(name => name && !names.includes(name))];
}

/** Lines for the overlay chart. windows: [{ key, label, from, to }]. Weeks and months without a market are left out. */
export function overlayData(d, windows, years, { picks, measure, compareYears }) {
  const scale = (v) => (v == null ? null : measure === 'cents' ? v / 100 : Math.round(v * 10) / 10);
  if (compareYears) {
    const name = picks.find(Boolean);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const series = !name ? [] : years.slice().reverse().map((x, n) => {
      const totals = x.months.map((net, i) => {
        if (net == null) return null;
        const prefix = `${x.year}-${String(i + 1).padStart(2, '0')}`;
        const t = productTotals(d.rows, d.orders, `${prefix}-01`, `${prefix}-31`);
        return t.marketDays ? t : null;
      });
      return { name: x.year, color: YEAR_COLORS[n], values: productSeries(totals, name, measure).map(scale) };
    });
    return { labels: months, series, title: name ? `${name}, year over year` : 'Pick a product' };
  }
  const all = windows.map(w => ({ ...w, totals: productTotals(d.rows, d.orders, w.from, w.to) })).filter(w => w.totals.marketDays);
  return {
    labels: all.map(w => w.label),
    series: picks.map((name, slot) => name && { name, color: PRODUCT_COLORS[slot], values: productSeries(all.map(w => w.totals), name, measure).map(scale) }).filter(Boolean),
    title: 'Compare products',
  };
}

export function overlayHtml(choices, overlay, options) {
  const { picks, measure, compareYears } = options;
  const full = picks.filter(Boolean).length >= PRODUCT_COLORS.length;
  const cell = (v) => (v == null ? '–' : measure === 'cents' ? dollars(v * 100) : v.toLocaleString('en-US'));
  return `
    <section class="tr-card tr-gap" aria-labelledby="sl-overlay">
      <h3 id="sl-overlay">${escapeHtml(overlay.title)}</h3>
      <div class="sl-chips" role="group" aria-label="Show">${MEASURES.map(([key, label]) => chip(`measure:${key}`, label, key === measure)).join('')}${chip('years', 'Year over year', compareYears)}</div>
      <div class="sl-chips" role="group" aria-label="Products, up to ${PRODUCT_COLORS.length}">${choices.map((name) => {
        const slot = picks.indexOf(name);
        const on = slot >= 0;
        const key = on && !compareYears ? `<i class="sl-swatch" style="background:${PRODUCT_COLORS[slot]}"></i>` : '';
        return chip(`pick:${name}`, `${key}${escapeHtml(name)}`, on, !on && full && !compareYears ? ' disabled' : '').replace('sl-chip"', 'sl-chip sl-pick"');
      }).join('')}</div>
      <div class="tr-legend">${overlay.series.map(s => `<span><span class="tr-key" style="background:${s.color}"></span>${escapeHtml(s.name)}</span>`).join('')}</div>
      ${overlay.series.length && overlay.labels.length > 1 ? '<div data-sl-overlay></div>' : `<p class="cc-empty">${overlay.series.length ? 'Not enough market days in this period for a chart. Pick a longer one.' : 'Pick a product to see its trend.'}</p>`}
      ${overlay.series.length ? `<details class="tr-daily"><summary>Numbers as a table</summary><div class="sl-scroll"><table class="tr-table">
        <thead><tr><th scope="col">Period</th>${overlay.series.map(s => `<th scope="col" class="num">${escapeHtml(s.name)}</th>`).join('')}</tr></thead>
        <tbody>${overlay.labels.map((label, i) => `<tr><th scope="row">${escapeHtml(label)}</th>${overlay.series.map(s => `<td class="num">${cell(s.values[i])}</td>`).join('')}</tr>`).join('')}</tbody></table></div></details>` : ''}
      <p class="tr-note">${compareYears ? 'One product at a time, finished months only.' : `Up to ${PRODUCT_COLORS.length} products.`} Units per market day is the fairest comparison: it ignores skipped Saturdays. Periods without a market are left out.</p>
    </section>`;
}

export function moversHtml(d, p, firstSale) {
  const before = comparison(d.orders, p.prevFrom, p.prevTo, firstSale);
  const result = before && movers(productTotals(d.rows, d.orders, p.from, p.to), productTotals(d.rows, d.orders, p.prevFrom, p.prevTo));
  const rows = (list) => list.map(x => `<tr><td>${escapeHtml(x.name)}</td><td class="num">${wholeDollars(x.before)}</td><td class="num">${wholeDollars(x.now)}</td><td class="num"><span class="sl-change ${x.change < 0 ? 'tr-down' : 'tr-up'}">${signed(x.change)}</span></td></tr>`).join('');
  const table = (title, list) => `<table class="tr-table"><thead><tr><th scope="col">${title}</th><th scope="col" class="num">Before</th><th scope="col" class="num">Now</th><th scope="col" class="num">Change</th></tr></thead><tbody>${rows(list) || '<tr><td colspan="4">None.</td></tr>'}</tbody></table>`;
  return `
    <section class="tr-card" aria-labelledby="sl-movers">
      <h3 id="sl-movers">Biggest movers</h3>
      ${result ? `${table('Up', result.up)}${table('Down', result.down)}<p class="tr-note">Sales per market day, ${escapeHtml(p.vs)}.</p>` : '<p class="cc-empty">Needs a market day in this period and in the one before.</p>'}
    </section>`;
}

/** Units per market day by quarter, shaded within each product to show its season. */
export function seasonHtml(d, today, firstSale) {
  const quarters = Array.from({ length: 8 }, (_, i) => quarterOf(today, i - 7)).filter(q => q.to >= firstSale)
    .map(q => ({ ...q, totals: productTotals(d.rows, d.orders, q.from, q.to) })).filter(q => q.totals.marketDays);
  if (quarters.length < 2) return '';
  const top = productTotals(d.rows, d.orders, quarters[0].from, today).products.slice(0, 12);
  const row = (product) => {
    const values = productSeries(quarters.map(q => q.totals), product.name, 'perMarket');
    const max = Math.max(...values, 0.001);
    return `<tr><th scope="row">${escapeHtml(product.name)}</th>${values.map((v) => {
      const strength = Math.max(0, v) / max;
      return v < 0.05 ? '<td>–</td>' : `<td style="background:rgba(16,84,51,${(0.04 + 0.86 * strength).toFixed(2)});color:${strength > 0.72 ? '#FFFDF9' : 'inherit'}">${v < 10 ? v.toFixed(1) : v.toFixed(0)}</td>`;
    }).join('')}</tr>`;
  };
  return `
    <section class="tr-card tr-gap" aria-labelledby="sl-season">
      <h3 id="sl-season">Product seasons</h3>
      <div class="sl-scroll" tabindex="0" role="region" aria-labelledby="sl-season"><table class="tr-week sl-season">
        <thead><tr><td></td>${quarters.map(q => `<th scope="col">Q${q.q} ${q.year.slice(2)}</th>`).join('')}</tr></thead>
        <tbody>${top.map(row).join('')}</tbody>
      </table></div>
      <p class="tr-note">Units sold per market day, all products since ${quarters[0].label}. The darkest box in each row is that product's best quarter.</p>
    </section>`;
}

export function marketRangeHtml(d, p) {
  const range = marketDayRange(within(d.orders, p.from, p.to));
  if (!range) return '<section class="tr-card"><h3>Market days</h3><p class="cc-empty">No market days in this period.</p></section>';
  return `
    <section class="tr-card" aria-labelledby="sl-days">
      <h3 id="sl-days">Market days</h3>
      <table class="tr-table"><tbody>
        <tr><td>Best <span class="cc-muted">${longDay(range.best.date)}</span></td><td class="num"><strong>${dollars(range.best.cents)}</strong></td></tr>
        <tr><td>Typical <span class="cc-muted">middle of ${range.count}</span></td><td class="num"><strong>${dollars(range.median)}</strong></td></tr>
        <tr><td>Lowest <span class="cc-muted">${longDay(range.lowest.date)}</span></td><td class="num"><strong>${dollars(range.lowest.cents)}</strong></td></tr>
      </tbody></table>
      <table class="tr-table">
        <thead><tr><th scope="col">Latest markets</th><th scope="col" class="num">Net sales</th><th scope="col" class="num">Vs typical</th></tr></thead>
        <tbody>${range.recent.map(x => `<tr><td>${longDay(x.date)}</td><td class="num">${dollars(x.cents)}</td><td class="num">${changeCell(x.cents, range.median)}</td></tr>`).join('')}</tbody>
      </table>
      <p class="tr-note">In-person Square sales, net of refunds made that day. Online orders aren't included.</p>
    </section>`;
}
