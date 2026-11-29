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
  }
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

// --- Open incidents: count and oldest age ---

function openIncidentMetrics(db, now) {
  const out = [];
  const emit = (type, row) => {
    out.push(point('marta_open_incidents', row?.n ?? 0, { type }));
    if (row?.oldest != null)
      out.push(
        point('marta_open_incident_oldest_age_seconds', (now - row.oldest) / 1000, { type }),
      );
  };
  if (tableExists(db, 'disruption_events')) {
    // Same definition the detectors and web export use: posted, no
    // observed-clear on that line at/after it.
    emit(
      'silence',
      db
        .prepare(`
          SELECT COUNT(*) AS n, MIN(d.ts) AS oldest FROM disruption_events d
          WHERE d.source IN ('observed-thin', 'observed', 'observed-held')
            AND d.posted = 1 AND d.post_uri IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM disruption_events c
              WHERE c.kind = d.kind AND c.source = 'observed-clear'
                AND c.line = d.line AND c.ts >= d.ts
            )`)
        .get(),
    );
  }
  if (tableExists(db, 'roundup_anchors'))
    emit(
      'roundup',
      db
        .prepare(
          'SELECT COUNT(*) AS n, MIN(ts) AS oldest FROM roundup_anchors WHERE resolved_ts IS NULL AND post_uri IS NOT NULL',
        )
        .get(),
    );
  // Official alerts legitimately stay open for months (long detours), so only
  // the count is useful; an age would always look alarming.
  if (tableExists(db, 'alert_posts'))
    out.push(
      point(
        'marta_open_incidents',
        db.prepare('SELECT COUNT(*) AS n FROM alert_posts WHERE resolved_ts IS NULL').get().n,
        { type: 'official-alert' },
      ),
    );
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
    ...detectionMetrics(db, now),
    ...openIncidentMetrics(db, now),
  ].filter(Boolean);
}

module.exports = {
  point,
  collectDbMetrics,
  jobMetrics,
  toLineProtocol,
  escapeTag,
};
