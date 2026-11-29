const test = require('node:test');
const assert = require('node:assert/strict');
const Path = require('node:path');
const Database = require('better-sqlite3');

const {
  buildRouteIdIndex,
  toPublicRoute,
  loadRouteIdIndex,
  normalizeRealtimeRoutes,
} = require('../../src/marta/bus/routeIds');
const {
  planRewrites,
  applyRewrite,
  findOpenSilences,
  routeSpellings,
  planClears,
  countUpdates,
  dropUpdates,
} = require('../../scripts/marta/backfill-bus-route-ids');

// Shape of the post-2026-11-03 feed: route_id "29140" is public route 15.
const index = buildRouteIdIndex([
  { route_id: '29130', route_short_name: '1' },
  { route_id: '29140', route_short_name: '15' },
  { route_id: '29186', route_short_name: '121' },
]);

test('toPublicRoute maps internal route_id to the public number', () => {
  assert.equal(toPublicRoute('29140', index), '15');
  assert.equal(toPublicRoute('29186', index), '121');
});

test('toPublicRoute leaves public numbers and unknown values alone', () => {
  assert.equal(toPublicRoute('15', index), '15');
  assert.equal(toPublicRoute('99999', index), '99999');
  assert.equal(toPublicRoute(null, index), null);
  assert.equal(toPublicRoute('29140', null), '29140');
});

test('loadRouteIdIndex reads the static routes.txt', () => {
  const fixture = loadRouteIdIndex(Path.join(__dirname, 'fixtures', 'gtfs'));
  assert.equal(toPublicRoute('26903', fixture), '1');
  assert.ok(fixture.shortNames.has('2'));
});

test('normalizeRealtimeRoutes rewrites only realtimeRouteId', () => {
  const items = [
    { tripId: 't1', realtimeRouteId: '29140', lat: 1 },
    { tripId: 't2', realtimeRouteId: '1', lat: 2 },
    { tripId: 't3', realtimeRouteId: null, lat: 3 },
  ];
  const out = normalizeRealtimeRoutes(items, index);
  assert.deepEqual(
    out.map((v) => v.realtimeRouteId),
    ['15', '1', null],
  );
  assert.equal(out[0].tripId, 't1');
  assert.equal(out[1], items[1], 'unchanged items pass through by reference');
});

function freshDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE bus_observations (ts INTEGER NOT NULL, route TEXT NOT NULL, vehicle_id TEXT);
    CREATE TABLE bus_trip_status (ts INTEGER NOT NULL, trip_id TEXT NOT NULL, route TEXT);
    CREATE TABLE bus_cancellations (trip_id TEXT, service_date TEXT, route TEXT, first_seen_ts INTEGER);
    CREATE TABLE disruption_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL,
      line TEXT NOT NULL, direction TEXT, source TEXT NOT NULL,
      posted INTEGER NOT NULL DEFAULT 0, post_uri TEXT, evidence TEXT
    );
    CREATE TABLE incident_updates (
      id INTEGER PRIMARY KEY AUTOINCREMENT, disruption_id INTEGER NOT NULL, kind TEXT NOT NULL,
      line TEXT NOT NULL, direction TEXT, source TEXT NOT NULL, ts INTEGER NOT NULL,
      evidence TEXT, description TEXT, post_uri TEXT
    );
  `);
  return db;
}

const T0 = Date.parse('2026-11-03T22:33:03-05:00');
const MIN = 60_000;

test('route rewrite maps raw ids across hour batches and reports unknowns', () => {
  const db = freshDb();
  const ins = db.prepare('INSERT INTO bus_observations (ts, route) VALUES (?, ?)');
  ins.run(T0 - MIN, '15'); // pre-switch, already public
  ins.run(T0 + 0.5 * MIN, '29140');
  ins.run(T0 + 5 * 60 * MIN, '29140'); // a later hour batch
  ins.run(T0 + MIN, '29186');
  ins.run(T0 + MIN, '88888'); // not in static GTFS
  db.prepare('INSERT INTO bus_trip_status (ts, trip_id, route) VALUES (?, ?, ?)').run(
    T0,
    't',
    '29130',
  );
  db.prepare('INSERT INTO bus_cancellations (trip_id, route) VALUES (?, ?)').run('t', '29140');

  const plan = planRewrites(db, index);
  const obs = plan.find((p) => p.table === 'bus_observations');
  assert.equal(obs.rows, 3);
  assert.deepEqual(obs.unknown, [{ route: '88888', rows: 1 }]);
  for (const p of plan) applyRewrite(db, p);

  const routes = db.prepare('SELECT route FROM bus_observations ORDER BY ts, route').all();
  assert.deepEqual(
    routes.map((r) => r.route),
    ['15', '15', '121', '88888', '15'],
  );
  assert.equal(db.prepare('SELECT route FROM bus_trip_status').get().route, '1');
  assert.equal(db.prepare('SELECT route FROM bus_cancellations').get().route, '15');
  // Idempotent.
  assert.ok(planRewrites(db, index).every((p) => p.rows === 0));
});

test('planClears closes each stuck silence at its first real re-observation', async () => {
  const db = freshDb();
  const dis = db.prepare(
    'INSERT INTO disruption_events (ts, kind, line, source, posted, post_uri) VALUES (?, ?, ?, ?, ?, ?)',
  );
  dis.run(T0, 'bus', '15', 'observed-thin', 1, 'at://a'); // stuck by the switch
  dis.run(T0 - 4 * 60 * MIN, 'bus', '1', 'observed-thin', 1, 'at://b'); // archived re-observation
  dis.run(T0, 'bus', '121', 'observed-thin', 1, 'at://c'); // never seen again
  dis.run(T0, 'bus', '2', 'observed-thin', 1, 'at://d');
  dis.run(T0 + MIN, 'bus', '2', 'observed-clear', 0, null); // already cleared
  dis.run(T0 + 30 * 24 * 60 * MIN, 'bus', '15', 'observed-thin', 1, 'at://e'); // outside window

  // SQLite only holds the hot window, days later.
  db.prepare('INSERT INTO bus_observations (ts, route) VALUES (?, ?)').run(
    T0 + 12 * 24 * 60 * MIN,
    '15',
  );
  db.prepare('INSERT INTO bus_observations (ts, route) VALUES (?, ?)').run(
    T0 + 12 * 24 * 60 * MIN,
    '1',
  );
  const archive = { 15: T0 + 30_000, 1: T0 + 2 * MIN };
  const findInParquet = async (spellings) => {
    assert.ok(spellings.length >= 2, 'searches both spellings');
    return archive[spellings[0]] ?? null;
  };

  const window = { sinceTs: T0 - 24 * 60 * MIN, untilTs: T0 + 24 * 60 * MIN };
  assert.equal(findOpenSilences(db, window).length, 3);
  const plans = await planClears(db, index, { ...window, findInParquet });
  const byLine = Object.fromEntries(plans.map((p) => [p.line, p]));
  assert.equal(byLine['15'].clearTs, T0 + 30_000);
  assert.equal(byLine['15'].via, 'parquet');
  assert.equal(byLine['1'].clearTs, T0 + 2 * MIN);
  assert.equal(byLine['121'].clearTs, null);
  assert.equal(byLine['2'], undefined);
});

test('planClears falls back to SQLite when the archive has nothing', async () => {
  const db = freshDb();
  db.prepare(
    'INSERT INTO disruption_events (ts, kind, line, source, posted, post_uri) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(T0, 'bus', '15', 'observed-thin', 1, 'at://a');
  db.prepare('INSERT INTO bus_observations (ts, route) VALUES (?, ?)').run(T0 + 5 * MIN, '15');
  const plans = await planClears(db, index, {
    sinceTs: T0 - MIN,
    untilTs: T0 + MIN,
    findInParquet: async () => null,
  });
  assert.equal(plans[0].clearTs, T0 + 5 * MIN);
  assert.equal(plans[0].via, 'sqlite');
});

test('routeSpellings lists the public number and its route ids', () => {
  assert.deepEqual(routeSpellings(index, '15'), ['15', '29140']);
});

test("dropUpdates removes only the given incidents' progress updates", () => {
  const db = freshDb();
  const upd = db.prepare(
    "INSERT INTO incident_updates (disruption_id, kind, line, source, ts) VALUES (?, 'bus', ?, 'observed-thin', ?)",
  );
  upd.run(1, '15', T0 + 60 * MIN);
  upd.run(1, '15', T0 + 120 * MIN);
  upd.run(2, '1', T0 + 60 * MIN);
  upd.run(3, '121', T0 + 60 * MIN); // not closed: kept
  assert.equal(countUpdates(db, [1, 2]), 3);
  assert.equal(dropUpdates(db, [1, 2]), 3);
  assert.deepEqual(
    db
      .prepare('SELECT disruption_id FROM incident_updates')
      .all()
      .map((r) => r.disruption_id),
    [3],
  );
  assert.equal(dropUpdates(db, []), 0);
});
