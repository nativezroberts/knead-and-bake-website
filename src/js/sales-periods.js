/**
 * Periods, quarters and product trends for the Sales tab. Pure functions over the
 * GET /api/admin/sales dataset.
 *
 * A period still in progress is compared with the same number of days of the period before,
 * never with a finished one.
 */

import { measure, marketDays } from './sales-insights.js';
import { addDaysYmd, weekEnding, shortDay, monthName } from './sales-format.js';

export const ALL_TIME_FROM = '2023-01-01';
const NOT_PRODUCTS = new Set(['Custom amount', 'Custom Amount', 'Tips and adjustments', 'Online card fee']);

const two = (n) => String(n).padStart(2, '0');
const lastYear = (ymd) => `${Number(ymd.slice(0, 4)) - 1}${ymd.slice(4)}`;
const earlier = (a, b) => (a < b ? a : b);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

/** Last day of a YYYY-MM month. */
export const monthEnd = (ym) => addDaysYmd(`${addDaysYmd(`${ym}-28`, 4).slice(0, 7)}-01`, -1);

/** First and last day of the quarter containing ymd, moved by a number of quarters. */
export function quarterOf(ymd, shift = 0) {
  const index = Number(ymd.slice(0, 4)) * 4 + Math.floor((Number(ymd.slice(5, 7)) - 1) / 3) + shift;
  const year = Math.floor(index / 4);
  const q = index % 4;
  const next = q === 3 ? `${year + 1}-01-01` : `${year}-${two(q * 3 + 4)}-01`;
  return { key: `${year}-Q${q + 1}`, label: `Q${q + 1} ${year}`, year: String(year), q: q + 1, from: `${year}-${two(q * 3 + 1)}-01`, to: addDaysYmd(next, -1) };
}

/**
 * The dates a range covers, the period it is compared with (prev) and the same period last
 * year (yoy). range 'm:YYYY-MM' is one month. Months are compared with the same month last
 * year, and also carry the month before. Short ranges chart the 12 weeks around them, for context.
 */
export function periodsFor(range, today) {
  const year = today.slice(0, 4);
  const thisWeek = weekEnding(today);
  let p;
  if (range === 'week' || range === 'lastweek') {
    const end = range === 'week' ? thisWeek : addDaysYmd(thisWeek, -7);
    const from = addDaysYmd(end, -6);
    const to = earlier(end, today);
    p = {
      name: range === 'week' ? 'This week' : 'Last week', from, to, vs: range === 'week' ? 'vs same days last week' : 'vs the week before',
      prevFrom: addDaysYmd(from, -7), prevTo: addDaysYmd(to, -7), yoyFrom: addDaysYmd(from, -364), yoyTo: addDaysYmd(to, -364),
    };
  } else if (range === 'month' || range.startsWith('m:')) {
    const month = range === 'month' ? today.slice(0, 7) : range.slice(2);
    const from = `${month}-01`;
    const to = earlier(monthEnd(month), today);
    const done = to === monthEnd(month);
    const yearAgo = lastYear(month);
    const beforeEnd = addDaysYmd(from, -1);
    const beforeFrom = `${beforeEnd.slice(0, 7)}-01`;
    p = {
      name: range === 'month' ? 'This month' : monthName(month), title: range === 'month' ? monthName(month) : '', month, from, to,
      vs: `vs ${done ? '' : 'same days of '}${monthName(yearAgo)}`,
      prevFrom: `${yearAgo}-01`, prevTo: done ? monthEnd(yearAgo) : earlier(monthEnd(yearAgo), lastYear(to)),
      beforeFrom, beforeTo: done ? beforeEnd : earlier(beforeEnd, addDaysYmd(beforeFrom, daysBetween(from, to))),
    };
  } else if (range === 'quarter' || range === 'lastquarter') {
    const shift = range === 'quarter' ? 0 : -1;
    const q = quarterOf(today, shift);
    const before = quarterOf(today, shift - 1);
    const to = earlier(q.to, today);
    const done = to === q.to;
    p = {
      name: range === 'quarter' ? 'This quarter' : 'Last quarter', title: q.label, from: q.from, to, vs: done ? `vs ${before.label}` : `vs same days of ${before.label}`,
      prevFrom: before.from, prevTo: done ? before.to : earlier(before.to, addDaysYmd(before.from, daysBetween(q.from, to))), yoyFrom: lastYear(q.from), yoyTo: lastYear(to),
    };
  } else if (range === 'ytd') {
    p = { name: 'Year to date', from: `${year}-01-01`, to: today, vs: 'vs same dates last year', prevFrom: lastYear(`${year}-01-01`), prevTo: lastYear(today) };
  } else if (range === 'lastyear') {
    const y = Number(year) - 1;
    p = { name: 'Last year', title: String(y), from: `${y}-01-01`, to: `${y}-12-31`, vs: `vs ${y - 1}`, prevFrom: `${y - 1}-01-01`, prevTo: `${y - 1}-12-31` };
  } else if (range === 'all') {
    return { name: 'All', from: ALL_TIME_FROM, to: today, vs: '', prevFrom: null, prevTo: null, yoyFrom: null, yoyTo: null, chartFrom: ALL_TIME_FROM, chartTo: today, context: false, label: 'All sales in Square' };
  } else {
    // This week so far and the 11 before it, so a new sale shows right away.
    const to = today;
    const from = addDaysYmd(thisWeek, -83);
    p = { name: '12 weeks', from, to, vs: 'vs the 12 weeks before', prevFrom: addDaysYmd(from, -84), prevTo: addDaysYmd(to, -84), yoyFrom: addDaysYmd(from, -364), yoyTo: addDaysYmd(to, -364) };
  }
  p.yoyFrom ??= p.prevFrom;
  p.yoyTo ??= p.prevTo;
  const twelveWeeks = addDaysYmd(weekEnding(p.to), -83);
  p.context = twelveWeeks < p.from && daysBetween(p.from, p.to) < 83 && !['ytd', 'lastyear'].includes(range);
  p.chartFrom = p.context ? twelveWeeks : p.from;
  p.chartTo = p.to;
  p.label = `${p.title ? `${p.name} (${p.title})` : p.name}, ${shortDay(p.from)}${p.from === p.to ? '' : ` to ${shortDay(p.to)}`}`;
  return p;
}

export const within = (orders, from, to) => orders.filter(o => o.date >= from && o.date <= to);

/** Orders in a comparison period, or null if sales in Square start after it does. */
export function comparison(orders, from, to, firstSale) {
  if (!from || from < addDaysYmd(firstSale, -6)) return null;
  return within(orders, from, to);
}

export function firstSaleDate(orders) {
  return orders.reduce((min, o) => (o.date < min ? o.date : min), '9999-12-31');
}

/** One row per headline period, for the at-a-glance table. */
export function glance(orders, today) {
  const first = firstSaleDate(orders);
  return ['week', 'lastweek', 'month', 'quarter', 'lastquarter', 'ytd', 'lastyear'].map((range) => {
    const p = periodsFor(range, today);
    const net = (list) => (list ? list.reduce((n, o) => n + o.cents, 0) : null);
    return {
      range,
      p,
      now: measure(within(orders, p.from, p.to)),
      before: net(comparison(orders, p.beforeFrom || p.prevFrom, p.beforeTo || p.prevTo, first)),
      lastYear: net(comparison(orders, p.yoyFrom, p.yoyTo, first)),
    };
  });
}

/** Every quarter since the first sale, oldest first, against the quarter before and the same quarter last year. */
export function byQuarter(orders, today) {
  if (!orders.length) return [];
  const first = firstSaleDate(orders);
  const list = [];
  for (let shift = 0; ; shift -= 1) {
    const q = quarterOf(today, shift);
    if (q.to < first) break;
    const before = quarterOf(today, shift - 1);
    const yearAgo = quarterOf(today, shift - 4);
    const to = earlier(q.to, today);
    const done = to === q.to;
    const elapsed = daysBetween(q.from, to);
    const compare = (other) => {
      const found = comparison(orders, other.from, done ? other.to : earlier(other.to, addDaysYmd(other.from, elapsed)), first);
      return found ? measure(found) : null;
    };
    list.unshift({ ...q, done, partialStart: q.from < first, ...measure(within(orders, q.from, to)), before: compare(before), lastYear: compare(yearAgo) });
  }
  return list;
}

/** Product totals for a window: units, sales, and both per market day (in-person sales only). */
export function productTotals(rows, orders, from, to) {
  const days = marketDays(within(orders, from, to));
  const products = new Map();
  for (const r of rows) {
    if (r.date < from || r.date > to || NOT_PRODUCTS.has(r.product)) continue;
    const p = products.get(r.product) || { name: r.product, qty: 0, cents: 0, marketQty: 0, marketCents: 0 };
    p.qty += r.qty;
    p.cents += r.cents;
    if (r.channel === 'walkup' && days.has(r.date)) {
      p.marketQty += r.qty;
      p.marketCents += r.cents;
    }
    products.set(r.product, p);
  }
  return {
    marketDays: days.size,
    products: [...products.values()]
      .map(p => ({ ...p, perMarket: days.size ? p.marketQty / days.size : null, centsPerMarket: days.size ? p.marketCents / days.size : null }))
      .sort((a, b) => b.cents - a.cents),
  };
}

/** Products that gained and lost the most per market day, so skipped Saturdays don't count as a drop. */
export function movers(now, before, count = 5) {
  if (!now.marketDays || !before?.marketDays) return null;
  const was = new Map(before.products.map(p => [p.name, p.centsPerMarket]));
  const is = new Map(now.products.map(p => [p.name, p.centsPerMarket]));
  const all = [...new Set([...was.keys(), ...is.keys()])]
    .map(name => ({ name, now: is.get(name) || 0, before: was.get(name) || 0, change: (is.get(name) || 0) - (was.get(name) || 0) }));
  return {
    up: all.filter(x => x.change >= 100).sort((a, b) => b.change - a.change).slice(0, count),
    down: all.filter(x => x.change <= -100).sort((a, b) => a.change - b.change).slice(0, count),
  };
}

/** One value per window for one product. measureKey: 'perMarket', 'qty' or 'cents'. */
export function productSeries(totals, name, measureKey) {
  return totals.map((t) => {
    if (!t) return null;
    const p = t.products.find(x => x.name === name);
    return p ? p[measureKey] : 0;
  });
}

/** Best, middle and lowest market day. */
export function marketDayRange(orders) {
  const days = marketDays(orders);
  const totals = new Map();
  for (const o of orders) if (o.channel === 'walkup' && days.has(o.date)) totals.set(o.date, (totals.get(o.date) || 0) + o.cents);
  const list = [...totals].map(([date, cents]) => ({ date, cents })).sort((a, b) => b.cents - a.cents);
  if (!list.length) return null;
  const mid = Math.floor((list.length - 1) / 2);
  return {
    count: list.length,
    best: list[0],
    lowest: list[list.length - 1],
    median: list.length % 2 ? list[mid].cents : (list[mid].cents + list[mid + 1].cents) / 2,
    recent: list.slice().sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 10),
  };
}
