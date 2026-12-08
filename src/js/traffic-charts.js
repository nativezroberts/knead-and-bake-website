/**
 * Small SVG line charts for the Traffic and Sales tabs. No library.
 * Each chart redraws at its real pixel width and has a crosshair tooltip
 * (pointer, touch, or arrow keys when focused).
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const PAD = { top: 10, right: 10, bottom: 22, left: 34 };

function svg(tag, attrs, text) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  if (text !== undefined) el.textContent = text;
  return el;
}

function html(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

// Whole-number axis: the top tick and the step between ticks.
export function niceScale(max, ticks = 3) {
  const rough = Math.max(1, max / ticks);
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = Math.max(1, [1, 2, 5, 10].map(m => m * power).find(s => s >= rough));
  return { step, top: Math.max(step, Math.ceil(max / step) * step) };
}

export function formatDay(ymd, withWeekday = false) {
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', {
    ...(withWeekday ? { weekday: 'short' } : {}), month: 'short', day: 'numeric', timeZone: 'UTC',
  });
}

// Label Saturdays (market days), thinned out to fit the width.
function tickIndexes(dates, plotWidth) {
  const saturdays = dates.map((d, i) => i).filter(i => new Date(`${dates[i]}T12:00:00Z`).getUTCDay() === 6);
  const candidates = dates.length <= 7 ? dates.map((d, i) => i) : saturdays;
  const every = Math.max(1, Math.ceil(candidates.length / Math.max(1, Math.floor(plotWidth / 52))));
  return candidates.filter((c, n) => n % every === 0);
}

/**
 * series: [{ name, color, values, muted?, dates? }], first one drawn on top.
 * The last day is today, so its tooltip says "so far".
 * A null value leaves a gap. Pass labels (one per point) to plot something other than days, and format to show values another way.
 */
export function lineChart(host, { dates, labels, series, label, height = 200, format = v => v.toLocaleString('en-US'), formatAxis = format }) {
  const n = (labels || dates).length;
  const { step, top } = niceScale(Math.max(0, ...series.flatMap(s => s.values)));
  const tip = html('div', 'tr-tip');
  tip.hidden = true;
  let geometry = null;
  let active = -1;

  host.classList.add('tr-chart');
  host.style.height = `${height}px`;
  host.tabIndex = 0;
  host.setAttribute('role', 'group');
  host.setAttribute('aria-label', `${label}. Use the left and right arrow keys to read each ${labels ? 'point' : 'day'}.`);
  tip.setAttribute('role', 'status');

  function draw() {
    const width = host.clientWidth;
    if (!width) return; // tab hidden; the ResizeObserver calls again once it shows
    const plotW = width - PAD.left - PAD.right;
    const plotH = height - PAD.top - PAD.bottom;
    const x = (i) => PAD.left + (n > 1 ? (i / (n - 1)) * plotW : plotW / 2);
    const y = (v) => PAD.top + plotH - (v / top) * plotH;
    const root = svg('svg', { width, height, 'aria-hidden': 'true' });

    for (let v = 0; v <= top; v += step) {
      root.append(
        svg('line', { x1: PAD.left, x2: width - PAD.right, y1: y(v), y2: y(v), class: 'tr-gridline' }),
        svg('text', { x: PAD.left - 6, y: y(v) + 4, 'text-anchor': 'end', class: 'tr-axis' }, formatAxis(v)),
      );
    }
    const every = Math.ceil(n / Math.max(1, Math.floor(plotW / 52)));
    const ticks = labels ? labels.map((l, i) => i).filter(i => i % every === 0) : tickIndexes(dates, plotW);
    for (const i of ticks) {
      // Keep the first and last labels inside the chart.
      const anchor = x(i) > width - 24 ? 'end' : 'middle';
      root.append(svg('text', { x: anchor === 'end' ? width - 2 : x(i), y: height - 5, 'text-anchor': anchor, class: 'tr-axis' }, labels ? labels[i] : formatDay(dates[i])));
    }
    for (const s of [...series].reverse()) {
      const runs = [[]]; // unbroken stretches of the line
      s.values.forEach((v, i) => {
        if (v == null) runs.push([]);
        else runs[runs.length - 1].push(`${x(i).toFixed(1)},${y(v).toFixed(1)}`);
      });
      const points = runs.flat();
      if (series.length === 1 || (series[1].muted && !s.muted)) {
        root.append(svg('polygon', { points: `${x(0)},${y(0)} ${points.join(' ')} ${x(n - 1)},${y(0)}`, fill: s.color, opacity: 0.1 }));
      }
      for (const run of runs.filter(r => r.length)) root.append(svg('polyline', { points: run.join(' '), fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
    }
    const cursor = svg('g', { visibility: 'hidden' });
    const line = svg('line', { y1: PAD.top, y2: PAD.top + plotH, class: 'tr-crosshair' });
    const dots = series.map(s => svg('circle', { r: 5, fill: s.color, class: 'tr-point' }));
    cursor.append(line, ...dots.slice().reverse());
    root.append(cursor);

    geometry = { width, plotW, x, y, cursor, line, dots };
    host.replaceChildren(root, tip);
    if (active >= 0) show(active);
  }

  function show(i) {
    if (!geometry) return;
    active = Math.max(0, Math.min(n - 1, i));
    const { width, x, y, cursor, line, dots } = geometry;
    const px = x(active);
    line.setAttribute('x1', px);
    line.setAttribute('x2', px);
    series.forEach((s, k) => {
      dots[k].setAttribute('cx', px);
      dots[k].setAttribute('cy', y(s.values[active] ?? 0));
      dots[k].setAttribute('visibility', s.values[active] == null ? 'hidden' : 'inherit');
    });
    cursor.setAttribute('visibility', 'visible');

    tip.replaceChildren(html('div', 'tr-tip__day', labels ? labels[active] : `${formatDay(dates[active], true)}${active === n - 1 ? ' (so far)' : ''}`));
    for (const s of series) {
      const row = html('div', 'tr-tip__row');
      const key = html('span', 'tr-key');
      key.style.background = s.color;
      row.append(key, html('strong', '', s.values[active] == null ? '–' : format(s.values[active])), html('span', '', s.dates ? formatDay(s.dates[active], true) : s.name));
      tip.append(row);
    }
    tip.hidden = false;
    const left = px + 12 + tip.offsetWidth > width ? px - 12 - tip.offsetWidth : px + 12;
    tip.style.left = `${Math.max(0, Math.min(left, width - tip.offsetWidth))}px`;
  }

  function hide() {
    active = -1;
    tip.hidden = true;
    geometry?.cursor.setAttribute('visibility', 'hidden');
  }

  const fromPointer = (e) => {
    if (!geometry) return;
    const at = e.clientX - host.getBoundingClientRect().left - PAD.left;
    show(Math.round((at / geometry.plotW) * (n - 1)));
  };
  host.addEventListener('pointerdown', fromPointer);
  host.addEventListener('pointermove', fromPointer);
  // After a tap, keep the numbers up until the chart loses focus.
  host.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hide(); });
  host.addEventListener('focus', () => { if (active < 0) show(n - 1); });
  host.addEventListener('blur', hide);
  host.addEventListener('keydown', (e) => {
    const next = { ArrowLeft: active - 1, ArrowRight: active + 1, Home: 0, End: n - 1 }[e.key];
    if (e.key === 'Escape') hide();
    if (next === undefined) return;
    e.preventDefault();
    show(next);
  });

  const observer = new ResizeObserver(() => { if (host.clientWidth !== geometry?.width) draw(); });
  observer.observe(host);
  draw();
  return () => observer.disconnect();
}
