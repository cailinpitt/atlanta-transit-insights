// Weekly/monthly MARTA recap threads (bin/marta/{bus,rail}/recap.js), the port
// of the CTA recaps: a summary scorecard first, detail replies under it.
//
// Counts read the incident tables (90-day rolloff) and only `posted = 1` rows,
// so cooldown-suppressed duplicates don't inflate chronically bad routes. Bus
// cancellations come from the bus_cancellations ledger over scheduled trips
// counted from the static GTFS calendar.

const Fs = require('node:fs');
const Path = require('node:path');
const { getDb } = require('./shared/incidents');
const { parseCsv } = require('./gtfs');
const { projectToShape } = require('./bus/shapes');
const { titleCaseStopName } = require('./bus/stops');
const { firstThatFits } = require('../shared/post');

const TZ = 'America/New_York';
const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const RAIL_LINES = ['RED', 'GOLD', 'BLUE', 'GREEN'];
const RAIL_NAMES = { RED: 'Red', GOLD: 'Gold', BLUE: 'Blue', GREEN: 'Green' };
// A route needs this many scheduled trips in the window to rank by cancel rate.
const MIN_BUS_SCHEDULED = 100;
const OBSERVED_FOOTER = 'Only what the bot observed; real totals may be higher.';

// --- time windows (Eastern) ---

function etParts(ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms));
  const get = (t) => Number.parseInt(parts.find((p) => p.type === t).value, 10);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour') % 24 };
}

const ymd = (p) => `${p.year}${String(p.month).padStart(2, '0')}${String(p.day).padStart(2, '0')}`;

// Probe both Eastern offsets and keep the one that round-trips.
function etMidnight(year, month, day) {
  for (const off of [4, 5]) {
    const ms = Date.UTC(year, month - 1, day, off);
    const p = etParts(ms);
    if (p.year === year && p.month === month && p.day === day && p.hour === 0) return ms;
  }
  throw new Error(`No Eastern midnight for ${year}-${month}-${day}`);
}

function formatRangeLabel(a, b) {
  const start = `${MONTHS[a.month - 1]} ${a.day}`;
  if (a.year === b.year && a.month === b.month) return `${start} – ${b.day}`;
  const end = `${MONTHS[b.month - 1]} ${b.day}`;
  return a.year === b.year ? `${start} – ${end}` : `${start}, ${a.year} – ${end}, ${b.year}`;
}

// week = trailing 7 days; month = the prior calendar month (Eastern).
function rangeForWindow(window, now = Date.now()) {
  if (window === 'week') {
    const since = now - 7 * DAY_MS;
    return { since, until: now, label: formatRangeLabel(etParts(since), etParts(now)) };
  }
  if (window === 'month') {
    const t = etParts(now);
    const pm = t.month === 1 ? 12 : t.month - 1;
    const py = t.month === 1 ? t.year - 1 : t.year;
    const lastDay = new Date(Date.UTC(t.year, t.month - 1, 0)).getUTCDate();
    const base = formatRangeLabel(
      { year: py, month: pm, day: 1 },
      { year: py, month: pm, day: lastDay },
    );
    return {
      since: etMidnight(py, pm, 1),
      until: etMidnight(t.year, t.month, 1),
      label: py !== t.year ? `${base}, ${py}` : base,
    };
  }
  throw new Error(`Unknown window: ${window}`);
}

// Service dates (YYYYMMDD, Eastern) that start inside [since, until).
function serviceDatesInRange(since, until) {
  const out = [];
  const last = ymd(etParts(until));
  for (let t = since; ymd(etParts(t)) < last; t += DAY_MS / 2) {
    const d = ymd(etParts(t));
    if (out.at(-1) !== d) out.push(d);
  }
  return out;
}

// --- counts ---

function countByRoute(table, kind, since, until) {
  return getDb()
    .prepare(
      `SELECT route, COUNT(*) AS count FROM ${table}
       WHERE kind = ? AND posted = 1 AND ts >= ? AND ts < ?
       GROUP BY route`,
    )
    .all(kind, since, until);
}

const total = (rows) => rows.reduce((s, r) => s + r.count, 0);

// Rail stretches that went quiet (pulse "observed" posts), longest wait first.
function loadRailStoppages(since, until) {
  return getDb()
    .prepare(
      `SELECT ts, line, direction, evidence FROM disruption_events
       WHERE kind = 'rail' AND source = 'observed' AND posted = 1 AND ts >= ? AND ts < ?`,
    )
    .all(since, until)
    .map((r) => {
      let ev = {};
      try {
        ev = JSON.parse(r.evidence || '{}');
      } catch (_e) {}
      return {
        ts: r.ts,
        line: r.line,
        from: ev.from || null,
        to: ev.to || null,
        minutes: Number.isFinite(ev.minutesSinceLastTrain) ? ev.minutesSinceLastTrain : null,
      };
    })
    .sort((a, b) => (b.minutes ?? 0) - (a.minutes ?? 0));
}

// --- bus cancellations ---

// Scheduled bus trips per public route for each service date, from the static
// GTFS calendar. `gtfs` is loadGtfs() output; `dir` holds calendar*.txt.
function scheduledBusTrips(gtfs, dir, dates) {
  const cal = parseCsv(Fs.readFileSync(Path.join(dir, 'calendar.txt'), 'utf8'));
  const exc = parseCsv(Fs.readFileSync(Path.join(dir, 'calendar_dates.txt'), 'utf8'));
  const DOW = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const tripsByService = new Map();
  for (const t of gtfs.trips) {
    const route = gtfs.routesById.get(t.route_id);
    if (!route || String(route.route_type) !== '3') continue;
    if (!tripsByService.has(t.service_id)) tripsByService.set(t.service_id, new Map());
    const m = tripsByService.get(t.service_id);
    m.set(route.route_short_name, (m.get(route.route_short_name) || 0) + 1);
  }
  // The feed only covers its own validity window, so a recent date before the
  // current feed starts uses today's timetable as its baseline (timetables
  // change rarely; same approach as the Metra recap).
  const feedStart = cal.reduce((m, c) => (c.start_date < m ? c.start_date : m), '99999999');
  const out = new Map();
  for (const d of dates) {
    const dow =
      DOW[new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6))).getUTCDay()];
    const asOf = d < feedStart ? feedStart : d;
    const active = new Set(
      cal
        .filter((c) => c.start_date <= asOf && c.end_date >= d && c[dow] === '1')
        .map((c) => c.service_id),
    );
    for (const e of exc) {
      if (e.date !== d) continue;
      if (e.exception_type === '1') active.add(e.service_id);
      if (e.exception_type === '2') active.delete(e.service_id);
    }
    const byRoute = new Map();
    for (const sid of active) {
      for (const [route, n] of tripsByService.get(sid) || []) {
        byRoute.set(route, (byRoute.get(route) || 0) + n);
      }
    }
    out.set(d, byRoute);
  }
  return out;
}

// Cancelled share of scheduled trips over the window's tracked service dates.
// A date counts only when the ledger also has the day before it, so a date the
// ledger's prune has cut into (or the ledger's first, partial day) is skipped.
// Null when no date in the window is tracked.
function loadBusCancellations({ since, until, scheduledFor }) {
  const dates = serviceDatesInRange(since, until);
  if (dates.length === 0) return null;
  const db = getDb();
  const ledgerDates = new Set(
    db
      .prepare('SELECT DISTINCT service_date AS d FROM bus_cancellations')
      .all()
      .map((r) => r.d),
  );
  const prevDate = (d) =>
    ymd(etParts(etMidnight(+d.slice(0, 4), +d.slice(4, 6), +d.slice(6)) - DAY_MS / 2));
  const tracked = dates.filter((d) => ledgerDates.has(d) && ledgerDates.has(prevDate(d)));
  if (tracked.length === 0) return null;

  const scheduled = scheduledFor(tracked);
  const routes = new Map();
  const row = (route) => {
    if (!routes.has(route)) routes.set(route, { route, cancelled: 0, scheduled: 0 });
    return routes.get(route);
  };
  for (const byRoute of scheduled.values()) {
    for (const [route, n] of byRoute) row(route).scheduled += n;
  }
  const placeholders = tracked.map(() => '?').join(',');
  for (const r of db
    .prepare(
      `SELECT route, COUNT(*) AS n FROM bus_cancellations
       WHERE service_date IN (${placeholders}) AND route IS NOT NULL GROUP BY route`,
    )
    .all(...tracked)) {
    row(String(r.route)).cancelled += r.n;
  }
  const list = [...routes.values()]
    .filter((r) => r.scheduled > 0)
    .map((r) => ({ ...r, rate: r.cancelled / r.scheduled }));
  const cancelled = list.reduce((s, r) => s + r.cancelled, 0);
  const sched = list.reduce((s, r) => s + r.scheduled, 0);
  return {
    days: dates.length,
    trackedDays: tracked.length,
    routes: list,
    totals: { cancelled, scheduled: sched, rate: sched > 0 ? cancelled / sched : 0 },
  };
}

// --- bus bunching locations ---

// Every posted bus bunch at its stop (near_stop name matched against stops.txt,
// picking the same-named stop closest to the event's shape), bucketed by stop.
function loadBusBunchPoints({ since, until, gtfs, shapes }) {
  const byName = new Map();
  for (const s of gtfs.stops) {
    const name = titleCaseStopName(s.stop_name || s.stop_id);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push({ lat: Number(s.stop_lat), lon: Number(s.stop_lon) });
  }
  const rows = getDb()
    .prepare(
      `SELECT route, direction, near_stop FROM bunching_events
       WHERE kind = 'bus' AND posted = 1 AND ts >= ? AND ts < ? AND near_stop IS NOT NULL`,
    )
    .all(since, until);
  const buckets = new Map();
  const events = [];
  for (const ev of rows) {
    const candidates = byName.get(ev.near_stop);
    if (!candidates?.length) continue;
    const shape = shapes.get(String(ev.direction));
    let loc = candidates[0];
    if (shape && candidates.length > 1) {
      const off = (c) => projectToShape(shape, c.lat, c.lon)?.offsetFt ?? Infinity;
      loc = candidates.reduce((a, b) => (off(b) < off(a) ? b : a));
    }
    const key = `${ev.near_stop}|${loc.lat.toFixed(4)}|${loc.lon.toFixed(4)}`;
    const b = buckets.get(key) || { label: ev.near_stop, lat: loc.lat, lon: loc.lon, count: 0 };
    b.count += 1;
    buckets.set(key, b);
    events.push({ ...ev, lat: loc.lat, lon: loc.lon });
  }
  return { points: [...buckets.values()].sort((a, b) => b.count - a.count), events };
}

// Routes ranked by bunches, each with its most-bunched shape as a path and the
// stop it bunched at most (where its label goes on the map).
// The shape most of a route's trips run, for when an event's own shape id is no
// longer in the current static feed (MARTA renumbers shapes between feeds).
function mainShapeForRoute(gtfs, route) {
  const r = gtfs.routesByShortName.get(String(route));
  if (!r) return null;
  const counts = new Map();
  for (const t of gtfs.trips) {
    if (t.route_id === r.route_id) counts.set(t.shape_id, (counts.get(t.shape_id) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

function busRouteLeaderboard({ events, shapes, gtfs }) {
  const byRoute = new Map();
  for (const ev of events) {
    const r = byRoute.get(ev.route) || {
      route: ev.route,
      count: 0,
      shapes: new Map(),
      stops: new Map(),
    };
    r.count += 1;
    r.shapes.set(ev.direction, (r.shapes.get(ev.direction) || 0) + 1);
    const s = r.stops.get(ev.near_stop) || { label: ev.near_stop, lat: ev.lat, lon: ev.lon, n: 0 };
    s.n += 1;
    r.stops.set(ev.near_stop, s);
    byRoute.set(ev.route, r);
  }
  return [...byRoute.values()]
    .sort((a, b) => b.count - a.count || a.route.localeCompare(b.route, 'en', { numeric: true }))
    .map((r) => {
      const shapeId = [...r.shapes.entries()]
        .filter(([id]) => shapes.get(String(id)))
        .sort((a, b) => b[1] - a[1])[0]?.[0];
      const fallback = shapeId == null && gtfs ? mainShapeForRoute(gtfs, r.route) : null;
      const shape = shapes.get(String(shapeId ?? fallback)) || null;
      const anchor = [...r.stops.values()].sort((a, b) => b.n - a.n)[0];
      return {
        route: r.route,
        count: r.count,
        path: shape ? shape.points.map((p) => [p.lat, p.lon]) : null,
        anchor,
      };
    });
}

// --- summary ---

function formatPct(rate) {
  const pct = rate * 100;
  return `${pct > 0 && pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
}

// "▲ 12%" for counts, "▲ 1.2 pts" for rates; null without a baseline.
function formatDelta(cur, prev, { rate = false } = {}) {
  if (cur == null || prev == null) return null;
  if (rate) {
    const pts = (cur - prev) * 100;
    if (Math.abs(pts) < 0.05) return 'no change';
    return `${pts > 0 ? '▲' : '▼'} ${Math.abs(pts).toFixed(1)} pts`;
  }
  if (prev === 0) return null;
  const pct = Math.round(((cur - prev) / prev) * 100);
  if (pct === 0) return 'no change';
  return `${pct > 0 ? '▲' : '▼'} ${Math.abs(pct)}%`;
}

const n = (x) => x.toLocaleString('en-US');
const pluralize = (c, one, many) => `${n(c)} ${c === 1 ? one : many}`;

function leader(rows, value) {
  const list = rows.filter((r) => value(r) > 0);
  return list.length ? list.reduce((a, b) => (value(b) > value(a) ? b : a)) : null;
}

// Root post: headline stats (with deltas) then the worst line/route per stat.
// stats: [{ text, delta }]; callouts: [string]
function buildSummaryText({ title, window, stats, callouts, unit }) {
  const vs = window === 'month' ? 'vs prior month' : 'vs prior week';
  const compose = (withVs, withCallouts) =>
    [
      title,
      '',
      ...stats.map((s) =>
        s.delta ? `${s.text} (${withVs ? `${s.delta} ${vs}` : s.delta})` : s.text,
      ),
      ...(withCallouts && callouts.length ? ['', ...callouts] : []),
      '',
      `Details by ${unit} in the thread 🧵`,
    ].join('\n');
  return firstThatFits([compose(true, true), compose(false, true), compose(false, false)]);
}

// --- replies ---

function buildBusBunchingText({ windowLabel, total: t, routeCount, top }) {
  const lines = [`📍 Where buses bunched, ${windowLabel}`, ''];
  if (t === 0) return [...lines, 'No bunching recorded.'].join('\n');
  lines.push(
    `${pluralize(t, 'bunch', 'bunches')} on ${pluralize(routeCount, 'route', 'routes')}. Most:`,
  );
  for (const r of top.slice(0, 3)) lines.push(`· ${r.label} (${r.count})`);
  lines.push('', OBSERVED_FOOTER);
  return lines.join('\n');
}

function buildGapText({ mode, windowLabel, entries, formatRoute }) {
  const sum = total(entries);
  const lines = [`⏰ Headway gaps, ${windowLabel}`, ''];
  if (sum === 0) return [...lines, 'No gaps recorded in this window.'].join('\n');
  const withGaps = entries.filter((e) => e.count > 0);
  const unit = mode === 'bus' ? ['route', 'routes'] : ['line', 'lines'];
  lines.push(
    `${pluralize(sum, 'gap', 'gaps')} observed across ${pluralize(withGaps.length, ...unit)}. Where service was thinnest:`,
  );
  for (const e of withGaps.slice(0, 3)) lines.push(`· ${formatRoute(e.route)} (${e.count})`);
  lines.push('', OBSERVED_FOOTER);
  return lines.join('\n');
}

function buildBusCancellationText({ windowLabel, recap, formatRoute }) {
  const head = `🚫 Bus trips MARTA cancelled, ${windowLabel}`;
  const { totals } = recap;
  const coverage =
    recap.trackedDays < recap.days
      ? `Based on ${recap.trackedDays} of ${recap.days} days tracked.`
      : null;
  const footer = ['From MARTA’s realtime feed.', coverage].filter(Boolean).join(' ');
  if (totals.cancelled === 0) {
    return `${head}\n\nNone: 0 of ${n(totals.scheduled)} scheduled trips.\n\n${footer}`;
  }
  const ranked = recap.routes
    .filter((r) => r.cancelled > 0 && r.scheduled >= MIN_BUS_SCHEDULED)
    .sort((a, b) => b.rate - a.rate || b.cancelled - a.cancelled);
  const compose = (k, withFooter = true) =>
    [
      head,
      '',
      `${formatPct(totals.rate)} of scheduled trips systemwide (${n(totals.cancelled)} of ${n(totals.scheduled)}).`,
      '',
      'Highest rates:',
      ...ranked
        .slice(0, k)
        .map(
          (r) =>
            `${formatRoute(r.route)} ${formatPct(r.rate)} (${n(r.cancelled)} of ${n(r.scheduled)})`,
        ),
      ...(withFooter ? ['', footer] : []),
    ].join('\n');
  return firstThatFits([
    compose(5),
    compose(4),
    compose(3),
    compose(2),
    compose(1),
    compose(2, false),
  ]);
}

const DAY_FMT = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' });

function buildRailStoppageText({ windowLabel, stoppages, stationName }) {
  const head = `🛑 Where MARTA trains stopped coming, ${windowLabel}`;
  if (stoppages.length === 0) return `${head}\n\nNo stretches went quiet.`;
  const byLine = RAIL_LINES.map((l) => [l, stoppages.filter((s) => s.line === l).length]).filter(
    ([, c]) => c > 0,
  );
  const row = (s) => {
    const where = s.from && s.to ? `${stationName(s.from)} – ${stationName(s.to)}` : 'on the line';
    const wait = s.minutes != null ? `${s.minutes} min` : '';
    return `· ${wait} — ${DAY_FMT.format(new Date(s.ts))} ${RAIL_NAMES[s.line] || s.line}, ${where}`;
  };
  const compose = (k) =>
    [
      head,
      '',
      `${pluralize(stoppages.length, 'stretch', 'stretches')} went without a train well past schedule: ${byLine.map(([l, c]) => `${RAIL_NAMES[l]} ${c}`).join(' · ')}`,
      ...(k ? ['', 'Longest waits:', ...stoppages.slice(0, k).map(row)] : []),
    ].join('\n');
  return firstThatFits([compose(3), compose(2), compose(1), compose(0)]);
}

module.exports = {
  RAIL_LINES,
  RAIL_NAMES,
  MIN_BUS_SCHEDULED,
  rangeForWindow,
  serviceDatesInRange,
  countByRoute,
  total,
  loadRailStoppages,
  scheduledBusTrips,
  loadBusCancellations,
  loadBusBunchPoints,
  busRouteLeaderboard,
  formatPct,
  formatDelta,
  leader,
  buildSummaryText,
  buildBusBunchingText,
  buildGapText,
  buildBusCancellationText,
  buildRailStoppageText,
};
