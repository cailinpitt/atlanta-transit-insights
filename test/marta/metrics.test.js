const test = require('node:test');
const assert = require('node:assert/strict');
const Fs = require('node:fs');
const Os = require('node:os');
const Path = require('node:path');
const Database = require('better-sqlite3');

const {
  collectDbMetrics,
  jobMetrics,
  toLineProtocol,
  escapeTag,
} = require('../../src/marta/metrics');
const { buildRouteIdIndex } = require('../../src/marta/bus/routeIds');
const { readJobStatuses } = require('../../bin/marta/export-metrics');

const NOW = Date.parse('2026-11-29T16:00:00-05:00');
const MIN = 60_000;
const index = buildRouteIdIndex([
  { route_id: '29130', route_short_name: '1' },
  { route_id: '29140', route_short_name: '15' },
]);

function freshDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE bus_observations (ts INTEGER NOT NULL, route TEXT NOT NULL);
    CREATE TABLE rail_observations (ts INTEGER NOT NULL, line TEXT);
    CREATE TABLE streetcar_observations (ts INTEGER NOT NULL, line TEXT);
    CREATE TABLE meta_signals (id INTEGER PRIMARY KEY, ts INTEGER, kind TEXT, line TEXT, source TEXT);
    CREATE TABLE disruption_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL,
      line TEXT NOT NULL, direction TEXT, source TEXT NOT NULL,
      posted INTEGER NOT NULL DEFAULT 0, post_uri TEXT, evidence TEXT
    );
    CREATE TABLE alert_posts (alert_id TEXT, first_seen_ts INTEGER, last_seen_ts INTEGER, resolved_ts INTEGER);
    CREATE TABLE roundup_anchors (id INTEGER PRIMARY KEY, ts INTEGER, post_uri TEXT, resolved_ts INTEGER);
  `);
  return db;
}

function find(points, name, labels = {}) {
  return points.find(
    (p) => p.name === name && Object.entries(labels).every(([k, v]) => p.labels[k] === v),
  );
}

test('feed freshness, last-poll volume and poll density', () => {
  const db = freshDb();
  const ins = db.prepare('INSERT INTO bus_observations (ts, route) VALUES (?, ?)');
  for (let i = 0; i < 6; i++) ins.run(NOW - (i + 1) * MIN, '15');
  ins.run(NOW - MIN, '1'); // two vehicles in the latest poll
  db.prepare('INSERT INTO rail_observations (ts, line) VALUES (?, ?)').run(NOW - 20 * MIN, 'RED');

  const pts = collectDbMetrics(db, { now: NOW, routeIndex: index });
  assert.equal(find(pts, 'marta_feed_last_observation_age_seconds', { feed: 'bus' }).value, 60);
  assert.equal(find(pts, 'marta_feed_vehicles_last_poll', { feed: 'bus' }).value, 2);
  assert.equal(find(pts, 'marta_feed_polls_10m', { feed: 'bus' }).value, 6);
  assert.equal(find(pts, 'marta_feed_last_observation_age_seconds', { feed: 'rail' }).value, 1200);
  assert.equal(find(pts, 'marta_feed_polls_10m', { feed: 'rail' }).value, 0);
  assert.equal(
    find(pts, 'marta_feed_last_observation_age_seconds', { feed: 'streetcar' }),
    undefined,
  );
});

test('bus route validity drops when the feed sends internal route ids', () => {
  const db = freshDb();
  const ins = db.prepare('INSERT INTO bus_observations (ts, route) VALUES (?, ?)');
  ins.run(NOW - MIN, '15');
  ins.run(NOW - MIN, '29140');
  ins.run(NOW - MIN, '29130');
  ins.run(NOW - 30 * MIN, '29130'); // outside the 15-min window
  const pts = collectDbMetrics(db, { now: NOW, routeIndex: index });
  assert.equal(find(pts, 'marta_bus_routes_seen_15m').value, 3);
  assert.equal(find(pts, 'marta_bus_route_valid_ratio_15m').value, 1 / 3);
  // Without the index the ratio is omitted rather than guessed.
  assert.equal(
    find(collectDbMetrics(db, { now: NOW }), 'marta_bus_route_valid_ratio_15m'),
    undefined,
  );
});

test('vehicles per route / line in the latest poll, with recently seen ones at 0', () => {
  const db = freshDb();
  const bus = db.prepare('INSERT INTO bus_observations (ts, route) VALUES (?, ?)');
  bus.run(NOW - MIN, '1');
  bus.run(NOW - MIN, '1');
  bus.run(NOW - 30 * MIN, '15'); // seen this hour, gone now
  bus.run(NOW - 90 * MIN, '2'); // not seen this hour: no series
  const rail = db.prepare('INSERT INTO rail_observations (ts, line) VALUES (?, ?)');
  rail.run(NOW - 10_000, 'RED');
  rail.run(NOW - 20 * MIN, 'GOLD');
  db.prepare('INSERT INTO streetcar_observations (ts, line) VALUES (?, ?)').run(NOW - 30_000, 'SC');
  const named = buildRouteIdIndex([
    { route_id: '29130', route_short_name: '1', route_long_name: 'Joseph E. Lowery Blvd' },
  ]);

  const pts = collectDbMetrics(db, { now: NOW, routeIndex: named });
  const by = (feed, route) => find(pts, 'marta_vehicles_by_route', { feed, route });
  assert.equal(by('bus', '1').value, 2);
  assert.equal(by('bus', '1').labels.name, '1 Joseph E. Lowery Blvd');
  assert.equal(by('bus', '15').value, 0);
  assert.equal(by('bus', '15').labels.name, '15');
  assert.equal(by('bus', '2'), undefined);
  assert.equal(by('rail', 'RED').value, 1);
  assert.equal(by('rail', 'RED').labels.name, 'Red');
  assert.equal(by('rail', 'GOLD').value, 0);
  assert.equal(by('rail', 'SC').value, 1);
  assert.equal(by('rail', 'SC').labels.name, 'Streetcar');
});

test('open silence incidents use the export definition and report the oldest', () => {
  const db = freshDb();
  const dis = db.prepare(
    'INSERT INTO disruption_events (ts, kind, line, source, posted, post_uri) VALUES (?, ?, ?, ?, ?, ?)',
  );
  dis.run(NOW - 26 * 60 * MIN, 'bus', '15', 'observed-thin', 1, 'at://a'); // stuck >24h
  dis.run(NOW - 10 * MIN, 'rail', 'RED', 'observed', 1, 'at://b');
  dis.run(NOW - 60 * MIN, 'bus', '1', 'observed-thin', 1, 'at://c');
  dis.run(NOW - 50 * MIN, 'bus', '1', 'observed-clear', 0, null); // clears route 1
  dis.run(NOW - 5 * MIN, 'bus', '2', 'observed-thin', 0, null); // unposted: ignored
  db.prepare('INSERT INTO alert_posts (alert_id, resolved_ts) VALUES (?, ?)').run('x', null);

  const pts = collectDbMetrics(db, { now: NOW });
  assert.equal(find(pts, 'marta_open_incidents', { type: 'silence' }).value, 2);
  assert.equal(
    find(pts, 'marta_open_incident_oldest_age_seconds', { type: 'silence' }).value,
    26 * 3600,
  );
  assert.equal(find(pts, 'marta_open_incidents', { type: 'official-alert' }).value, 1);
  assert.equal(find(pts, 'marta_open_incidents', { type: 'roundup' }).value, 0);
});

test('detections are counted per kind and detector over 24h', () => {
  const db = freshDb();
  const ms = db.prepare('INSERT INTO meta_signals (ts, kind, line, source) VALUES (?, ?, ?, ?)');
  ms.run(NOW - MIN, 'bus', '15', 'gap');
  ms.run(NOW - 2 * MIN, 'bus', '1', 'gap');
  ms.run(NOW - MIN, 'rail', 'RED', 'gap');
  ms.run(NOW - 25 * 60 * MIN, 'bus', '15', 'thin-gap'); // too old
  const pts = collectDbMetrics(db, { now: NOW });
  assert.equal(find(pts, 'marta_detections_24h', { kind: 'bus', detector: 'gap' }).value, 2);
  assert.equal(find(pts, 'marta_detections_24h', { kind: 'rail', detector: 'gap' }).value, 1);
  assert.equal(find(pts, 'marta_detections_24h', { detector: 'thin-gap' }), undefined);
});

test('line protocol escapes tags, sorts them and stamps nanoseconds', () => {
  const body = toLineProtocol(
    [
      { name: 'm', labels: { z: 'a b', a: 'x,y=z' }, value: 1.5 },
      null,
      { name: 'n', labels: { job: 'bus-gaps', empty: '' }, value: 0 },
    ],
    1000,
  );
  assert.equal(
    body,
    'm,a=x\\,y\\=z,z=a\\ b value=1.5 1000000000\nn,job=bus-gaps value=0 1000000000',
  );
  assert.equal(escapeTag('a\\b'), 'a\\\\b');
});

test('job status files become per-job metrics', () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'marta-jobs-'));
  try {
    Fs.writeFileSync(Path.join(dir, 'bus-gaps.last'), '100 130 1\n');
    Fs.writeFileSync(Path.join(dir, 'bus-gaps.ok'), '90\n');
    Fs.writeFileSync(Path.join(dir, 'observe-buses.skip'), '200\n');
    Fs.writeFileSync(Path.join(dir, 'bus-gaps.last.tmp'), 'partial'); // ignored
    const statuses = readJobStatuses(dir);
    assert.deepEqual(
      statuses.map((s) => s.job),
      ['bus-gaps', 'observe-buses'],
    );
    const pts = jobMetrics(statuses).filter(Boolean);
    const gaps = (name) => find(pts, name, { job: 'bus-gaps' })?.value;
    assert.equal(gaps('marta_job_last_exit_code'), 1);
    assert.equal(gaps('marta_job_last_duration_seconds'), 30);
    assert.equal(gaps('marta_job_last_success_timestamp_seconds'), 90);
    assert.equal(
      find(pts, 'marta_job_last_skip_timestamp_seconds', { job: 'observe-buses' }).value,
      200,
    );
    assert.equal(find(pts, 'marta_job_last_exit_code', { job: 'observe-buses' }), undefined);
  } finally {
    Fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(readJobStatuses('/nonexistent-dir'), []);
});

test('incident lifecycles: open by age bucket, oldest, and resolved durations', () => {
  const db = freshDb();
  db.exec(`
    CREATE TABLE gap_events (id INTEGER PRIMARY KEY, ts INTEGER, post_uri TEXT, resolved_ts INTEGER);
  `);
  const gap = db.prepare('INSERT INTO gap_events (ts, post_uri, resolved_ts) VALUES (?, ?, ?)');
  gap.run(NOW - 30 * MIN, 'at://1', null); // open, <1h
  gap.run(NOW - 30 * 60 * MIN, 'at://2', null); // open, 1d-7d: stuck
  gap.run(NOW - 3 * 60 * MIN, 'at://3', NOW - 2 * 60 * MIN); // closed in 60 min
  gap.run(NOW - 2 * 60 * MIN, 'at://4', NOW - 110 * MIN); // closed in 10 min
  gap.run(NOW - 3 * 24 * 60 * MIN, 'at://5', NOW - 2 * 24 * 60 * MIN); // closed >24h ago
  gap.run(NOW - 10 * MIN, null, null); // never posted: ignored

  const pts = collectDbMetrics(db, { now: NOW });
  const g = (name, extra = {}) => find(pts, name, { type: 'gap', ...extra })?.value;
  assert.equal(g('marta_open_incidents'), 2);
  assert.equal(g('marta_open_incidents_by_age', { age: 'lt1h' }), 1);
  assert.equal(g('marta_open_incidents_by_age', { age: '1d-7d' }), 1);
  assert.equal(g('marta_open_incidents_by_age', { age: 'gt7d' }), 0);
  assert.equal(g('marta_open_incident_oldest_age_seconds'), 30 * 3600);
  assert.equal(g('marta_resolved_incidents_24h'), 2);
  assert.equal(g('marta_resolved_incident_duration_seconds', { stat: 'p50' }), 600);
  assert.equal(g('marta_resolved_incident_duration_seconds', { stat: 'max' }), 3600);
});

test('official alerts: long-open is fine, open but gone from the feed is flagged', () => {
  const db = freshDb();
  const a = db.prepare(
    'INSERT INTO alert_posts (alert_id, first_seen_ts, last_seen_ts, resolved_ts) VALUES (?, ?, ?, ?)',
  );
  a.run('detour', NOW - 90 * 24 * 60 * MIN, NOW - MIN, null); // long detour, still listed
  a.run('stuck', NOW - 2 * 60 * MIN, NOW - 45 * MIN, null); // gone from feed, never cleared
  a.run('done', NOW - 3 * 60 * MIN, NOW - 2 * 60 * MIN, NOW - 100 * MIN);
  const pts = collectDbMetrics(db, { now: NOW });
  assert.equal(find(pts, 'marta_official_alerts_open_not_in_feed').value, 1);
  assert.equal(
    find(pts, 'marta_open_incidents_by_age', { type: 'official-alert', age: 'gt7d' }).value,
    1,
  );
});

test('post outcomes and feed fetch outcomes are reported per account / feed', () => {
  const db = freshDb();
  db.exec(`
    CREATE TABLE post_attempts (ts INTEGER, account TEXT, ok INTEGER, trimmed INTEGER, error TEXT);
    CREATE TABLE feed_fetches (ts INTEGER, feed TEXT, ok INTEGER, error TEXT);
  `);
  const p = db.prepare('INSERT INTO post_attempts VALUES (?, ?, ?, ?, ?)');
  p.run(NOW - 5 * MIN, 'bus.bsky.social', 1, 0, null);
  p.run(NOW - 4 * MIN, 'bus.bsky.social', 0, 0, 'grapheme too big');
  p.run(NOW - 3 * MIN, 'bus.bsky.social', 1, 1, null);
  p.run(NOW - 2 * 24 * 60 * MIN, 'train.bsky.social', 1, 0, null); // >24h ago
  const f = db.prepare('INSERT INTO feed_fetches VALUES (?, ?, ?, ?)');
  f.run(NOW - MIN, 'rail', 0, 'status code 500');
  f.run(NOW - 2 * MIN, 'rail', 0, 'status code 500');
  f.run(NOW - 20 * MIN, 'rail', 1, null);
  f.run(NOW - MIN, 'bus', 1, null);

  const pts = collectDbMetrics(db, { now: NOW });
  const bus = { account: 'bus.bsky.social' };
  assert.equal(find(pts, 'marta_posts_24h', { ...bus, result: 'ok' }).value, 2);
  assert.equal(find(pts, 'marta_posts_24h', { ...bus, result: 'failed' }).value, 1);
  assert.equal(find(pts, 'marta_posts_trimmed_24h', bus).value, 1);
  assert.equal(find(pts, 'marta_post_last_ok_age_seconds', bus).value, 180);
  assert.equal(find(pts, 'marta_posts_24h', { account: 'train.bsky.social' }), undefined);
  assert.equal(
    find(pts, 'marta_post_last_ok_age_seconds', { account: 'train.bsky.social' }).value,
    2 * 24 * 3600,
  );
  assert.equal(find(pts, 'marta_feed_fetches_10m', { feed: 'rail', result: 'error' }).value, 2);
  assert.equal(find(pts, 'marta_feed_fetches_10m', { feed: 'rail', result: 'ok' }).value, 0);
  assert.equal(find(pts, 'marta_feed_last_ok_fetch_age_seconds', { feed: 'rail' }).value, 1200);
});

test('oldest stored row per feed tracks retention', () => {
  const db = freshDb();
  const ins = db.prepare('INSERT INTO bus_observations (ts, route) VALUES (?, ?)');
  ins.run(NOW - 15 * 24 * 60 * MIN, '15');
  ins.run(NOW - MIN, '15');
  const pts = collectDbMetrics(db, { now: NOW, routeIndex: index });
  assert.equal(
    find(pts, 'marta_feed_oldest_row_age_seconds', { feed: 'bus' }).value,
    15 * 24 * 3600,
  );
});

test('site view buckets active incidents by source and age', () => {
  const { siteViewPoints } = require('../../bin/marta/export-metrics');
  const inc = (sources, ageH, active = true) => ({
    sources,
    lifecycle: { active, first_seen_ts: NOW - ageH * 3600e3 },
  });
  const pts = siteViewPoints(
    {
      incidents: [
        inc(['bot'], 25 * 24), // stuck thin-gap
        inc(['bot'], 0.5),
        inc(['marta'], 90 * 24), // long detour
        inc(['marta', 'bot'], 2),
        inc(['bot'], 100, false), // resolved: ignored
      ],
    },
    NOW,
  ).filter(Boolean);
  const v = (labels, name = 'marta_site_active_incidents_by_age') => find(pts, name, labels)?.value;
  assert.equal(v({ source: 'bot', age: 'gt7d' }), 1);
  assert.equal(v({ source: 'bot', age: 'lt1h' }), 1);
  assert.equal(v({ source: 'marta', age: 'gt7d' }), 1);
  assert.equal(v({ source: 'both', age: '1h-6h' }), 1);
  assert.equal(v({ source: 'both', age: 'gt7d' }), 0);
  assert.equal(
    v({ source: 'bot' }, 'marta_site_active_incident_oldest_age_seconds'),
    25 * 24 * 3600,
  );
});
