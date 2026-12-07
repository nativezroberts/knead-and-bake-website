/**
 * Traffic tab: Google Analytics numbers for the admin page, from GET /api/admin/analytics.
 * Daily line charts, funnel to a placed preorder, sources, busy times, towns on a schematic map, and pages.
 */

import { lineChart, formatDay } from './traffic-charts.js';

// Checked for color-blind separation and contrast on the card background.
const GREEN = '#1B7A4B';
const GOLD = '#B88516';
const GRAY = '#A89F8D';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const TIME_BLOCKS = ['12a', '3a', '6a', '9a', '12p', '3p', '6p', '9p'];

const NEW_BRAUNFELS = [29.703, -98.1245];
const MAP_RADIUS_MI = 60;
const RINGS_MI = [10, 25, 50];
// GA4 reports city names only, so the map places these towns (Texas) by lookup.
const PLACES = {
  'New Braunfels': [29.703, -98.1245], 'San Antonio': [29.4241, -98.4936], 'San Marcos': [29.8833, -97.9414],
  Seguin: [29.5688, -97.9647], Austin: [30.2672, -97.7431], 'Canyon Lake': [29.8752, -98.2625],
  Schertz: [29.5522, -98.2697], Cibolo: [29.5616, -98.2269], Converse: [29.518, -98.3161],
  'Universal City': [29.548, -98.2911], 'Live Oak': [29.5652, -98.3364], Selma: [29.5844, -98.3053],
  'Garden Ridge': [29.6347, -98.3053], Kyle: [29.9891, -97.8772], Buda: [30.0852, -97.8403],
  Wimberley: [29.9974, -98.0986], Boerne: [29.7947, -98.732], Bulverde: [29.7438, -98.4531],
  'Spring Branch': [29.8605, -98.3881], Lockhart: [29.8849, -97.67], Luling: [29.6805, -97.6475],
  Marion: [29.5713, -98.1403], McQueeney: [29.5919, -98.0447], Helotes: [29.578, -98.6897],
  'Leon Valley': [29.4952, -98.6181], Windcrest: [29.5155, -98.3803], Kirby: [29.4636, -98.3858],
  'La Vernia': [29.3561, -98.1153], Floresville: [29.1336, -98.1561], 'Dripping Springs': [30.1902, -98.0867],
  Pflugerville: [30.4394, -97.62], 'Round Rock': [30.5083, -97.6789], 'Cedar Park': [30.5052, -97.8203],
  Gonzales: [29.5016, -97.4525],
};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const fmt = (n) => (Number(n) || 0).toLocaleString('en-US');
const pct = (part, whole) => (whole ? (part / whole) * 100 : 0);
const pctText = (part, whole, digits = 0) => `${pct(part, whole).toFixed(digits)}%`;

function changeNote(now, before, days) {
  if (!before) return { text: `no data for the ${days} days before`, cls: '' };
  const change = Math.round(pct(now - before, before));
  return { text: `${change >= 0 ? '+' : ''}${change}% vs the ${days} days before`, cls: change >= 0 ? 'tr-up' : 'tr-down' };
}

function hourLabel(hour) {
  const h = Number(hour) || 0;
  return `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
}

function duration(seconds) {
  const s = Math.round(Number(seconds) || 0);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function minutesAgo(iso) {
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return mins < 1 ? 'just now' : `${mins} min ago`;
}

function pageName(path) {
  const clean = String(path || '').replace(/^\//, '').replace(/\.html$/, '').replace(/[-_]/g, ' ');
  return clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : 'Home';
}

// Miles east and north of New Braunfels.
function milesFromMarket([lat, lon]) {
  const [lat0, lon0] = NEW_BRAUNFELS;
  return [(lon - lon0) * Math.cos((lat0 * Math.PI) / 180) * 69.17, (lat - lat0) * 69.0];
}

export function placeTowns(cities, mapPx = 480) {
  const plotted = [];
  let elsewhere = 0;
  for (const c of cities) {
    const coords = c.region === 'Texas' ? PLACES[c.city] : null;
    const [east, north] = coords ? milesFromMarket(coords) : [0, 0];
    if (!coords || Math.hypot(east, north) > MAP_RADIUS_MI - 2) {
      elsewhere += c.users;
      continue;
    }
    plotted.push({
      ...c,
      x: 50 + (east / (2 * MAP_RADIUS_MI)) * 100,
      y: 50 - (north / (2 * MAP_RADIUS_MI)) * 100,
    });
  }
  const max = Math.max(1, ...plotted.map(p => p.users));
  const scale = Math.min(1, mapPx / 480); // smaller dots on a phone-width map
  const toPct = (px) => (px / mapPx) * 100;
  plotted.forEach((p) => { p.size = Math.round((12 + 44 * Math.sqrt(p.users / max)) * Math.max(0.7, scale)); });

  // Label the biggest towns. A label may not cover another town's dot or another label.
  const box = (left, width, y, halfHeight) => ({ left, right: left + width, top: y - halfHeight, bottom: y + halfHeight });
  const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  const dots = plotted.map(p => ({ p, ...box(p.x - toPct(p.size / 2), toPct(p.size), p.y, toPct(p.size / 2)) }));
  const labels = [];
  for (const p of [...plotted].sort((a, b) => b.users - a.users).slice(0, mapPx < 360 ? 5 : 7)) {
    const width = toPct(p.city.length * 7.2 + 4); // ~7 px per character at 11 px bold
    const gap = toPct(p.size / 2 + 4);
    for (const side of p.x > 62 ? ['left', 'right'] : ['right', 'left']) {
      const left = side === 'right' ? p.x + gap : p.x - gap - width;
      const candidate = box(left, width, p.y, toPct(8));
      const clash = labels.some(b => overlaps(candidate, b)) || dots.some(d => d.p !== p && overlaps(candidate, d));
      if (!clash && left > 1 && left + width < 99) {
        labels.push(candidate);
        p.label = { side, at: side === 'right' ? left : p.x - gap };
        break;
      }
    }
  }
  return { plotted, elsewhere };
}

export function createTrafficView({ authFetch, apiBase }) {
  const state = { range: '30d', data: null };
  let chartCleanups = [];
  let latest = 0; // id of the newest load; older responses are dropped
  const $ = (id) => document.getElementById(id);

  function kpi(label, value, note, cls = '') {
    return `
      <div class="cc-stat">
        <span class="cc-stat__label">${escapeHtml(label)}</span>
        <span class="cc-stat__value">${escapeHtml(value)}</span>
        <span class="cc-stat__note ${cls}">${escapeHtml(note)}</span>
      </div>`;
  }

  function barRow(label, valueText, width, gold = false) {
    return `
      <div class="tr-bar-row">
        <div class="tr-bar-row__top"><span>${escapeHtml(label)}</span><span>${valueText}</span></div>
        <div class="tr-bar${gold ? ' tr-bar--gold' : ''}" aria-hidden="true"><span style="width:${Math.min(100, width).toFixed(1)}%"></span></div>
      </div>`;
  }

  function mapInner(cities, mapPx) {
    const { plotted, elsewhere } = placeTowns(cities, mapPx);
    const rings = RINGS_MI.map(mi => `
      <span class="tr-ring" style="width:${((mi / MAP_RADIUS_MI) * 100).toFixed(1)}%"></span>
      <span class="tr-ring-label" style="left:${(50 - (mi / (2 * MAP_RADIUS_MI)) * 100).toFixed(1)}%">${mi} mi</span>`).join('');
    const dots = plotted.map(p => `
      <span class="tr-dot" style="left:${p.x.toFixed(1)}%;top:${p.y.toFixed(1)}%;width:${p.size}px;height:${p.size}px"></span>`).join('');
    const labels = plotted.filter(p => p.label).map(p => `
      <span class="tr-place${p.label.side === 'left' ? ' tr-place--left' : ''}" style="left:${p.label.at.toFixed(1)}%;top:${p.y.toFixed(1)}%">${escapeHtml(p.city)}</span>`).join('');
    const top = [...plotted].sort((a, b) => b.users - a.users).slice(0, 3).map(p => `${p.city} ${fmt(p.users)}`).join(', ');
    return { inner: `${rings}${dots}<span class="tr-home" title="New Braunfels"></span>${labels}`, top, elsewhere };
  }

  function legend(items) {
    return `<p class="tr-legend">${items.map(([color, name]) => `<span><span class="tr-key" style="background:${color}"></span>${escapeHtml(name)}</span>`).join('')}</p>`;
  }

  function weeksAgo(weeks) {
    return weeks === 1 ? 'a week earlier' : `${weeks} weeks earlier`;
  }

  function trendCards(daily) {
    if (!daily) return '<p class="tr-callout tr-gap">The daily charts didn’t load. Refresh in a minute to try again.</p>';
    const compare = legend([[GREEN, 'This period'], [GRAY, `Same weekdays, ${weeksAgo(daily.compare.weeks)}`]]);
    return `
      <section class="tr-card tr-gap" aria-labelledby="tr-daily">
        <h3 id="tr-daily">Visitors per day</h3>
        ${compare}
        <div data-tr-chart="visitors"></div>
      </section>
      <div class="tr-grid">
        <section class="tr-card" aria-labelledby="tr-preorders-daily">
          <h3 id="tr-preorders-daily">Preorder interest per day</h3>
          ${legend([[GREEN, 'Opened a preorder page'], [GOLD, 'Orders placed']])}
          <div data-tr-chart="preorders"></div>
        </section>
        <section class="tr-card" aria-labelledby="tr-views-daily">
          <h3 id="tr-views-daily">Page views per day</h3>
          ${compare}
          <div data-tr-chart="pageViews"></div>
        </section>
      </div>
      ${daily.sources.length ? `
      <section class="tr-card tr-gap" aria-labelledby="tr-sources-daily">
        <h3 id="tr-sources-daily">Sessions per day by source</h3>
        <div class="tr-multiples">
          ${daily.sources.map((s, i) => `<div><p class="tr-multiple-title"><strong>${escapeHtml(s.name)}</strong> <span class="cc-muted">busiest day ${fmt(Math.max(...s.sessions))}</span></p><div data-tr-chart="source-${i}"></div></div>`).join('')}
        </div>
        <p class="tr-note">Each chart has its own scale. A jump that lasts one day usually follows a post or an email.</p>
      </section>` : ''}`;
  }

  function mountCharts(daily) {
    chartCleanups.forEach(stop => stop());
    chartCleanups = [];
    if (!daily) return;
    const { dates, compare } = daily;
    const mount = (key, options) => {
      const host = $('tr-body').querySelector(`[data-tr-chart="${key}"]`);
      if (host) chartCleanups.push(lineChart(host, { dates, ...options }));
    };
    const withEarlier = (key) => [
      { name: 'This period', color: GREEN, values: daily[key], dates },
      { name: 'Earlier', color: GRAY, values: compare[key], dates: compare.dates, muted: true },
    ];
    mount('visitors', { label: 'Visitors per day', height: 240, series: withEarlier('visitors') });
    mount('pageViews', { label: 'Page views per day', series: withEarlier('pageViews') });
    mount('preorders', {
      label: 'Preorder page visitors and orders per day',
      series: [
        { name: 'opened a preorder page', color: GREEN, values: daily.preorderVisitors },
        { name: 'orders placed', color: GOLD, values: daily.orders },
      ],
    });
    daily.sources.forEach((s, i) => mount(`source-${i}`, {
      label: `Sessions per day from ${s.name}`, height: 130, series: [{ name: 'sessions', color: GREEN, values: s.sessions }],
    }));
  }

  function weekGridCard(grid) {
    if (!grid) return '';
    const max = Math.max(1, ...grid.sessions.flat());
    const cell = (v) => {
      const strength = v / max;
      return `<td style="background:rgba(16,84,51,${(0.04 + 0.86 * strength).toFixed(2)});color:${strength > 0.72 ? '#FFFDF9' : 'inherit'}">${fmt(v)}</td>`;
    };
    return `
      <section class="tr-card tr-card--wide" aria-labelledby="tr-week">
        <h3 id="tr-week">When people visit</h3>
        <table class="tr-week">
          <thead><tr><td></td>${TIME_BLOCKS.map(t => `<th scope="col">${t}</th>`).join('')}</tr></thead>
          <tbody>${grid.sessions.map((row, day) => `<tr><th scope="row">${WEEKDAYS[day]}</th>${row.map(cell).join('')}</tr>`).join('')}</tbody>
        </table>
        <p class="tr-note">Sessions in each 3-hour block over the last ${grid.weeks === 1 ? '7 days' : `${grid.weeks} weeks`}. Darker is busier. A big overnight number is usually bots or email scanners, not customers.</p>
      </section>`;
  }

  function landingCard(landingPages) {
    if (!landingPages) return '';
    return `
      <section class="tr-card" aria-labelledby="tr-landing">
        <h3 id="tr-landing">First page people see</h3>
        <table class="tr-table">
          <thead><tr><th scope="col">Page</th><th scope="col" class="num">Sessions</th><th scope="col" class="num">Engaged</th></tr></thead>
          <tbody>${landingPages.map(p => `<tr><td>${escapeHtml(pageName(p.path))}</td><td class="num">${fmt(p.sessions)}</td><td class="num">${pctText(p.engaged, p.sessions)}</td></tr>`).join('') || '<tr><td colspan="3">No visits yet.</td></tr>'}</tbody>
        </table>
      </section>`;
  }

  function dailyTable(daily) {
    if (!daily) return '';
    const rows = daily.dates.map((date, i) => `<tr><th scope="row">${escapeHtml(formatDay(date, true))}</th>${
      [daily.visitors, daily.compare.visitors, daily.pageViews, daily.compare.pageViews, daily.preorderVisitors, daily.orders, ...daily.sources.map(s => s.sessions)]
        .map(values => `<td class="num">${fmt(values[i])}</td>`).join('')}</tr>`);
    const ago = `${daily.compare.weeks} wk earlier`;
    return `
      <details class="tr-card tr-gap tr-daily">
        <summary>Daily numbers as a table</summary>
        <div class="tr-scroll" tabindex="0" role="region" aria-label="Daily numbers">
          <table class="tr-table">
            <thead><tr>${['Day', 'Visitors', ago, 'Page views', ago, 'Preorder page', 'Orders', ...daily.sources.map(s => s.name)]
              .map((h, i) => `<th scope="col"${i ? ' class="num"' : ''}>${escapeHtml(h)}</th>`).join('')}</tr></thead>
            <tbody>${rows.reverse().join('')}</tbody>
          </table>
        </div>
      </details>`;
  }

  function renderProblem(d) {
    if (d.notDeployed) {
      $('tr-body').innerHTML = `
        <div class="tr-problem" role="status">
          <strong>Traffic isn't switched on yet</strong>
          <span>The Traffic backend isn't deployed yet. Run the infra deploy, then refresh.</span>
        </div>`;
      return;
    }
    $('tr-body').innerHTML = `
      <div class="tr-problem" role="status">
        <strong>Google Analytics isn't connected yet</strong>
        <span>${escapeHtml(d.problem || 'Unknown problem.')}</span>
        <ol>
          <li>The <code>kb-dashboard</code> service account is a Viewer on the KneadandBakeTX property.</li>
          <li>The Google Analytics Data API is enabled in the Google Cloud project.</li>
          <li>The key is in AWS Parameter Store at <code>/knead-bake/ga4-service-account</code>.</li>
        </ol>
      </div>`;
  }

  function render() {
    const d = state.data;
    const body = $('tr-body');
    if (!body || !d) return;
    if (!d.connected) {
      mountCharts(null);
      renderProblem(d);
      return;
    }

    const { totals, funnel, sources, devices, cities, pages } = d;
    const visitors = totals.users;
    const orders = d.orders?.count || 0;
    const change = changeNote(visitors, totals.prevUsers, d.days);
    const deviceShare = (name) => pctText(devices.find(x => x.name === name)?.users || 0, sum(devices));
    const preorderViewers = funnel[2]?.users || 0;
    const totalSessions = sum(sources, 'sessions');
    const width = body.clientWidth;
    const guessPx = width ? Math.max(200, Math.min(480, width - 48)) : 480;
    const map = mapInner(cities, guessPx);
    // GA misses some visits (ad blockers, privacy settings), so orders can outnumber tracked preorder-page visitors.
    const callout = !preorderViewers ? ''
      : orders > preorderViewers
        ? `${fmt(orders)} orders, but Google Analytics only saw ${fmt(preorderViewers)} people open a preorder page. It misses some visits (ad blockers, privacy settings), so treat these steps as a rough guide.`
        : `<strong>${pctText(orders, preorderViewers)}</strong> conversion on the preorder pages: ${fmt(orders)} orders from ${fmt(preorderViewers)} visitors. Orders come from your order records; the other steps from Google Analytics.`;

    $('tr-sub').textContent = `Last ${d.days} days · ${formatDay(d.startDate)} to ${formatDay(d.endDate)}`;
    body.innerHTML = `
      <p class="tr-note"><span class="tr-live" aria-hidden="true"></span>Connected to Google Analytics · updated ${escapeHtml(minutesAgo(d.updatedAt))}</p>
      <div class="tr-kpis">
        ${kpi('Visitors', fmt(visitors), change.text, change.cls)}
        ${kpi('Sessions', fmt(totals.sessions), `${visitors ? (totals.sessions / visitors).toFixed(1) : '0'} per visitor`)}
        ${kpi('Preorder conversion', pctText(orders, visitors, 1), `${fmt(orders)} orders ÷ ${fmt(visitors)} visitors`)}
        ${kpi('On phones', deviceShare('mobile'), `${deviceShare('desktop')} computer, ${deviceShare('tablet')} tablet`)}
        ${kpi('On site now', fmt(d.realtime?.activeUsers || 0), 'in the last 30 minutes')}
        ${kpi('Returning visitors', d.returning ? pctText(d.returning.returning, d.returning.new + d.returning.returning) : '–', d.returning ? `${fmt(d.returning.returning)} had visited before` : 'not available')}
        ${kpi('Average visit', totals.avgSessionSeconds == null ? '–' : duration(totals.avgSessionSeconds), totals.engagedSessions == null ? 'not available' : `${pctText(totals.engagedSessions, totals.sessions)} of sessions engaged`)}
        ${kpi('Busiest time', d.busiest ? `${d.busiest.day.slice(0, 3)} ${hourLabel(d.busiest.hour)}` : 'None yet', 'most sessions in one hour')}
      </div>
      ${trendCards(d.daily)}
      <div class="tr-grid">
        <section class="tr-card tr-card--wide" aria-labelledby="tr-funnel">
          <h3 id="tr-funnel">From visit to preorder</h3>
          ${funnel.map((f, i) => barRow(f.step, `<strong>${fmt(f.users)}</strong> <span class="cc-muted">${i ? `${pctText(f.users, visitors, 1)} of visitors` : '100%'}</span>`, pct(f.users, visitors), i === funnel.length - 1)).join('')}
          ${callout ? `<p class="tr-callout">${callout}</p>` : ''}
        </section>
        <section class="tr-card" aria-labelledby="tr-sources">
          <h3 id="tr-sources">Where visits come from</h3>
          ${sources.length ? sources.map(s => barRow(s.name, `<strong>${pctText(s.sessions, totalSessions)}</strong> <span class="cc-muted">${fmt(s.sessions)} sessions${s.engaged == null ? '' : `, ${pctText(s.engaged, s.sessions)} engaged`}</span>`, pct(s.sessions, totalSessions))).join('') : '<p class="cc-empty">No visits yet.</p>'}
          <p class="tr-note">Engaged means they stayed 10 seconds or more, or looked at 2 or more pages.</p>
        </section>
      </div>
      <div class="tr-grid">
        ${weekGridCard(d.weekGrid)}
        ${landingCard(d.landingPages)}
      </div>
      <div class="tr-grid">
        <section class="tr-card tr-card--wide" aria-labelledby="tr-towns">
          <h3 id="tr-towns">Visitors by town</h3>
          <div class="tr-map" role="img" aria-label="Visitors by town around New Braunfels, with 10, 25 and 50 mile rings. Most visitors: ${escapeHtml(map.top || 'none yet')}.">${map.inner}</div>
          <p class="tr-note">Approximate, from Google Analytics. Rings at 10, 25 and 50 miles from the market.${map.elsewhere ? ` ${fmt(map.elsewhere)} visitors from farther away or unknown places aren't on the map.` : ''}</p>
        </section>
        <section class="tr-card" aria-label="Town list and top pages">
          <table class="tr-table">
            <thead><tr><th scope="col">Town</th><th scope="col" class="num">Visitors</th><th scope="col" class="num">Share</th></tr></thead>
            <tbody>
              ${cities.slice(0, 10).map(c => `<tr><td>${escapeHtml(c.city)}${c.region && c.region !== 'Texas' ? `, ${escapeHtml(c.region)}` : ''}</td><td class="num">${fmt(c.users)}</td><td class="num">${pctText(c.users, visitors)}</td></tr>`).join('') || '<tr><td colspan="3">No towns yet.</td></tr>'}
            </tbody>
          </table>
          <h3>Top pages</h3>
          <table class="tr-table">
            <thead><tr><th scope="col">Page</th><th scope="col" class="num">Views</th><th scope="col" class="num">Avg time</th></tr></thead>
            <tbody>
              ${pages.map(p => `<tr><td>${escapeHtml(pageName(p.path))}</td><td class="num">${fmt(p.views)}</td><td class="num">${p.seconds == null ? '–' : duration(p.seconds)}</td></tr>`).join('') || '<tr><td colspan="3">No page views yet.</td></tr>'}
            </tbody>
          </table>
        </section>
      </div>
      ${dailyTable(d.daily)}`;
    mountCharts(d.daily);

    // Labels were placed for a guessed map width; place them again if the map came out a different size.
    const mapEl = body.querySelector('.tr-map');
    const actualPx = mapEl?.clientWidth || 0;
    if (actualPx && Math.abs(actualPx - guessPx) > 24) mapEl.innerHTML = mapInner(cities, actualPx).inner;
  }

  function sum(list, key = 'users') {
    return list.reduce((total, x) => total + (Number(x[key]) || 0), 0);
  }

  function renderRanges() {
    document.querySelectorAll('[data-tr-range]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.trRange === state.range));
    });
  }

  async function load({ refresh = false } = {}) {
    const mine = ++latest;
    const status = $('tr-status');
    const error = $('tr-error');
    status.textContent = state.data ? 'Updating…' : 'Loading traffic…';
    status.classList.remove('hidden');
    error.classList.add('hidden');
    renderRanges();
    try {
      let res;
      try {
        res = await authFetch(`${apiBase}/api/admin/analytics?range=${state.range}${refresh ? '&refresh=1' : ''}`);
      } catch (e) {
        // fetch rejects with a TypeError when the network is down or the response is blocked
        throw e instanceof TypeError ? new Error('Couldn’t reach the server. Check your connection, then refresh.') : e;
      }
      const data = await res.json().catch(() => ({}));
      if (mine !== latest) return;
      if (res.status === 404) {
        state.data = { connected: false, notDeployed: true };
      } else if (!res.ok) {
        throw new Error(data.message || 'Could not load traffic.');
      } else {
        state.data = data;
      }
      render();
    } catch (e) {
      if (mine !== latest) return;
      error.textContent = e.message || 'Could not load traffic.';
      error.classList.remove('hidden');
    } finally {
      if (mine === latest) status.classList.add('hidden');
    }
  }

  function init() {
    $('panel-traffic')?.addEventListener('click', (e) => {
      const range = e.target.closest('[data-tr-range]');
      if (range && range.dataset.trRange !== state.range) {
        state.range = range.dataset.trRange;
        load();
        return;
      }
      if (e.target.closest('[data-tr-refresh]')) load({ refresh: true });
    });
  }

  return { init, load };
}
