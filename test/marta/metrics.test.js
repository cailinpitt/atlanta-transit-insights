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
