/**
 * Google Analytics 4 for the admin Traffic tab (GET /api/admin/analytics).
 * Reads a service-account key from SSM, signs the token request itself (RS256,
 * no Google SDK), runs GA4 Data API reports and adds order counts from DynamoDB.
 * Results are cached in memory so the tab can reload freely.
 */

import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { createSign } from 'crypto';

const KEY_PARAM = process.env.GA4_KEY_PARAM || '/knead-bake/ga4-service-account';
const PROPERTY_ID = process.env.GA4_PROPERTY_ID || '';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DATA_API = 'https://analyticsdata.googleapis.com/v1beta';
const SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
const TZ = 'America/Chicago';
const RANGES = { '7d': 7, '30d': 30, '90d': 90 };
const REPORT_TTL_MS = 10 * 60 * 1000;
const REALTIME_TTL_MS = 60 * 1000;
const MIN_REFRESH_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 6000;
// Order statuses that don't count as placed (the scheduler's inactive set).
const INACTIVE_STATUSES = new Set(['CANCELLED', 'REJECTED']);

const ssm = new SSMClient({});
let keyCache = null;
let tokenCache = null;
const cache = new Map(); // cache key -> { at, data }

// A setup problem the owner can fix (missing key, no access, API off). Shown in the tab.
class SetupError extends Error {}

function base64url(input) {
  return Buffer.from(input).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function loadKey() {
  if (keyCache) return keyCache;
  let raw;
  try {
    const result = await ssm.send(new GetParameterCommand({ Name: KEY_PARAM, WithDecryption: true }));
    raw = result.Parameter?.Value;
  } catch (err) {
    if (err.name === 'ParameterNotFound') {
      throw new SetupError(`The Google Analytics key isn't in AWS yet (Parameter Store: ${KEY_PARAM}).`);
    }
    throw err;
  }
  let key;
  try {
    key = JSON.parse(raw || '');
  } catch {
    throw new SetupError(`The value in ${KEY_PARAM} isn't a Google service-account JSON key.`);
  }
  if (!key.client_email || !key.private_key) {
    throw new SetupError(`The key in ${KEY_PARAM} is missing client_email or private_key.`);
  }
  keyCache = { client_email: key.client_email, private_key: key.private_key };
  return keyCache;
}

export function signServiceAccountJwt(key, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(JSON.stringify({
    iss: key.client_email,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  }));
  const unsigned = `${header}.${claims}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(key.private_key);
  return `${unsigned}.${base64url(signature)}`;
}

async function getAccessToken() {
  if (tokenCache && tokenCache.expiresAt - 60_000 > Date.now()) return tokenCache.token;
  const key = await loadKey();
  let assertion;
  try {
    assertion = signServiceAccountJwt(key);
  } catch {
    throw new SetupError(`The private key in ${KEY_PARAM} couldn't be read.`);
  }
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new SetupError(`Google refused the service-account key (${data.error_description || data.error || res.status}).`);
  }
  tokenCache = { token: data.access_token, expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
  return tokenCache.token;
}

async function dataApi(method, body) {
  const token = await getAccessToken();
  const res = await fetch(`${DATA_API}/properties/${PROPERTY_ID}:${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;

  const message = data.error?.message || `HTTP ${res.status}`;
  if (res.status === 403 && /has not been used|is disabled|SERVICE_DISABLED/i.test(message + JSON.stringify(data.error?.details || ''))) {
    throw new SetupError('Turn on the Google Analytics Data API in Google Cloud (APIs & Services).');
  }
  if (res.status === 403) {
    throw new SetupError(`The service account can't read property ${PROPERTY_ID}. Add it as a Viewer in Google Analytics (Admin, Property access management).`);
  }
  if (res.status === 401) tokenCache = null;
  throw new Error(`Google Analytics error: ${message}`);
}

// ── Report shaping ──

const num = (v) => Number(v) || 0;

function rowsOf(report) {
  return (report?.rows || []).map(row => ({
    dims: (row.dimensionValues || []).map(d => d.value),
    values: (row.metricValues || []).map(m => num(m.value)),
  }));
}

export function sourceLabel(source) {
  const s = String(source || '').toLowerCase();
  if (!s || s === '(direct)' || s === '(not set)') return 'Direct';
  if (s.includes('instagram') || s === 'ig') return 'Instagram';
  if (s.includes('facebook') || s === 'fb' || s.endsWith('fb.com')) return 'Facebook';
  if (s.includes('google')) return 'Google';
  if (s.includes('bing') || s.includes('yahoo') || s.includes('duckduckgo')) return 'Other search';
  if (s === 'newsletter') return 'Email newsletter';
  if (s.includes('tiktok')) return 'TikTok';
  if (s.includes('nextdoor')) return 'Nextdoor';
  if (s.includes('chatgpt') || s.includes('openai')) return 'ChatGPT';
  return String(source);
}

export function groupSources(rows, top = 6) {
  const totals = new Map();
  for (const { dims, values } of rows) {
    const label = sourceLabel(dims[0]);
    const entry = totals.get(label) || { name: label, sessions: 0, engaged: 0 };
    entry.sessions += values[0];
    entry.engaged += values[1] || 0;
    totals.set(label, entry);
  }
  const sorted = [...totals.values()].sort((a, b) => b.sessions - a.sessions);
  if (sorted.length <= top) return sorted;
  const other = { name: 'Other', sessions: 0, engaged: 0 };
  for (const s of sorted.slice(top - 1)) {
    other.sessions += s.sessions;
    other.engaged += s.engaged;
  }
  return [...sorted.slice(0, top - 1), other];
}

function centralYmd(date) {
  return date.toLocaleDateString('en-CA', { timeZone: TZ });
}

function addDaysYmd(ymd, days) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function datesBetween(startYmd, endYmd) {
  const dates = [];
  for (let d = startYmd; d <= endYmd; d = addDaysYmd(d, 1)) dates.push(d);
  return dates;
}

// Rows keyed by GA4's date dimension (YYYYMMDD) as one number per date. GA4 leaves out empty days, so fill with 0.
export function dailyValues(rows, dates, metric = 0) {
  const byDate = new Map();
  for (const { dims, values } of rows) byDate.set(dims[0], (byDate.get(dims[0]) || 0) + (values[metric] || 0));
  return dates.map(d => byDate.get(d.replace(/-/g, '')) || 0);
}

// Sessions as [weekday 0=Sunday][3-hour block 0=midnight].
export function weekGrid(rows) {
  const grid = Array.from({ length: 7 }, () => Array(8).fill(0));
  for (const { dims, values } of rows) {
    const day = Number(dims[0]);
    const block = Math.floor(Number(dims[1]) / 3);
    if (grid[day]?.[block] !== undefined) grid[day][block] += values[0];
  }
  return grid;
}

// Orders placed per Central-time day, as a Map of YYYY-MM-DD to count, whatever their pickup date.
// Cancelled and rejected orders are left out.
async function ordersPlacedByDay(startYmd, endYmd, scanOrdersCreated) {
  // createdAt is UTC, so scan a day either side and keep the exact Central-time days here.
  const orders = await scanOrdersCreated(addDaysYmd(startYmd, -1), addDaysYmd(endYmd, 2));
  const byDay = new Map();
  for (const order of orders) {
    if (!order.createdAt || INACTIVE_STATUSES.has(String(order.status || '').toUpperCase())) continue;
    const placed = centralYmd(new Date(order.createdAt));
    if (placed >= startYmd && placed <= endYmd) byDay.set(placed, (byDay.get(placed) || 0) + 1);
  }
  return byDay;
}

async function realtimeUsers() {
  const data = await dataApi('runRealtimeReport', { metrics: [{ name: 'activeUsers' }] });
  return num(data.rows?.[0]?.metricValues?.[0]?.value);
}

async function buildReport(days, scanOrdersCreated) {
  const current = { startDate: `${days - 1}daysAgo`, endDate: 'today' };
  const previous = { startDate: `${days * 2 - 1}daysAgo`, endDate: `${days}daysAgo` };
  const byMetricDesc = (name) => [{ metric: { metricName: name }, desc: true }];
  const pathFilter = (...prefixes) => {
    const filters = prefixes.map(value => ({ filter: { fieldName: 'pagePath', stringFilter: { matchType: 'BEGINS_WITH', value } } }));
    return filters.length === 1 ? filters[0] : { orGroup: { expressions: filters } };
  };

  // The owners' own admin visits would swamp the page numbers.
  const notAdmin = (fieldName) => ({ notExpression: { filter: { fieldName, stringFilter: { matchType: 'BEGINS_WITH', value: '/admin' } } } });

  const endYmd = centralYmd(new Date());
  const startYmd = addDaysYmd(endYmd, -(days - 1));

  const dates = datesBetween(startYmd, endYmd);
  // Traffic follows the Saturday market, so charts compare with a whole number of weeks earlier.
  const compareWeeks = Math.ceil(days / 7);
  const compareDates = dates.map(d => addDaysYmd(d, -7 * compareWeeks));
  const daily = { startDate: startYmd, endDate: endYmd };
  // Whole weeks only, so every weekday is counted the same number of times.
  const gridWeeks = Math.floor(days / 7);

  await getAccessToken(); // once, before the parallel calls
  const [first, second, charts, live, ordersByDay] = await Promise.all([
    dataApi('batchRunReports', {
      requests: [
        { dateRanges: [current, previous], metrics: [{ name: 'activeUsers' }, { name: 'sessions' }, { name: 'newUsers' }, { name: 'screenPageViews' }, { name: 'engagedSessions' }, { name: 'averageSessionDuration' }] },
        { dateRanges: [current], dimensions: [{ name: 'deviceCategory' }], metrics: [{ name: 'activeUsers' }] },
        { dateRanges: [current], dimensions: [{ name: 'sessionSource' }], metrics: [{ name: 'sessions' }, { name: 'engagedSessions' }], orderBys: byMetricDesc('sessions'), limit: 50 },
        { dateRanges: [current], dimensions: [{ name: 'city' }, { name: 'region' }], metrics: [{ name: 'activeUsers' }], orderBys: byMetricDesc('activeUsers'), limit: 40 },
        { dateRanges: [current], dimensions: [{ name: 'pagePath' }], dimensionFilter: notAdmin('pagePath'), metrics: [{ name: 'screenPageViews' }, { name: 'activeUsers' }, { name: 'userEngagementDuration' }], orderBys: byMetricDesc('screenPageViews'), limit: 10 },
      ],
    }),
    dataApi('batchRunReports', {
      requests: [
        { dateRanges: [current], metrics: [{ name: 'activeUsers' }], dimensionFilter: pathFilter('/menu') },
        { dateRanges: [current], metrics: [{ name: 'activeUsers' }], dimensionFilter: pathFilter('/preorder', '/special-preorder') }, // both order pages: orders count both
        { dateRanges: [current], dimensions: [{ name: 'dayOfWeekName' }, { name: 'hour' }], metrics: [{ name: 'sessions' }], orderBys: byMetricDesc('sessions'), limit: 1 },
        { dateRanges: [current], dimensions: [{ name: 'landingPage' }], dimensionFilter: notAdmin('landingPage'), metrics: [{ name: 'sessions' }, { name: 'engagedSessions' }], orderBys: byMetricDesc('sessions'), limit: 10 },
      ],
    }),
    // Charts are extra: if this batch fails, the rest of the tab still loads.
    dataApi('batchRunReports', {
      requests: [
        { dateRanges: [{ startDate: compareDates[0], endDate: endYmd }], dimensions: [{ name: 'date' }], metrics: [{ name: 'activeUsers' }, { name: 'screenPageViews' }], dimensionFilter: notAdmin('pagePath'), limit: 400 },
        { dateRanges: [daily], dimensions: [{ name: 'date' }], metrics: [{ name: 'activeUsers' }], dimensionFilter: pathFilter('/preorder', '/special-preorder'), limit: 400 },
        { dateRanges: [daily], dimensions: [{ name: 'date' }, { name: 'sessionSource' }], metrics: [{ name: 'sessions' }], limit: 10000 },
        { dateRanges: [{ startDate: addDaysYmd(endYmd, -(gridWeeks * 7 - 1)), endDate: endYmd }], dimensions: [{ name: 'dayOfWeek' }, { name: 'hour' }], metrics: [{ name: 'sessions' }], limit: 168 },
        { dateRanges: [current], dimensions: [{ name: 'newVsReturning' }], metrics: [{ name: 'activeUsers' }] },
      ],
    }).catch((err) => {
      console.error('Analytics charts failed:', err);
      return null;
    }),
    realtimeUsers(),
    ordersPlacedByDay(startYmd, endYmd, scanOrdersCreated),
  ]);

  const [totalsR, devicesR, sourcesR, citiesR, pagesR] = first.reports || [];
  const [menuR, preorderR, busiestR, landingR] = second.reports || [];
  const orders = [...ordersByDay.values()].reduce((sum, n) => sum + n, 0);
  const totalsRows = rowsOf(totalsR);
  // With two date ranges GA4 appends a dateRange dimension: date_range_0 (current), date_range_1 (previous).
  const pick = (name) => totalsRows.find(r => r.dims[r.dims.length - 1] === name)?.values || [0, 0, 0, 0, 0, 0];
  const [users, sessions, newUsers, pageViews, engagedSessions, avgSessionSeconds] = pick('date_range_0');
  const [prevUsers, prevSessions] = pick('date_range_1');
  const busiest = rowsOf(busiestR)[0];
  const sources = groupSources(rowsOf(sourcesR));

  let chartData = {};
  if (charts) {
    const [dailyR, preorderDailyR, sourceDailyR, gridR, returningR] = (charts.reports || []).map(rowsOf);
    const usersOfType = (type) => returningR.find(r => r.dims[0] === type)?.values[0] || 0;
    chartData = {
      daily: {
        dates,
        visitors: dailyValues(dailyR, dates, 0),
        pageViews: dailyValues(dailyR, dates, 1),
        preorderVisitors: dailyValues(preorderDailyR, dates),
        orders: dates.map(d => ordersByDay.get(d) || 0),
        sources: sources.filter(s => s.name !== 'Other').slice(0, 4).map(({ name }) => ({
          name,
          sessions: dailyValues(sourceDailyR.filter(r => sourceLabel(r.dims[1]) === name), dates),
        })),
        compare: {
          weeks: compareWeeks,
          dates: compareDates,
          visitors: dailyValues(dailyR, compareDates, 0),
          pageViews: dailyValues(dailyR, compareDates, 1),
        },
      },
      weekGrid: { weeks: gridWeeks, sessions: weekGrid(gridR) },
      returning: { new: usersOfType('new'), returning: usersOfType('returning') },
    };
  }

  return {
    connected: true,
    propertyId: PROPERTY_ID,
    days,
    startDate: startYmd,
    endDate: endYmd,
    updatedAt: new Date().toISOString(),
    realtime: { activeUsers: live },
    totals: { users, sessions, newUsers, pageViews, engagedSessions, avgSessionSeconds, prevUsers, prevSessions },
    orders: { count: orders },
    funnel: [
      { step: 'Visited the site', users },
      { step: 'Viewed the menu', users: rowsOf(menuR)[0]?.values[0] || 0 },
      { step: 'Opened a preorder page', users: rowsOf(preorderR)[0]?.values[0] || 0 },
      { step: 'Placed a preorder', users: orders },
    ],
    devices: rowsOf(devicesR).map(r => ({ name: r.dims[0], users: r.values[0] })).sort((a, b) => b.users - a.users),
    sources,
    cities: rowsOf(citiesR)
      .filter(r => r.dims[0] && r.dims[0] !== '(not set)')
      .map(r => ({ city: r.dims[0], region: r.dims[1], users: r.values[0] })),
    pages: rowsOf(pagesR).map(r => ({ path: r.dims[0], views: r.values[0], users: r.values[1], seconds: r.values[1] ? r.values[2] / r.values[1] : 0 })),
    landingPages: rowsOf(landingR)
      .filter(r => r.dims[0] !== '(not set)')
      .map(r => ({ path: r.dims[0], sessions: r.values[0], engaged: r.values[1] })),
    ...chartData,
    busiest: busiest ? { day: busiest.dims[0], hour: num(busiest.dims[1]), sessions: busiest.values[0] } : null,
  };
}

async function cached(key, ttl, refresh, build) {
  const hit = cache.get(key);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (hit && (age < (refresh ? MIN_REFRESH_MS : ttl))) return hit.data;
  const data = await build();
  cache.set(key, { at: Date.now(), data });
  return data;
}

/**
 * GET /api/admin/analytics?range=7d|30d|90d[&refresh=1]  or  ?view=realtime
 * Setup problems come back as 200 { connected: false, problem } so the tab can explain them.
 */
export async function getAnalytics(query = {}, { response, scanOrdersCreated }) {
  if (!PROPERTY_ID) {
    return response(200, { connected: false, problem: 'GA4_PROPERTY_ID is not set on the admin function.' });
  }
  const refresh = query.refresh === '1';
  try {
    if (query.view === 'realtime') {
      const data = await cached('realtime', REALTIME_TTL_MS, refresh, async () => ({
        connected: true, realtime: { activeUsers: await realtimeUsers() }, updatedAt: new Date().toISOString(),
      }));
      return response(200, data);
    }
    const range = RANGES[query.range] ? query.range : '30d';
    const data = await cached(`report:${range}`, REPORT_TTL_MS, refresh, () => buildReport(RANGES[range], scanOrdersCreated));
    return response(200, data);
  } catch (err) {
    if (err instanceof SetupError) {
      return response(200, { connected: false, problem: err.message });
    }
    console.error('Analytics failed:', err);
    return response(502, { message: err.name === 'TimeoutError' ? 'Google Analytics took too long to answer. Try again.' : (err.message || 'Analytics failed.') });
  }
}
