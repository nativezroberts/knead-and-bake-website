/**
 * Traffic tab: Google Analytics numbers for the admin page, from GET /api/admin/analytics.
 * Visitors, funnel to a placed preorder, sources, towns on a schematic map, and top pages.
 */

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

function shortDate(ymd) {
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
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
        ? `${fmt(orders)} orders, but Google Analytics only saw ${fmt(preorderViewers)} people open the preorder page. It misses some visits (ad blockers, privacy settings), so treat these steps as a rough guide.`
        : `<strong>${pctText(orders, preorderViewers)}</strong> conversion on the preorder page: ${fmt(orders)} orders from ${fmt(preorderViewers)} visitors. Orders come from your order records; the other steps from Google Analytics.`;

    $('tr-sub').textContent = `Last ${d.days} days · ${shortDate(d.startDate)} to ${shortDate(d.endDate)}`;
    body.innerHTML = `
      <p class="tr-note"><span class="tr-live" aria-hidden="true"></span>Connected to Google Analytics · updated ${escapeHtml(minutesAgo(d.updatedAt))}</p>
      <div class="tr-kpis">
        ${kpi('Visitors', fmt(visitors), change.text, change.cls)}
        ${kpi('Sessions', fmt(totals.sessions), `${visitors ? (totals.sessions / visitors).toFixed(1) : '0'} per visitor`)}
        ${kpi('Preorder conversion', pctText(orders, visitors, 1), `${fmt(orders)} orders ÷ ${fmt(visitors)} visitors`)}
        ${kpi('On phones', deviceShare('mobile'), `${deviceShare('desktop')} computer, ${deviceShare('tablet')} tablet`)}
        ${kpi('On site now', fmt(d.realtime?.activeUsers || 0), 'in the last 30 minutes')}
        ${kpi('Busiest time', d.busiest ? `${d.busiest.day.slice(0, 3)} ${hourLabel(d.busiest.hour)}` : 'None yet', 'most sessions in one hour')}
      </div>
      <div class="tr-grid">
        <section class="tr-card tr-card--wide" aria-labelledby="tr-funnel">
          <h3 id="tr-funnel">From visit to preorder</h3>
          ${funnel.map((f, i) => barRow(f.step, `<strong>${fmt(f.users)}</strong> <span class="cc-muted">${i ? `${pctText(f.users, visitors, 1)} of visitors` : '100%'}</span>`, pct(f.users, visitors), i === funnel.length - 1)).join('')}
          ${callout ? `<p class="tr-callout">${callout}</p>` : ''}
        </section>
        <section class="tr-card" aria-labelledby="tr-sources">
          <h3 id="tr-sources">Where visits come from</h3>
          ${sources.length ? sources.map(s => barRow(s.name, `<strong>${pctText(s.sessions, totalSessions)}</strong> <span class="cc-muted">${fmt(s.sessions)} sessions</span>`, pct(s.sessions, totalSessions))).join('') : '<p class="cc-empty">No visits yet.</p>'}
        </section>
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
            <tbody>
              ${pages.map(p => `<tr><td>${escapeHtml(pageName(p.path))}</td><td class="num">${fmt(p.views)} views</td></tr>`).join('') || '<tr><td>No page views yet.</td></tr>'}
            </tbody>
          </table>
        </section>
      </div>`;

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
