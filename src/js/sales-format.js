/** Formatting and date helpers shared by the Sales tab files. Dates are YYYY-MM-DD strings. */

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function addDaysYmd(ymd, days) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Saturday that ends the market week containing ymd.
export function weekEnding(ymd) {
  const day = new Date(`${ymd}T12:00:00Z`).getUTCDay();
  return addDaysYmd(ymd, (6 - day + 7) % 7);
}

export const todayCentral = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
export const shortDay = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
export const longDay = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
export const monthLabel = (ym) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' });

export const monthName = (ym) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export function dollars(cents, { compact = false } = {}) {
  const n = Math.round(Number(cents) || 0) / 100;
  if (compact && Math.abs(n) >= 10000) return `$${(n / 1000).toFixed(1)}k`;
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: n % 1 ? 2 : 0 });
}

export const wholeDollars = (cents) => dollars(Math.round((Number(cents) || 0) / 100) * 100);
export const signed = (cents) => `${cents < 0 ? '−' : '+'}${wholeDollars(Math.abs(cents))}`;
export const hourName = (h) => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
export const percent = (part, whole, digits = 0) => `${(whole ? (part / whole) * 100 : 0).toFixed(digits)}%`;

/** "+12%", "−8%", or a dash when there is nothing to compare with. */
export function changeText(now, before) {
  if (!(before > 0)) return '–';
  const pct = Math.round(((now - before) / before) * 100);
  return `${pct < 0 ? '−' : '+'}${Math.abs(pct)}%`;
}

/** The same, colored, for a table cell. */
export function changeCell(now, before) {
  const text = changeText(now, before);
  const cls = text === '–' ? '' : text.startsWith('−') ? ' tr-down' : ' tr-up';
  return `<span class="sl-change${cls}">${text}</span>`;
}
