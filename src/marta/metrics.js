// Health metrics for the Grafana Cloud dashboard (bin/marta/export-metrics.js).
//
// Every function here is a cheap read: indexed MAX/COUNT queries over short
// windows, so the exporter can run every minute beside the observers. Points
// are { name, labels, value } and are rendered as Influx line protocol, which
// Grafana Cloud's Prometheus accepts at /api/v1/push/influx/write (the field
// `value` maps to a series named exactly `name`). See docs/MONITORING.md.

const MIN_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MIN_MS;

function point(name, value, labels = {}) {
  return Number.isFinite(value) ? { name, labels, value } : null;
}

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

// --- Feeds: freshness, volume, poll density ---

const FEEDS = {
  bus: 'bus_observations',
  'bus-tripupdates': 'bus_trip_status',
  rail: 'rail_observations',
  streetcar: 'streetcar_observations',
};

function feedMetrics(db, now) {
  const out = [];
  for (const [feed, table] of Object.entries(FEEDS)) {
    if (!tableExists(db, table)) continue;
    const last = db.prepare(`SELECT MAX(ts) AS ts FROM ${table}`).get().ts;
    if (last == null) continue;
    const labels = { feed };
    out.push(point('marta_feed_last_observation_age_seconds', (now - last) / 1000, labels));
    out.push(
      point(
        'marta_feed_vehicles_last_poll',
        db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ts = ?`).get(last).n,
        labels,
      ),
    );
    out.push(
      point(
        'marta_feed_polls_10m',
        db
          .prepare(`SELECT COUNT(DISTINCT ts) AS n FROM ${table} WHERE ts >= ?`)
          .get(now - 10 * MIN_MS).n,
        labels,
      ),
    );
    // Retention: rows older than the 14-day hot window should be gone once
    // export-positions archives them (trip status rolls off at 7 days). A
    // growing value means the rolloff stalled.
    const oldest = db.prepare(`SELECT MIN(ts) AS ts FROM ${table}`).get().ts;
    out.push(point('marta_feed_oldest_row_age_seconds', (now - oldest) / 1000, labels));
  }
  return out;
}

// Upstream fetch outcomes per feed (feed_fetches, written by the observers).
function feedFetchMetrics(db, now) {
  if (!tableExists(db, 'feed_fetches')) return [];
  const out = [];
  for (const r of db
    .prepare(
      `SELECT feed, SUM(ok) AS ok, SUM(1 - ok) AS failed FROM feed_fetches
       WHERE ts >= ? GROUP BY feed`,
    )
    .all(now - 10 * MIN_MS)) {
    out.push(point('marta_feed_fetches_10m', r.ok, { feed: r.feed, result: 'ok' }));
    out.push(point('marta_feed_fetches_10m', r.failed, { feed: r.feed, result: 'error' }));
  }
  for (const r of db
    .prepare('SELECT feed, MAX(ts) AS ts FROM feed_fetches WHERE ok = 1 GROUP BY feed')
    .all())
    out.push(point('marta_feed_last_ok_fetch_age_seconds', (now - r.ts) / 1000, { feed: r.feed }));
  return out;
}

// Bluesky post outcomes per account (post_attempts, written by bluesky.js
// sendPost). A rejected post leaves the job's exit code at 0, so this is the
// only place a failing account shows up.
function postMetrics(db, now) {
  if (!tableExists(db, 'post_attempts')) return [];
  const out = [];
  for (const r of db
    .prepare(
      `SELECT COALESCE(account, 'unknown') AS account, SUM(ok) AS ok, SUM(1 - ok) AS failed,
              SUM(trimmed) AS trimmed
       FROM post_attempts WHERE ts >= ? GROUP BY 1`,
    )
    .all(now - DAY_MS)) {
    const labels = { account: r.account };
    out.push(point('marta_posts_24h', r.ok, { ...labels, result: 'ok' }));
    out.push(point('marta_posts_24h', r.failed, { ...labels, result: 'failed' }));
    out.push(point('marta_posts_trimmed_24h', r.trimmed, labels));
  }
  for (const r of db
    .prepare(
      `SELECT COALESCE(account, 'unknown') AS account, MAX(ts) AS ts FROM post_attempts
       WHERE ok = 1 GROUP BY 1`,
    )
    .all())
    out.push(point('marta_post_last_ok_age_seconds', (now - r.ts) / 1000, { account: r.account }));
  return out;
}

// Share of recent bus rows whose `route` is a real public route number. The
// 2026-11-03 route-id switch drove this to 0 while every freshness metric
// stayed healthy; it's the canary for upstream identifier drift.
function busRouteMetrics(db, now, routeIndex) {
  if (!tableExists(db, 'bus_observations')) return [];
  const rows = db
    .prepare('SELECT route, COUNT(*) AS n FROM bus_observations WHERE ts >= ? GROUP BY route')
    .all(now - 15 * MIN_MS);
  const out = [point('marta_bus_routes_seen_15m', rows.length)];
  const total = rows.reduce((s, r) => s + r.n, 0);
  if (routeIndex && total > 0) {
    const valid = rows.reduce((s, r) => s + (routeIndex.shortNames.has(r.route) ? r.n : 0), 0);
    out.push(point('marta_bus_route_valid_ratio_15m', valid / total));
  }
  return out;
}

const RAIL_NAMES = { RED: 'Red', GOLD: 'Gold', BLUE: 'Blue', GREEN: 'Green', SC: 'Streetcar' };

// Vehicles per bus route / rail line in the latest poll (per-mode dashboards).
// The streetcar (line SC) is polled separately and reports under feed=rail.
// A route seen in the last hour but missing from the latest poll reports 0, so
// a line going dark shows as a drop to zero rather than a series ending.
function vehiclesByRoute(db, now, routeIndex) {
  const modes = [
    {
      feed: 'bus',
      table: 'bus_observations',
      col: 'route',
      name: (r) => {
        const long = routeIndex?.longByShort?.get(r);
        return long ? `${r} ${long}` : r;
      },
    },
    { feed: 'rail', table: 'rail_observations', col: 'line', name: (r) => RAIL_NAMES[r] || r },
    {
      feed: 'rail',
      table: 'streetcar_observations',
      col: 'line',
      name: (r) => RAIL_NAMES[r] || r,
    },
  ];
  const out = [];
  for (const { feed, table, col, name } of modes) {
    if (!tableExists(db, table)) continue;
    const last = db
      .prepare(`SELECT MAX(ts) AS ts FROM ${table} WHERE ts >= ?`)
      .get(now - 10 * MIN_MS).ts;
    if (last == null) continue;
    const counts = new Map(
      db
        .prepare(
          `SELECT ${col} AS r, COUNT(*) AS n FROM ${table} WHERE ts = ? AND ${col} IS NOT NULL GROUP BY 1`,
        )
        .all(last)
        .map((x) => [x.r, x.n]),
    );
    for (const { r } of db
      .prepare(`SELECT DISTINCT ${col} AS r FROM ${table} WHERE ts >= ? AND ${col} IS NOT NULL`)
      .all(now - 60 * MIN_MS))
      if (!counts.has(r)) counts.set(r, 0);
    for (const [r, n] of counts)
      out.push(point('marta_vehicles_by_route', n, { feed, route: r, name: name(r) }));
  }
  return out;
}

// --- Detector output: how many signals each detector produced in 24h ---
//
// meta_signals is the cross-detector feed every detector writes (48h rolloff);
// alert_posts and disruption_events cover the official-alert and silence paths.
function detectionMetrics(db, now) {
  const since = now - DAY_MS;
  const out = [];
  if (tableExists(db, 'meta_signals')) {
    for (const r of db
      .prepare(
        'SELECT kind, source, COUNT(*) AS n FROM meta_signals WHERE ts >= ? GROUP BY kind, source',
      )
      .all(since))
      out.push(point('marta_detections_24h', r.n, { kind: r.kind, detector: r.source }));
  }
  if (tableExists(db, 'disruption_events')) {
    for (const r of db
      .prepare(
        `SELECT kind, source, COUNT(*) AS n FROM disruption_events
         WHERE ts >= ? AND (posted = 1 OR source = 'observed-clear') GROUP BY kind, source`,
      )
      .all(since))
      out.push(point('marta_disruption_events_24h', r.n, { kind: r.kind, source: r.source }));
  }
  if (tableExists(db, 'alert_posts')) {
    out.push(
      point(
        'marta_official_alerts_new_24h',
        db.prepare('SELECT COUNT(*) AS n FROM alert_posts WHERE first_seen_ts >= ?').get(since).n,
      ),
    );
    const lastSeen = db.prepare('SELECT MAX(last_seen_ts) AS ts FROM alert_posts').get().ts;
    if (lastSeen != null)
      out.push(point('marta_official_alerts_last_seen_age_seconds', (now - lastSeen) / 1000));
  }
  return out;
}

// --- Incident lifecycles: what's open, for how long, and how long closed ones took ---
//
// Bot incidents (gap/ghost/bunching/roundup/silence) normally close within
// minutes to a few hours; one open for a day is almost certainly stuck (the 46
// thin-gaps of 2026-11-03 stayed open 26 days). Official alerts legitimately
// run for months (long detours), so for them the stuck signal is "open but
// gone from MARTA's feed", not age.

const AGE_BUCKETS = [
  ['lt1h', 3600],
  ['1h-6h', 6 * 3600],
  ['6h-24h', 24 * 3600],
  ['1d-7d', 7 * 24 * 3600],
  ['gt7d', Infinity],
];

// Posted silences (thin-gap / pulse) with their resolution: the first
// observed-clear on that line at or after the firing.
const SILENCE_SQL = `
  SELECT d.ts AS opened,
         (SELECT MIN(c.ts) FROM disruption_events c
            WHERE c.kind = d.kind AND c.source = 'observed-clear'
              AND c.line = d.line AND c.ts >= d.ts) AS resolved
  FROM disruption_events d
  WHERE d.source IN ('observed-thin', 'observed', 'observed-held')
    AND d.posted = 1 AND d.post_uri IS NOT NULL`;

const INCIDENT_SOURCES = [
  { type: 'silence', table: 'disruption_events', sql: SILENCE_SQL },
  {
    type: 'roundup',
    table: 'roundup_anchors',
    sql: 'SELECT ts AS opened, resolved_ts AS resolved FROM roundup_anchors WHERE post_uri IS NOT NULL',
  },
  {
    type: 'gap',
    table: 'gap_events',
    sql: 'SELECT ts AS opened, resolved_ts AS resolved FROM gap_events WHERE post_uri IS NOT NULL',
  },
  {
    type: 'ghost',
    table: 'ghost_events',
    sql: 'SELECT ts AS opened, resolved_ts AS resolved FROM ghost_events WHERE post_uri IS NOT NULL',
  },
  {
    type: 'bunching',
    table: 'bunching_events',
    sql: 'SELECT ts AS opened, resolved_ts AS resolved FROM bunching_events WHERE post_uri IS NOT NULL',
  },
  {
    type: 'official-alert',
    table: 'alert_posts',
    sql: 'SELECT first_seen_ts AS opened, resolved_ts AS resolved FROM alert_posts',
  },
];

function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx];
}

function incidentMetrics(db, now) {
  const out = [];
  for (const { type, table, sql } of INCIDENT_SOURCES) {
    if (!tableExists(db, table)) continue;
    const labels = { type };
    // Open: everything unresolved, any age. Resolved: closed in the last 24h.
    const open = db.prepare(`SELECT opened FROM (${sql}) WHERE resolved IS NULL`).all();
    const ages = open.map((r) => (now - r.opened) / 1000);
    out.push(point('marta_open_incidents', ages.length, labels));
    for (let b = 0; b < AGE_BUCKETS.length; b++) {
      const lo = b === 0 ? -Infinity : AGE_BUCKETS[b - 1][1];
      const [name, hi] = AGE_BUCKETS[b];
      const n = ages.filter((a) => a >= lo && a < hi).length;
      out.push(point('marta_open_incidents_by_age', n, { ...labels, age: name }));
    }
    if (ages.length > 0)
      out.push(point('marta_open_incident_oldest_age_seconds', Math.max(...ages), labels));

    const durations = db
      .prepare(
        `SELECT resolved - opened AS d FROM (${sql}) WHERE resolved >= ? AND resolved >= opened`,
      )
      .all(now - DAY_MS)
      .map((r) => r.d / 1000)
      .sort((a, b) => a - b);
    out.push(point('marta_resolved_incidents_24h', durations.length, labels));
    if (durations.length > 0) {
      out.push(
        point('marta_resolved_incident_duration_seconds', quantile(durations, 0.5), {
          ...labels,
          stat: 'p50',
        }),
      );
      out.push(
        point('marta_resolved_incident_duration_seconds', quantile(durations, 0.9), {
          ...labels,
          stat: 'p90',
        }),
      );
      out.push(
        point('marta_resolved_incident_duration_seconds', durations[durations.length - 1], {
          ...labels,
          stat: 'max',
        }),
      );
    }
  }
  // Official alerts still open here but missing from MARTA's feed: the alerts
  // job refreshes last_seen_ts every ~2 min while an alert is listed, then
  // resolves it after ALERT_CLEAR_TICKS misses. Open + unseen for 10+ min
  // means that clear never happened.
  if (tableExists(db, 'alert_posts'))
    out.push(
      point(
        'marta_official_alerts_open_not_in_feed',
        db
          .prepare(
            'SELECT COUNT(*) AS n FROM alert_posts WHERE resolved_ts IS NULL AND last_seen_ts < ?',
          )
          .get(now - 10 * MIN_MS).n,
      ),
    );
  // Accessibility outages: the job refreshes last_seen_ts on every active one.
  if (tableExists(db, 'accessibility_outages')) {
    const r = db
      .prepare(
        'SELECT COUNT(*) AS n, MAX(last_seen_ts) AS ts FROM accessibility_outages WHERE active = 1',
      )
      .get();
    out.push(point('marta_accessibility_active_outages', r.n));
    if (r.ts != null)
      out.push(point('marta_accessibility_last_seen_age_seconds', (now - r.ts) / 1000));
  }
  return out;
}

// --- Cron jobs, from the status files bin/marta/cron-run.sh writes ---
//
// statuses: [{ job, lastStart, lastEnd, lastExit, lastSuccess, lastSkip }] in
// epoch seconds (any may be null).
function jobMetrics(statuses) {
  const out = [];
  for (const s of statuses) {
    const labels = { job: s.job };
    out.push(point('marta_job_last_end_timestamp_seconds', s.lastEnd, labels));
    out.push(point('marta_job_last_exit_code', s.lastExit, labels));
    if (Number.isFinite(s.lastStart) && Number.isFinite(s.lastEnd))
      out.push(point('marta_job_last_duration_seconds', s.lastEnd - s.lastStart, labels));
    out.push(point('marta_job_last_success_timestamp_seconds', s.lastSuccess, labels));
    out.push(point('marta_job_last_skip_timestamp_seconds', s.lastSkip, labels));
  }
  return out;
}

// --- Line protocol ---

function escapeTag(v) {
  return String(v).replace(/[,= \\]/g, (c) => `\\${c}`);
}

function toLineProtocol(points, nowMs) {
  const ts = `${Math.floor(nowMs)}000000`; // ns
  return points
    .filter(Boolean)
    .map((p) => {
      const tags = Object.entries(p.labels || {})
        .filter(([, v]) => v != null && v !== '')
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => `,${escapeTag(k)}=${escapeTag(v)}`)
        .join('');
      return `${p.name}${tags} value=${p.value} ${ts}`;
    })
    .join('\n');
}

function collectDbMetrics(db, { now = Date.now(), routeIndex = null } = {}) {
  return [
    ...feedMetrics(db, now),
    ...busRouteMetrics(db, now, routeIndex),
    ...vehiclesByRoute(db, now, routeIndex),
    ...detectionMetrics(db, now),
    ...incidentMetrics(db, now),
    ...feedFetchMetrics(db, now),
    ...postMetrics(db, now),
  ].filter(Boolean);
}

module.exports = {
  AGE_BUCKETS,
  point,
  collectDbMetrics,
  jobMetrics,
  toLineProtocol,
  escapeTag,
};
