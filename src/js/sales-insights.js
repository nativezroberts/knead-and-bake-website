/**
 * Analysis behind the Sales tab. Pure functions over the GET /api/admin/sales dataset.
 * Net = gross - discounts - returns, as Square reports them. Average sale = net / number of sales.
 */

const MARKET_DAY_SALES = 10; // a day with this many in-person sales was a market day

const total = (list, pick) => list.reduce((n, x) => n + (pick(x) || 0), 0);

/** Dates with enough in-person sales to be a market. */
export function marketDays(orders) {
  const counts = new Map();
  for (const o of orders) if (o.channel === 'walkup' && o.isSale) counts.set(o.date, (counts.get(o.date) || 0) + 1);
  return new Set([...counts].filter(([, n]) => n >= MARKET_DAY_SALES).map(([date]) => date));
}

/** Every headline number for a list of orders. */
export function measure(orders) {
  const sales = orders.filter(o => o.isSale);
  const days = marketDays(orders);
  const atMarket = orders.filter(o => o.channel === 'walkup' && days.has(o.date));
  const net = total(orders, o => o.cents);
  const discounts = total(orders, o => o.discount);
  const returns = total(orders, o => o.returned);
  const marketNet = total(atMarket, o => o.cents);
  const marketSales = atMarket.filter(o => o.isSale).length;
  return {
    net,
    discounts,
    returns,
    gross: net + discounts + returns,
    cash: total(orders, o => o.cash),
    sales: sales.length,
    items: total(sales, o => o.items),
    average: sales.length ? net / sales.length : 0,
    itemPrice: total(sales, o => o.items) ? net / total(sales, o => o.items) : 0,
    itemsPerSale: sales.length ? total(sales, o => o.items) / sales.length : 0,
    marketDays: days.size,
    marketNet,
    marketSales,
    perMarketDay: days.size ? marketNet / days.size : 0,
  };
}

/**
 * Why net sales changed: market days x sales per market day x average market sale, plus
 * everything sold away from the market. The parts add up to the whole change.
 */
export function explainChange(now, before) {
  if (![now, before].every(m => m.marketDays && m.marketNet > 0)) return null;
  const a = now.marketNet;
  const b = before.marketNet;
  const weight = a === b ? a : (a - b) / Math.log(a / b); // log mean, so the three effects sum exactly
  const effect = (x, y) => weight * Math.log(x / y);
  const perDay = (m) => m.marketSales / m.marketDays;
  const averageAtMarket = (m) => m.marketNet / m.marketSales;
  return {
    change: now.net - before.net,
    parts: [
      { key: 'days', now: now.marketDays, before: before.marketDays, cents: effect(now.marketDays, before.marketDays) },
      { key: 'traffic', now: perDay(now), before: perDay(before), cents: effect(perDay(now), perDay(before)) },
      { key: 'average', now: averageAtMarket(now), before: averageAtMarket(before), cents: effect(averageAtMarket(now), averageAtMarket(before)) },
      { key: 'other', now: now.net - a, before: before.net - b, cents: (now.net - a) - (before.net - b) },
    ],
  };
}

/** Straight-line fit through [x, y] points, or null with fewer than 3. */
export function trendLine(points) {
  const n = points.length;
  if (n < 3) return null;
  const mx = total(points, p => p[0]) / n;
  const my = total(points, p => p[1]) / n;
  const slope = total(points, p => (p[0] - mx) * (p[1] - my)) / total(points, p => (p[0] - mx) ** 2);
  const at = (x) => my + slope * (x - mx);
  const spread = total(points, p => (p[1] - my) ** 2);
  // With few points, or under a fifth of the ups and downs explained by the line, it is noise, not a trend.
  const clear = n >= 8 && spread > 0 && 1 - total(points, p => (p[1] - at(p[0])) ** 2) / spread >= 0.2;
  return { slope, at, clear };
}

/**
 * Up to the last 3 years side by side. months: net per month, null before the first sale and for
 * months that aren't finished. toDate: every measure from Jan 1 through today's date in that year.
 */
export function byYear(orders, dataFrom, today) {
  const years = [...new Set(orders.map(o => o.date.slice(0, 4)))].filter(y => dataFrom <= `${y}-01-01`).sort().slice(-3);
  return years.map((year) => {
    const mine = orders.filter(o => o.date.startsWith(year));
    const first = mine.reduce((min, o) => (o.date < min ? o.date : min), `${year}-12-31`);
    const months = Array.from({ length: 12 }, (_, i) => {
      const key = `${year}-${String(i + 1).padStart(2, '0')}`;
      if (key < first.slice(0, 7) || key >= today.slice(0, 7)) return null;
      return total(mine.filter(o => o.date.startsWith(key)), o => o.cents);
    });
    return { year, first, fullStart: first < `${year}-02-01`, months, toDate: measure(mine.filter(o => o.date.slice(4) <= today.slice(4))) };
  });
}

/** In-person market sales by hour: sales and net per market day, busiest hours only. */
export function byHour(orders) {
  const days = marketDays(orders);
  const hours = new Map();
  for (const o of orders) {
    if (!o.isSale || o.channel !== 'walkup' || !days.has(o.date) || o.hour == null) continue;
    const h = hours.get(o.hour) || { hour: o.hour, sales: 0, cents: 0 };
    h.sales += 1;
    h.cents += o.cents;
    hours.set(o.hour, h);
  }
  const all = total([...hours.values()], h => h.sales);
  return [...hours.values()]
    .filter(h => h.sales >= all * 0.01)
    .sort((x, y) => x.hour - y.hour)
    .map(h => ({ ...h, perDay: h.sales / days.size, centsPerDay: h.cents / days.size, share: h.sales / all }));
}

/** How many items people buy at once, and which products go together. */
export function baskets(orders, productNames = []) {
  const sales = orders.filter(o => o.isSale && o.items > 0);
  const sizes = [['1 item', n => n === 1], ['2 items', n => n === 2], ['3 or more', n => n >= 3]].map(([label, fits]) => {
    const group = sales.filter(o => fits(o.items));
    return { label, sales: group.length, share: sales.length ? group.length / sales.length : 0, average: group.length ? total(group, o => o.cents) / group.length : 0 };
  });
  const pairs = new Map();
  let mixed = 0;
  for (const o of sales) {
    const ids = [...new Set(o.products || [])].sort((x, y) => x - y);
    if (ids.length < 2) continue;
    mixed += 1;
    ids.forEach((a, i) => ids.slice(i + 1).forEach((b) => pairs.set(`${a}|${b}`, (pairs.get(`${a}|${b}`) || 0) + 1)));
  }
  const top = [...pairs].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([key, count]) => {
    const [a, b] = key.split('|').map(Number);
    return { a: productNames[a], b: productNames[b], count, share: count / mixed };
  });
  return { sizes, pairs: top };
}
