/**
 * Sales & products tab: Square sales, with prepaid website preorders labelled, from
 * GET /api/admin/sales (see infra/lambda/admin/sales.mjs for the counting rules).
 */

import { lineChart } from './traffic-charts.js';
import { measure, explainChange, byHour, byYear, baskets, trendLine } from './sales-insights.js';
import { ALL_TIME_FROM, periodsFor, within, comparison, firstSaleDate, glance, byQuarter, productTotals } from './sales-periods.js';
import {
  YEAR_COLORS, PRODUCT_COLORS, VIEWS, viewNav, glanceHtml, quartersHtml, overlayChoices, overlayData, overlayHtml, moversHtml, seasonHtml, marketRangeHtml,
} from './sales-views.js';
import { saturdaysOff, offCount, offText, offWeek, offNotice, monthPicker, monthHtml } from './sales-months.js';
import { escapeHtml, addDaysYmd, weekEnding, todayCentral, shortDay, monthLabel, dollars, signed, hourName, percent, changeText } from './sales-format.js';

const COTTAGE_LIMIT_KEY = 'kb.sales.cottageLimit';
const DEFAULT_COTTAGE_LIMIT = 150000; // Texas, SB 541 (Sep 1, 2025); DSHS adjusts it for inflation
const REUSE_MS = 5 * 60 * 1000; // a range switch reuses loaded data this long; a tab revisit always refetches
const CHANNELS = [
  { key: 'preorder', label: 'Prepaid preorders', cls: 'sl-pre' },
  { key: 'walkup', label: 'At the market', cls: 'sl-walk' },
  { key: 'special', label: 'Prepaid special markets', cls: 'sl-special' },
  { key: 'link', label: 'Payment links', cls: 'sl-paylink' },
];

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
  const prepaid = byChannel.preorder + byChannel.special + byChannel.link;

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
    map.set(d, { key: d, preorder: 0, walkup: 0, special: 0, link: 0 });
    d = byMonth ? (d.slice(5) === '12' ? `${Number(d.slice(0, 4)) + 1}-01` : `${d.slice(0, 4)}-${String(Number(d.slice(5)) + 1).padStart(2, '0')}`) : addDaysYmd(d, 7);
  }
  for (const r of rows) {
    if (r.date < from || r.date > to) continue;
    const b = map.get(keyOf(r.date));
    if (b) b[r.channel] = (b[r.channel] || 0) + r.cents;
  }
  const list = [...map.values()];
  // Long ranges start at the first sale, not years of empty bars.
  const first = list.findIndex(x => CHANNELS.some(c => x[c.key]));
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
  const state = { range: '12w', monthYear: todayCentral().slice(0, 4), skips: new Map(), skipsFailed: false, view: 'overview', data: null, fetched: null, picks: null, measure: 'perMarket', compareYears: false };
  let chartCleanups = [];
  let latest = 0;
  const $ = (id) => document.getElementById(id);

  function change(now, before, vs) {
    if (before == null) return { text: '', cls: '' };
    if (!before) return { text: 'nothing in the period before', cls: '' };
    const pct = Math.round(((now - before) / before) * 100);
    return { text: `${pct >= 0 ? '+' : ''}${pct}% ${vs}`, cls: pct >= 0 ? 'tr-up' : 'tr-down' };
  }

  function kpi(label, value, note, cls = '') {
    return `<div class="cc-stat"><span class="cc-stat__label">${escapeHtml(label)}</span><span class="cc-stat__value">${escapeHtml(value)}</span><span class="cc-stat__note ${cls}">${escapeHtml(note)}</span></div>`;
  }

  function chartHtml(b, stats, off) {
    const totals = b.list.map(x => CHANNELS.reduce((n, c) => n + x[c.key], 0));
    const { top, step } = niceTop(Math.max(1, ...totals));
    const ticks = [];
    for (let v = top; v >= 0; v -= step) ticks.push(v);
    const best = b.list.reduce((m, x, i) => (totals[i] > totals[m] ? i : m), 0);
    const label = (x) => (b.byMonth ? monthLabel(x.key) : shortDay(x.key));
    const closed = (x) => {
      const found = !b.byMonth && off.find(o => o.date === x.key);
      return found ? escapeHtml(`, ${offText(found)}`) : '';
    };
    return `
      <div class="sl-chart">
        <div class="sl-axis sl-axis--strip" aria-hidden="true">${ticks.map(t => `<span>${dollars(t, { compact: true })}</span>`).join('')}</div>
        <div class="sl-plot">
          <div class="sl-strip" data-sl-strip></div>
          <div class="sl-bars">
            ${b.list.map((x, i) => `
              <div class="sl-bar" role="img" aria-label="${escapeHtml(`${b.byMonth ? 'Month of' : 'Week ending'} ${label(x)}: ${dollars(totals[i])} (at the market ${dollars(x.walkup)}, prepaid preorders ${dollars(x.preorder)}${x.special ? `, prepaid special markets ${dollars(x.special)}` : ''}${x.link ? `, payment links ${dollars(x.link)}` : ''})${stats[i].sales ? `, average sale ${dollars(Math.round(stats[i].average))}` : ''}`)}${closed(x)}" title="${escapeHtml(`${label(x)}: ${dollars(totals[i])}${stats[i].sales ? `, average sale ${dollars(Math.round(stats[i].average))}` : ''}`)}${closed(x)}">
                ${closed(x) ? '<b class="sl-bar__off">Off</b>' : ''}
                ${CHANNELS.slice().reverse().map(c => (x[c.key] ? `<span class="${c.cls}" style="height:${((x[c.key] / top) * 100).toFixed(2)}%"></span>` : '')).join('')}
              </div>`).join('')}
          </div>
          <div class="sl-xlabels" aria-hidden="true">${b.list.map((x, i) => `<span>${i % Math.ceil(b.list.length / 8) === 0 ? escapeHtml(label(x)) : ''}</span>`).join('')}</div>
        </div>
      </div>
      ${totals[best] ? `<p class="tr-note">Best ${b.byMonth ? 'month' : 'week'}: ${escapeHtml(label(b.list[best]))} at ${dollars(totals[best])}.${trendText(stats, b)}${b.list.some(closed) ? ' Off means no market that Saturday.' : ''}</p>` : ''}`;
  }

  // Average sale as a line above the bars, on its own scale, each point over its own bar.
  function averageStrip(host, stats) {
    const bars = [...host.parentElement.querySelectorAll('.sl-bar')];
    const height = 92;
    const points = stats.map((x, i) => [i, x.average]).filter(([i]) => stats[i].marketDays); // a few online orders alone would mislead
    const fit = trendLine(points);
    const draw = () => {
      const width = host.clientWidth;
      if (!width || !points.length) return;
      const x = (i) => bars[i].offsetLeft - host.offsetLeft + bars[i].offsetWidth / 2;
      const values = points.map(p => p[1]);
      const low = Math.min(...values);
      const span = Math.max(100, Math.max(...values) - low);
      const y = (v) => height - 22 - ((v - low) / span) * (height - 42);
      const step = points.length > 1 ? x(points[1][0]) - x(points[0][0]) : width;
      const every = Math.max(1, Math.ceil(34 / Math.max(1, step)));
      const last = points.length - 1;
      // A label goes under a dip and over anything else, so it stays off the line.
      const dip = (n) => [points[n - 1], points[n + 1]].every(p => !p || p[1] > points[n][1]);
      const labelled = points.map(([i, v], n) => [i, v, dip(n)]).filter((p, n) => (last - n) % every === 0);
      const ends = fit ? [points[0][0], points[last][0]] : [];
      host.innerHTML = `<svg width="${width}" height="${height}" aria-hidden="true">
        ${fit ? `<line class="sl-trend" x1="${x(ends[0])}" y1="${y(fit.at(ends[0]))}" x2="${x(ends[1])}" y2="${y(fit.at(ends[1]))}"/>` : ''}
        <polyline class="sl-average" points="${points.map(([i, v]) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')}"/>
        ${every <= 2 ? points.map(([i, v]) => `<circle class="sl-average-dot" cx="${x(i)}" cy="${y(v)}" r="4"/>`).join('') : ''}
        ${labelled.map(([i, v, below]) => `<text class="sl-average-label" x="${Math.max(14, x(i))}" y="${y(v) + (below ? 16 : -8)}" text-anchor="middle">$${(v / 100).toFixed(every > 1 || step < 42 ? 0 : 2)}</text>`).join('')}
      </svg>`;
    };
    const observer = new ResizeObserver(draw);
    observer.observe(host);
    draw();
    chartCleanups.push(() => observer.disconnect());
  }

  function trendText(stats, b) {
    const fit = trendLine(stats.map((x, i) => [i, x.average]).filter(([i]) => stats[i].marketDays));
    if (!fit) return '';
    const cents = Math.round(fit.slope);
    const unit = b.byMonth ? 'month' : 'week';
    return cents && fit.clear ? ` Average sale is trending ${cents > 0 ? 'up' : 'down'} about ${Math.abs(cents) < 100 ? `${Math.abs(cents)}¢` : dollars(Math.abs(cents))} a ${unit}.` : ' Average sale shows no clear trend.';
  }

  function yearsHtml(years, today) {
    if (years.length < 2) return '';
    const newest = years.slice().reverse();
    const changeFrom = (x, before) => changeText(x.toDate.net, before?.fullStart ? before.toDate.net : 0);
    const late = newest.filter(x => !x.fullStart);
    return `
      <section class="tr-card tr-gap" aria-labelledby="sl-years">
        <div class="sl-chart-head"><h3 id="sl-years">Year over year</h3>
          <div class="tr-legend">${newest.map((x, i) => `<span><span class="tr-key" style="background:${YEAR_COLORS[i]}"></span>${x.year}</span>`).join('')}</div></div>
        <div data-sl-years></div>
        <div class="sl-scroll"><table class="tr-table">
          <thead><tr><th scope="col">Jan 1 to ${shortDay(today)}</th><th scope="col" class="num">Market days</th><th scope="col" class="num">Sales</th><th scope="col" class="num">Net</th><th scope="col" class="num">Avg sale</th><th scope="col" class="num">Per market day</th><th scope="col" class="num">Net change</th></tr></thead>
          <tbody>${newest.map((x, i) => `<tr><td><strong>${x.year}</strong></td><td class="num">${x.toDate.marketDays}</td><td class="num">${x.toDate.sales.toLocaleString('en-US')}</td><td class="num">${dollars(x.toDate.net)}</td><td class="num">${dollars(Math.round(x.toDate.average))}</td><td class="num">${dollars(Math.round(x.toDate.perMarketDay / 100) * 100)}</td><td class="num">${changeFrom(x, newest[i + 1])}</td></tr>`).join('')}</tbody>
        </table></div>
        <p class="tr-note">Lines are net sales by month, finished months only.${late.map(x => ` ${x.year} sales start ${shortDay(x.first)}, so it isn't a full year to compare with.`).join('')}</p>
      </section>`;
  }

  function breakdownHtml(d, p, m) {
    const names = new Map();
    for (const x of d.discounts || []) if (x.date >= p.from && x.date <= p.to) names.set(x.name, (names.get(x.name) || 0) + x.cents);
    const row = (label, value, cls = '') => `<tr${cls ? ` class="${cls}"` : ''}><td>${escapeHtml(label)}</td><td class="num">${value}</td></tr>`;
    return `
      <section class="tr-card" aria-labelledby="sl-adds">
        <h3 id="sl-adds">Gross to net</h3>
        <table class="tr-table"><tbody>
          ${row('Gross sales', dollars(m.gross))}
          ${row('Discounts & comps', m.discounts ? `−${dollars(m.discounts)}` : '$0')}
          ${[...names].sort((a, b) => b[1] - a[1]).map(([name, cents]) => row(name, `−${dollars(cents)}`, 'sl-sub-row')).join('')}
          ${row('Returns & refunds', m.returns ? `−${dollars(m.returns)}` : '$0')}
          ${row('Net sales', dollars(m.net), 'sl-total')}
        </tbody></table>
        <p class="tr-note">Discounts and returns are ${percent(m.discounts + m.returns, m.gross, 1)} of gross. Cash rung up in Square: ${dollars(m.cash)}.</p>
      </section>`;
  }

  function whyHtml(now, before, vs) {
    const why = before && explainChange(now, before);
    if (!why) return '';
    const text = {
      days: ['Market days', x => String(x)],
      traffic: ['Sales per market day', x => x.toFixed(0)],
      average: ['Average market sale', x => dollars(Math.round(x))],
      other: ['Online and off-market', x => dollars(Math.round(x))],
    };
    return `
      <section class="tr-card" aria-labelledby="sl-why">
        <h3 id="sl-why">Why sales changed</h3>
        <div class="sl-scroll"><table class="tr-table">
          <thead><tr><th scope="col">Driver</th><th scope="col" class="num">Before</th><th scope="col" class="num">Now</th><th scope="col" class="num">Effect</th></tr></thead>
          <tbody>${why.parts.map(x => `<tr><td>${text[x.key][0]}</td><td class="num">${text[x.key][1](x.before)}</td><td class="num">${text[x.key][1](x.now)}</td><td class="num">${signed(x.cents)}</td></tr>`).join('')}
            <tr class="sl-total"><td>Net sales</td><td class="num">${dollars(before.net)}</td><td class="num">${dollars(now.net)}</td><td class="num">${signed(why.change)}</td></tr></tbody>
        </table></div>
        <p class="tr-note">${escapeHtml(vs.charAt(0).toUpperCase() + vs.slice(1))}. Each effect is how much that driver alone moved net sales.</p>
      </section>`;
  }

  // One entry per bar in the chart, with every measure for that month or week.
  function periodStats(d, b, p) {
    const keyOf = (date) => (b.byMonth ? date.slice(0, 7) : weekEnding(date));
    const groups = new Map(b.list.map(x => [x.key, []]));
    for (const o of d.orders) if (o.date >= p.from && o.date <= p.to) groups.get(keyOf(o.date))?.push(o);
    return b.list.map(({ key }) => {
      let lastYear = null;
      if (b.byMonth) {
        // This month is compared with the same days last year, not the whole month.
        const prefix = `${Number(key.slice(0, 4)) - 1}${key.slice(4)}`;
        const through = key === p.to.slice(0, 7) ? `${prefix}${p.to.slice(7)}` : `${prefix}-31`;
        lastYear = total(d.orders.filter(o => o.date >= `${prefix}-01` && o.date <= through));
      } else {
        // The same week 52 weeks earlier, or its first days if this week isn't over.
        lastYear = total(within(d.orders, addDaysYmd(key, -370), addDaysYmd(key < p.to ? key : p.to, -364)));
      }
      return { key, label: b.byMonth ? monthLabel(key) : shortDay(key), lastYear, ...measure(groups.get(key)) };
    });
  }

  function total(orders) {
    return orders.reduce((n, o) => n + o.cents, 0);
  }

  function periodTableHtml(stats, b, all, off, p) {
    const cells = (x) => [x.marketDays, x.sales, dollars(x.gross), x.discounts ? `−${dollars(x.discounts)}` : '–', x.returns ? `−${dollars(x.returns)}` : '–', `<strong>${dollars(x.net)}</strong>`,
      x.sales ? dollars(Math.round(x.average)) : '–', x.sales ? dollars(Math.round(x.itemPrice)) : '–', x.sales ? x.itemsPerSale.toFixed(1) : '–', x.marketDays ? dollars(Math.round(x.perMarketDay / 100) * 100) : '–'];
    const heads = [b.byMonth ? 'Month' : 'Week ending', 'Market days', 'Sales', 'Gross', 'Discounts', 'Returns', 'Net', 'Avg sale', 'Avg item price', 'Items per sale', 'Per market day', 'Vs last year', b.byMonth ? 'Saturdays off' : 'No market'];
    const yoy = (x) => (x.net ? changeText(x.net, x.lastYear) : '–');
    const offCell = (x) => (b.byMonth ? offCount(off, `${x.key}-01`, `${x.key}-31`) : offWeek(off, x.key));
    const row = (label, x, last, none, cls = '') => `<tr${cls}><th scope="row">${escapeHtml(label)}</th>${cells(x).map(c => `<td class="num">${c}</td>`).join('')}<td class="num">${last}</td><td class="num">${none}</td></tr>`;
    return `
      <section class="tr-card tr-gap" aria-labelledby="sl-periods">
        <h3 id="sl-periods">${b.byMonth ? 'Month by month' : 'Week by week'}</h3>
        <div class="sl-scroll" tabindex="0" role="region" aria-labelledby="sl-periods"><table class="tr-table sl-periods">
          <thead><tr>${heads.map((h, i) => `<th scope="col"${i ? ' class="num"' : ''}>${h}</th>`).join('')}</tr></thead>
          <tbody>${stats.slice().reverse().map(x => row(x.label, x, yoy(x), offCell(x))).join('')}${row('Total', all, '', offCount(off, p.chartFrom, b.byMonth ? p.chartTo : weekEnding(p.chartTo)), ' class="sl-total"')}</tbody>
        </table></div>
        <p class="tr-note">Average sale is net sales divided by the number of sales; average item price is net sales divided by items sold. A market day is any day with 10 or more in-person sales.</p>
      </section>`;
  }

  function hoursHtml(orders) {
    const hours = byHour(orders);
    const most = Math.max(1, ...hours.map(h => h.perDay));
    return `
      <section class="tr-card" aria-labelledby="sl-hours">
        <h3 id="sl-hours">Busiest hours at the market</h3>
        ${hours.map(h => `<div class="tr-bar-row"><div class="tr-bar-row__top"><span>${hourName(h.hour)}</span><span><strong>${h.perDay.toFixed(0)} sales</strong> <span class="cc-muted">${dollars(Math.round(h.centsPerDay / 100) * 100)} per market, ${(h.share * 100).toFixed(0)}%</span></span></div><div class="tr-bar" aria-hidden="true"><span style="width:${((h.perDay / most) * 100).toFixed(1)}%"></span></div></div>`).join('') || '<p class="cc-empty">No market days in this period.</p>'}
        <p class="tr-note">Average for one market day. Each hour starts at the time shown.</p>
      </section>`;
  }

  function basketsHtml(orders, names) {
    const { sizes, pairs } = baskets(orders, names);
    return `
      <section class="tr-card" aria-labelledby="sl-baskets">
        <h3 id="sl-baskets">What people buy together</h3>
        <table class="tr-table">
          <thead><tr><th scope="col">Sale size</th><th scope="col" class="num">Share of sales</th><th scope="col" class="num">Avg sale</th></tr></thead>
          <tbody>${sizes.map(x => `<tr><td>${x.label}</td><td class="num">${(x.share * 100).toFixed(0)}%</td><td class="num">${dollars(Math.round(x.average))}</td></tr>`).join('')}</tbody>
        </table>
        ${pairs.length ? `<table class="tr-table">
          <thead><tr><th scope="col">Top pairs</th><th scope="col" class="num">Times</th></tr></thead>
          <tbody>${pairs.map(x => `<tr><td>${escapeHtml(x.a)} + ${escapeHtml(x.b)}</td><td class="num">${x.count}</td></tr>`).join('')}</tbody>
        </table>` : ''}
      </section>`;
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
    chartCleanups.forEach(stop => stop());
    chartCleanups = [];
    if (!d.connected) {
      body.innerHTML = d.notDeployed
        ? '<div class="tr-problem" role="status"><strong>Sales isn\'t switched on yet</strong><span>The Sales backend isn\'t deployed yet. Run the infra deploy, then refresh.</span></div>'
        : `<div class="tr-problem" role="status"><strong>Square isn't connected yet</strong><span>${escapeHtml(d.problem || 'Unknown problem.')}</span></div>`;
      return;
    }
    const today = todayCentral();
    const p = periodsFor(state.range, today);
    const first = firstSaleDate(d.orders);
    const off = d.orders.length ? saturdaysOff(d.orders, state.skips, first, today) : [];
    const cur = summarize(d, p.from, p.to);
    const beforeOrders = comparison(d.orders, p.prevFrom, p.prevTo, first);
    const prev = beforeOrders && summarize(d, p.prevFrom, p.prevTo);
    const b = buckets(d.rows, p.chartFrom, p.chartTo);
    const topProducts = cur.products.slice(0, 15);
    const orders = within(d.orders, p.from, p.to);
    const now = measure(orders);
    const before = beforeOrders && measure(beforeOrders);
    const stats = periodStats(d, b, { from: p.chartFrom, to: p.chartTo });
    const years = byYear(d.orders, d.from, today);
    const gross = change(now.net, before?.net, p.vs);
    const average = change(now.average, before?.average, p.vs);
    const perDay = change(now.perMarketDay, before?.perMarketDay, p.vs);
    const prevCents = new Map((prev?.products || []).map(x => [x.name, x.cents]));
    const productChange = (x) => {
      const was = prevCents.get(x.name) || 0;
      return was > 0 ? changeText(x.cents, was) : 'new';
    };

    const cash = (d.assumedCash || []).filter(o => o.date >= p.from && o.date <= p.to); // shown once, never in a total
    const preProducts = cur.products.filter(x => x.preQty > 0).sort((x, y) => y.preQty - x.preQty).slice(0, 10);

    const choice = productTotals(d.rows, d.orders, p.chartFrom, p.chartTo);
    state.picks ||= choice.products.slice(0, 3).map(x => x.name);
    const windows = b.list.map(({ key }) => (b.byMonth
      ? { label: monthLabel(key), from: `${key}-01`, to: `${key}-31` }
      : { label: shortDay(key), from: addDaysYmd(key, -6), to: key }));
    const overlay = state.view === 'products' ? overlayData(d, windows, years, state) : null;

    const views = {
      overview: () => `
      <div class="tr-kpis">
        ${kpi('Net sales', dollars(now.net), gross.text || `${dollars(now.gross)} gross`, gross.cls)}
        ${kpi('Average sale', dollars(Math.round(now.average)), average.text || `${now.itemsPerSale.toFixed(1)} items per sale`, average.cls)}
        ${kpi('Per market day', dollars(Math.round(now.perMarketDay / 100) * 100), perDay.text || `${now.marketDays} market days`, perDay.cls)}
        ${kpi('Number of sales', now.sales.toLocaleString('en-US'), `${now.itemsPerSale.toFixed(1)} items each, ${now.marketDays} market days`)}
        ${kpi('At the market', dollars(cur.byChannel.walkup), `${percent(cur.byChannel.walkup, now.net)} of net sales`)}
        ${kpi('Prepaid online', dollars(cur.prepaid), `${cur.preorderCount} orders, ${dollars(cur.avgPreorder)} average`)}
        ${kpi('Repeat customers', cur.customers ? `${Math.round((cur.repeat / cur.customers) * 100)}%` : '–', `${cur.repeat} of ${cur.customers} prepaid twice or more`)}
        ${kpi('Assumed cash at market', dollars(cash.reduce((n, o) => n + o.cents, 0)), `${cash.length} preorder${cash.length === 1 ? '' : 's'}, not in any total`)}
      </div>
      ${p.month && d.orders.length ? monthHtml(d, p, { skips: state.skips, off, firstSale: first, today }) : glanceHtml(glance(d.orders, today), state.range, off)}
      <div class="tr-grid">
        <section class="tr-card tr-card--wide" aria-labelledby="sl-weekly">
          <div class="sl-chart-head"><h3 id="sl-weekly">Sales by ${b.byMonth ? 'month' : 'market week'}</h3>
            <div class="sl-legend">${CHANNELS.filter(c => !['special', 'link'].includes(c.key) || b.list.some(x => x[c.key])).map(c => `<span><i class="${c.cls}"></i>${c.label}</span>`).join('')}<span><span class="tr-key sl-key"></span>Average sale</span><span><span class="sl-key-trend"></span>Trend</span></div></div>
          ${p.context ? '<p class="tr-note">The 12 weeks around this period, for context.</p>' : ''}
          ${chartHtml(b, stats, off)}
        </section>
        ${breakdownHtml(d, p, now)}
      </div>
      <div class="tr-grid">
        ${whyHtml(now, before, p.vs)}
        ${limitHtml(d)}
      </div>
      ${periodTableHtml(stats, b, measure(within(d.orders, p.chartFrom, p.chartTo)), off, p)}`,
      quarters: () => `${quartersHtml(byQuarter(d.orders, today), off)}${yearsHtml(years, today)}`,
      products: () => `
      ${overlayHtml(overlayChoices(choice, state.picks), overlay, state)}
      <div class="tr-grid">
        <section class="tr-card tr-card--wide" aria-labelledby="sl-products">
          <h3 id="sl-products">Products</h3>
          <div class="sl-scroll"><table class="tr-table">
            <thead><tr><th scope="col">Product</th><th scope="col" class="num">Sold</th><th scope="col" class="num">Prepaid</th><th scope="col" class="num">Sales</th><th scope="col" class="num">Share</th>${prev ? '<th scope="col" class="num">Change</th>' : ''}</tr></thead>
            <tbody>${topProducts.map(x => `<tr><td>${escapeHtml(x.name)}</td><td class="num">${x.qty}</td><td class="num">${x.qty ? Math.round((x.preQty / x.qty) * 100) : 0}%</td><td class="num">${dollars(x.cents)}</td><td class="num">${cur.gross ? Math.round((x.cents / cur.gross) * 100) : 0}%</td>${prev ? `<td class="num">${productChange(x)}</td>` : ''}</tr>`).join('') || '<tr><td colspan="6">No sales in this period.</td></tr>'}</tbody>
          </table></div>
          ${cur.products.length > topProducts.length ? `<p class="tr-note">Top ${topProducts.length} of ${cur.products.length} products.</p>` : ''}
        </section>
        ${moversHtml(d, p, first)}
      </div>
      ${seasonHtml(d, today, first)}
      <div class="tr-grid">
        <section class="tr-card" aria-labelledby="sl-pay">
          <h3 id="sl-pay">Prepaid online</h3>
          <div><strong class="sl-limit__num">${dollars(cur.prepaid)}</strong> <span class="cc-muted">${cur.gross ? ((cur.prepaid / cur.gross) * 100).toFixed(1) : 0}% of net sales${cur.byChannel.special ? `, including ${dollars(cur.byChannel.special)} for special markets` : ''}${cur.byChannel.link ? `, ${dollars(cur.byChannel.link)} through payment links` : ''}</span></div>
          <table class="tr-table">
            <thead><tr><th scope="col">Product</th><th scope="col" class="num">Prepaid</th><th scope="col" class="num">Sales</th></tr></thead>
            <tbody>${preProducts.map(x => `<tr><td>${escapeHtml(x.name)}</td><td class="num">${x.preQty}</td><td class="num">${dollars(x.preCents)}</td></tr>`).join('') || '<tr><td colspan="3">No prepaid orders in this period.</td></tr>'}</tbody>
          </table>
          <p class="tr-note">Already part of net sales, not added on top. Preorders paid at pickup through Square count under At the market.</p>
          ${d.unmatchedSquareItems?.length ? `
            <h3>Square items not on the website</h3>
            <p class="tr-note">${d.unmatchedSquareItems.map(u => `${escapeHtml(u.name)} (${u.count})`).join(', ')}. Name them like the website product to merge them.</p>` : ''}
        </section>
      </div>`,
      market: () => `
      <div class="tr-grid">
        ${marketRangeHtml(d, p)}
        ${hoursHtml(orders)}
        ${basketsHtml(orders, d.productNames)}
      </div>`,
    };
    const focused = body.contains(document.activeElement) ? document.activeElement.dataset.slAct : null;
    $('sl-sub').textContent = state.view === 'quarters' ? 'All quarters and years' : p.label;
    body.innerHTML = `
      ${d.orders.length ? monthPicker({ year: state.monthYear, selected: p.month, firstSale: first, today }) : ''}
      ${viewNav(state.view)}
      ${state.view === 'quarters' ? '' : offNotice(off, p, state.skipsFailed)}
      ${views[state.view]()}
      <p class="tr-note">Updated ${escapeHtml(new Date(d.updatedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }))}. All sales come from Square, on the day they were charged (Central time). Assumed cash is preorders that weren't prepaid and couldn't be matched to a Square sale. Some may have been paid by card or never picked up.</p>`;

    if (focused) [...body.querySelectorAll('[data-sl-act]')].find(el => el.dataset.slAct === focused)?.focus({ preventScroll: true });
    const strip = body.querySelector('[data-sl-strip]');
    if (strip) averageStrip(strip, stats);
    const overlayHost = body.querySelector('[data-sl-overlay]');
    if (overlayHost) {
      const sales = state.measure === 'cents';
      chartCleanups.push(lineChart(overlayHost, {
        labels: overlay.labels,
        label: overlay.title,
        height: 280,
        format: v => (sales ? dollars(v * 100) : v.toLocaleString('en-US')),
        formatAxis: v => (!sales ? String(v) : v >= 1000 ? `$${v / 1000}K` : `$${v}`),
        series: overlay.series,
      }));
    }
    const yearsHost = body.querySelector('[data-sl-years]');
    if (yearsHost) {
      chartCleanups.push(lineChart(yearsHost, {
        labels: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
        label: 'Net sales by month, one line per year',
        height: 220,
        format: v => `$${Math.round(v).toLocaleString('en-US')}`,
        formatAxis: v => (v >= 1000 ? `$${v / 1000}K` : `$${v}`),
        series: years.slice().reverse().map((x, n) => ({ name: x.year, color: YEAR_COLORS[n], values: x.months.map(c => (c == null ? null : c / 100)) })),
      }));
    }
  }

  function renderRanges() {
    document.querySelectorAll('[data-sl-range]').forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.slRange === state.range)));
  }

  // Quarters, years and every comparison need the full history, so it is loaded once.
  function fetchWindow() {
    return { from: ALL_TIME_FROM, to: todayCentral() };
  }

  function setRange(range) {
    state.range = range;
    if (range === 'month') state.monthYear = todayCentral().slice(0, 4);
  }

  // Skip dates only label the sales, so a failure here never blocks the tab.
  async function fetchSkips() {
    try {
      const res = await authFetch(`${apiBase}/api/admin/skip-dates`);
      if (!res.ok) return null;
      const { skipDates } = await res.json();
      return new Map((skipDates || []).map(s => [s.date, s.reason || '']));
    } catch {
      return null;
    }
  }

  function act(action) {
    const at = action.indexOf(':');
    const kind = at < 0 ? action : action.slice(0, at);
    const value = action.slice(at + 1);
    if (kind === 'range') {
      setRange(value);
      load({ rangeChange: true });
      return;
    }
    if (kind === 'year' || kind === 'month') {
      const today = todayCentral();
      const { month } = periodsFor(state.range, today);
      state.monthYear = value.slice(0, 4);
      if (kind === 'month' || month) {
        // A new year keeps the month, moved to the nearest one with sales.
        const first = firstSaleDate(state.data.orders).slice(0, 7);
        let ym = kind === 'month' ? value : `${value}${month.slice(4)}`;
        if (ym > today.slice(0, 7)) ym = today.slice(0, 7);
        if (ym < first) ym = first;
        state.range = ym === today.slice(0, 7) ? 'month' : `m:${ym}`;
        if (kind === 'month' && state.view === 'quarters') state.view = 'overview'; // quarters don't follow the period
        load({ rangeChange: true });
        return;
      }
    }
    if (kind === 'view' && VIEWS.some(([key]) => key === value)) state.view = value;
    if (kind === 'measure') state.measure = value;
    if (kind === 'years') state.compareYears = !state.compareYears;
    if (kind === 'pick') {
      const slot = state.picks.indexOf(value);
      if (state.compareYears) state.picks = [value]; // one product at a time
      else if (slot >= 0) state.picks = state.picks.map(name => (name === value ? null : name)); // keep the others' colors
      else {
        const free = Array.from({ length: PRODUCT_COLORS.length }, (_, i) => i).find(i => !state.picks[i]);
        if (free !== undefined) state.picks = Array.from({ length: PRODUCT_COLORS.length }, (_, i) => (i === free ? value : state.picks[i] || null));
      }
    }
    if (kind === 'years' && state.compareYears) state.picks = [state.picks.find(Boolean) || null];
    render();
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
      const skipsLoading = fetchSkips();
      let res;
      try {
        res = await authFetch(`${apiBase}/api/admin/sales?from=${w.from}&to=${w.to}${refresh ? '&refresh=1' : ''}`);
      } catch (e) {
        throw e instanceof TypeError ? new Error('Couldn’t reach the server. Check your connection, then refresh.') : e;
      }
      const data = await res.json().catch(() => ({}));
      const skips = await skipsLoading;
      if (mine !== latest) return;
      if (res.status === 404) {
        state.data = { connected: false, notDeployed: true };
      } else if (!res.ok) {
        throw new Error(data.message || 'Could not load sales.');
      } else {
        state.data = data;
        state.skips = skips || state.skips;
        state.skipsFailed = !skips;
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
        setRange(range.dataset.slRange);
        load({ rangeChange: true });
        return;
      }
      const action = e.target.closest('[data-sl-act]');
      if (action) {
        act(action.dataset.slAct);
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
