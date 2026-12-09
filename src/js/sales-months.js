/**
 * Month picker, month against the same month last year, and Saturdays without a market.
 * skips: Map of YYYY-MM-DD to reason, from the Skip Dates tab. Saturdays before that tab was
 * in use have no reason on record, so they are only known by having no market sales.
 */

import { measure, marketDays } from './sales-insights.js';
import { within, comparison, productTotals, monthEnd } from './sales-periods.js';
import { escapeHtml, addDaysYmd, weekEnding, shortDay, monthName, dollars, wholeDollars, changeCell } from './sales-format.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortMonth = (ym) => `${MONTHS[Number(ym.slice(5)) - 1]} ${ym.slice(0, 4)}`; // "Nov 26" would read as a date

/** Past Saturdays without a market, oldest first: [{ date, recorded, reason }]. */
export function saturdaysOff(orders, skips, firstSale, today) {
  const days = marketDays(orders);
  const list = [];
  for (let date = weekEnding(firstSale); date <= today; date = addDaysYmd(date, 7)) {
    if (days.has(date) || (date === today && !skips.has(date))) continue; // today's market may not be over
    list.push({ date, recorded: skips.has(date), reason: skips.get(date) || '' });
  }
  return list;
}

export const offText = (x) => (x.recorded ? `Skipped${x.reason ? `: ${x.reason}` : ''}` : 'No market sales');

/** Table cell: how many Saturdays had no market, with the dates on hover. */
export function offCount(off, from, to) {
  const list = within(off, from, to);
  return list.length ? `<span title="${escapeHtml(list.map(x => `${shortDay(x.date)}: ${offText(x)}`).join('\n'))}">${list.length}</span>` : '–';
}

/** Table cell for one week: whether its Saturday had no market, with the reason on hover. */
export function offWeek(off, saturday) {
  const x = off.find(o => o.date === saturday);
  return x ? `<span title="${escapeHtml(offText(x))}">${x.recorded ? 'Skipped' : 'No sales'}</span>` : '–';
}

/** The Saturdays off in the selected period, above every view that follows the period. */
export function offNotice(off, p, skipsFailed) {
  const list = within(off, p.from, p.to);
  const failed = skipsFailed ? ' <span class="cc-muted">Skip reasons couldn\'t be loaded. Refresh to try again.</span>' : '';
  if (!list.length) return failed ? `<p class="sl-off">${failed}</p>` : '';
  const item = (x) => `<li><strong>${shortDay(x.date)}${p.from.slice(0, 4) === p.to.slice(0, 4) ? '' : `, ${x.date.slice(0, 4)}`}</strong> ${escapeHtml(offText(x))}</li>`;
  return `
    <details class="sl-off"${list.length <= 6 ? ' open' : ''}>
      <summary>${list.length} Saturday${list.length === 1 ? '' : 's'} without a market</summary>
      <ul>${list.map(item).join('')}</ul>${failed}
    </details>`;
}

export function monthPicker({ year, selected, firstSale, today }) {
  const years = [];
  for (let y = Number(today.slice(0, 4)); y >= Number(firstSale.slice(0, 4)); y -= 1) years.push(String(y));
  return `
    <div class="sl-months" role="group" aria-label="Pick a month">
      <div class="sl-months__years" role="group" aria-label="Year">${years.map(y => `<button type="button" class="cc-chip sl-chip" data-sl-act="year:${y}" aria-pressed="${y === year}">${y}</button>`).join('')}</div>
      <div class="sl-months__grid">${MONTHS.map((name, i) => {
        const ym = `${year}-${String(i + 1).padStart(2, '0')}`;
        const none = ym > today.slice(0, 7) || ym < firstSale.slice(0, 7);
        return `<button type="button" class="cc-chip sl-chip" data-sl-act="month:${ym}" aria-label="${monthName(ym)}" aria-pressed="${ym === selected}"${none ? ' disabled' : ''}>${name}</button>`;
      }).join('')}</div>
    </div>`;
}

/** Every Saturday of a month, plus any other market day, and what was sold outside them. */
export function monthDays(orders, skips, ym, firstSale, today) {
  const all = within(orders, `${ym}-01`, monthEnd(ym));
  const days = marketDays(all);
  const dates = new Set(days);
  for (let date = weekEnding(`${ym}-01`); date.startsWith(ym); date = addDaysYmd(date, 7)) dates.add(date);
  const list = [...dates].sort().map((date) => {
    if (days.has(date)) {
      const atMarket = all.filter(o => o.date === date && o.channel === 'walkup');
      return { date, sales: atMarket.filter(o => o.isSale).length, cents: atMarket.reduce((n, o) => n + o.cents, 0) };
    }
    let note = 'No market sales';
    if (skips.has(date)) note = offText({ recorded: true, reason: skips.get(date) });
    else if (date < firstSale) note = 'Before Square sales start';
    else if (date === today) note = 'Today';
    else if (date > today) note = 'Coming up';
    return { date, note, skipped: skips.has(date) };
  });
  const net = all.reduce((n, o) => n + o.cents, 0);
  return { list, net, other: net - list.reduce((n, x) => n + (x.cents || 0), 0) };
}

function daysTable(title, m) {
  return `
    <table class="tr-table">
      <thead><tr><th scope="col">${title}</th><th scope="col" class="num">Sales</th><th scope="col" class="num">Net</th></tr></thead>
      <tbody>${m.list.map(x => (x.note
        ? `<tr><td>${shortDay(x.date)}</td><td colspan="2" class="sl-day-note${x.skipped ? ' sl-day-note--skip' : ''}">${escapeHtml(x.note)}</td></tr>`
        : `<tr><td>${shortDay(x.date)}</td><td class="num">${x.sales}</td><td class="num">${dollars(x.cents)}</td></tr>`)).join('')}
        <tr><td colspan="2">Online and other days</td><td class="num">${dollars(m.other)}</td></tr>
        <tr class="sl-total"><td colspan="2">Net sales</td><td class="num">${dollars(m.net)}</td></tr></tbody>
    </table>`;
}

/** One month next to the same month last year. p comes from periodsFor with p.month set. */
export function monthHtml(d, p, { skips, off, firstSale, today }) {
  const yearAgo = p.prevFrom.slice(0, 7);
  const monthBefore = p.beforeFrom.slice(0, 7);
  const running = p.to < monthEnd(p.month);
  const column = (label, from, to) => {
    const orders = within(d.orders, from, to);
    const prepaid = orders.filter(o => o.channel !== 'walkup').reduce((n, o) => n + o.cents, 0);
    const m = measure(orders);
    return { label, off: offCount(off, from, to), ...m, prepaid, walkup: m.net - prepaid, none: to < firstSale };
  };
  const now = column(`${shortMonth(p.month)}${running ? ' so far' : ''}`, p.from, p.to);
  const before = column(running ? `Same days ${yearAgo.slice(0, 4)}` : shortMonth(yearAgo), p.prevFrom, p.prevTo);
  const context = [
    ...(running ? [column(`All of ${shortMonth(yearAgo)}`, `${yearAgo}-01`, monthEnd(yearAgo))] : []),
    column(shortMonth(monthBefore), `${monthBefore}-01`, monthEnd(monthBefore)),
  ];
  const comparable = comparison(d.orders, p.prevFrom, p.prevTo, firstSale) !== null;
  const whenSold = (pick) => (m) => (m.sales ? pick(m) : '–');
  const rows = [
    ['Net sales', m => `<strong>${dollars(m.net)}</strong>`, 'net'],
    ['Gross sales', m => dollars(m.gross), 'gross'],
    ['Discounts & comps', m => (m.discounts ? `−${dollars(m.discounts)}` : '–')],
    ['Returns & refunds', m => (m.returns ? `−${dollars(m.returns)}` : '–')],
    ['Market days', m => m.marketDays],
    ['Saturdays without a market', m => m.off],
    ['Per market day', m => (m.marketDays ? wholeDollars(m.perMarketDay) : '–'), 'perMarketDay'],
    ['Number of sales', m => m.sales.toLocaleString('en-US'), 'sales'],
    ['Average sale', whenSold(m => dollars(Math.round(m.average))), 'average'],
    ['Items per sale', whenSold(m => m.itemsPerSale.toFixed(1)), 'itemsPerSale'],
    ['Average item price', whenSold(m => dollars(Math.round(m.itemPrice))), 'itemPrice'],
    ['At the market', m => dollars(m.walkup), 'walkup'],
    ['Prepaid online', m => dollars(m.prepaid), 'prepaid'],
  ];
  // A rate with no sales behind it is missing, not a 100% drop.
  const rates = { perMarketDay: 'marketDays', average: 'sales', itemsPerSale: 'sales', itemPrice: 'sales' };
  const changed = (key) => (!key || !comparable || (rates[key] && !now[rates[key]]) ? '–' : changeCell(now[key], before[key]));
  const cell = (m, show) => `<td class="num">${m.none ? '–' : show(m)}</td>`;

  const products = productTotals(d.rows, d.orders, p.from, p.to).products;
  const lastYear = productTotals(d.rows, d.orders, `${yearAgo}-01`, monthEnd(yearAgo)).products;
  const empty = { qty: 0, cents: 0 };
  const merged = [...new Set([...products, ...lastYear].map(x => x.name))]
    .map(name => ({ name, now: products.find(x => x.name === name) || empty, was: lastYear.find(x => x.name === name) || empty }))
    .sort((a, b) => b.now.cents - a.now.cents || b.was.cents - a.was.cents);
  const showChange = !running && comparable;
  const partial = yearAgo === firstSale.slice(0, 7) && !comparable;

  return `
    <section class="tr-card tr-gap" aria-labelledby="sl-month">
      <h3 id="sl-month">${monthName(p.month)} and ${monthName(yearAgo)}</h3>
      <div class="sl-scroll" tabindex="0" role="region" aria-labelledby="sl-month"><table class="tr-table sl-periods">
        <thead><tr><td></td><th scope="col" class="num">${now.label}</th><th scope="col" class="num">${before.label}</th><th scope="col" class="num">Change</th>${context.map(m => `<th scope="col" class="num">${m.label}</th>`).join('')}</tr></thead>
        <tbody>${rows.map(([label, show, key]) => `<tr><th scope="row">${label}</th>${cell(now, show)}${cell(before, show)}<td class="num">${changed(key)}</td>${context.map(m => cell(m, show)).join('')}</tr>`).join('')}</tbody>
      </table></div>
      <p class="tr-note">Months don't always have the same number of markets, so per market day is the fairest comparison.${partial ? ` Square sales start ${shortDay(firstSale)}, ${firstSale.slice(0, 4)}, so ${monthName(yearAgo)} isn't a full month to compare with.` : ''}</p>
    </section>
    <div class="tr-grid">
      <section class="tr-card" aria-labelledby="sl-month-days">
        <h3 id="sl-month-days">Market by market</h3>
        ${[p.month, yearAgo].map(ym => daysTable(monthName(ym), monthDays(d.orders, skips, ym, firstSale, today))).join('')}
        <p class="tr-note">Skipped Saturdays come from your Skip Dates tab. "No market sales" means Square had fewer than 10 in-person sales that day and no skip date is saved.</p>
      </section>
      <section class="tr-card tr-card--wide" aria-labelledby="sl-month-products">
        <h3 id="sl-month-products">Products, both years</h3>
        <div class="sl-scroll"><table class="tr-table">
          <thead><tr><th scope="col">Product</th><th scope="col" class="num">${shortMonth(p.month)} sold</th><th scope="col" class="num">${shortMonth(yearAgo)} sold</th><th scope="col" class="num">${shortMonth(p.month)} sales</th><th scope="col" class="num">${shortMonth(yearAgo)} sales</th>${showChange ? '<th scope="col" class="num">Change</th>' : ''}</tr></thead>
          <tbody>${merged.slice(0, 15).map(x => `<tr><td>${escapeHtml(x.name)}</td><td class="num">${x.now.qty}</td><td class="num">${x.was.qty}</td><td class="num">${dollars(x.now.cents)}</td><td class="num">${dollars(x.was.cents)}</td>${showChange ? `<td class="num">${x.was.cents > 0 ? changeCell(x.now.cents, x.was.cents) : 'new'}</td>` : ''}</tr>`).join('') || `<tr><td colspan="${showChange ? 6 : 5}">No sales in either month.</td></tr>`}</tbody>
        </table></div>
        <p class="tr-note">${merged.length > 15 ? `Top 15 of ${merged.length} products. ` : ''}${running ? `${monthName(p.month)} so far, next to all of ${monthName(yearAgo)}.` : partial ? '' : 'Full months.'}</p>
      </section>
    </div>`;
}
