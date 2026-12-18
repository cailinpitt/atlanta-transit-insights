const test = require('node:test');
const assert = require('node:assert/strict');
const { detectRailBunching } = require('../../src/marta/rail/bunching');
const { detectRailGaps } = require('../../src/marta/rail/gaps');
const { railGhostsFromObservations } = require('../../src/marta/rail/ghosts');
const { latestTrainPositions } = require('../../src/marta/rail/trains');

// --- bunching ---
const train = (distFt, id, over = {}) => ({
  line: 'RED',
  direction: 'N',
  trainId: id,
  distFt,
  lat: 33.75,
  lon: -84.39,
  ...over,
});

test('rail bunching clusters trains within the threshold', () => {
  const b = detectRailBunching([train(10_000, 'a'), train(11_500, 'b')]); // 1500 ft < 2640
  assert.equal(b.length, 1);
  assert.equal(b[0].trains.length, 2);
  assert.equal(b[0].line, 'RED');
});

test('opposite-moving trains passing each other are not bunched', () => {
  const b = detectRailBunching([
    train(10_000, 'a', { motionSign: 1 }),
    train(11_500, 'b', { motionSign: -1 }),
  ]);
  assert.equal(b.length, 0);
});

test('an opposite-moving train mixed into a same-direction cluster is excluded, not counted', () => {
  // Two northbound trains genuinely bunched, plus one passing the other way.
  const b = detectRailBunching([
    train(10_000, 'a', { motionSign: 1 }),
    train(10_800, 'b', { motionSign: -1 }), // passing southbound — must be dropped
    train(11_500, 'c', { motionSign: 1 }),
  ]);
  assert.equal(b.length, 1);
  assert.deepEqual(b[0].trains.map((t) => t.trainId).sort(), ['a', 'c']);
});

test('rail trains beyond the threshold are not bunched', () => {
  assert.deepEqual(detectRailBunching([train(10_000, 'a'), train(15_000, 'b')]), []);
});

test('rail bunching rejects a geographically impossible cluster', () => {
  const far = train(11_500, 'b', { lat: 33.95 }); // ~14 mi off in geo, close in distFt
  assert.deepEqual(detectRailBunching([train(10_000, 'a'), far]), []);
});

test('rail bunching ranks the bigger cluster first', () => {
  const trains = [
    train(10_000, 'a'),
    train(11_000, 'b'),
    train(12_000, 'c'), // RED/N cluster of 3
    { ...train(20_000, 'd'), direction: 'S' },
    { ...train(21_000, 'e'), direction: 'S' }, // RED/S cluster of 2
  ];
  const b = detectRailBunching(trains);
  assert.equal(b.length, 2);
  assert.equal(b[0].trains.length, 3);
  assert.equal(b[0].direction, 'N');
});

test('a train laying over at a terminal does not bunch with an arriving train', () => {
  // terminalZoneFt(100k) = 1500. The layover (distFt 200) is inside the north
  // turnback zone, so it's dropped before clustering; the arriving train (2000)
  // is then alone — no false bunch, even though they're within the threshold.
  const LEN = 100_000;
  const b = detectRailBunching([
    train(200, 'layover', { lengthFt: LEN }),
    train(2000, 'arriving', { lengthFt: LEN }),
  ]);
  assert.deepEqual(b, []);
});

test('a layover at the far-end terminal does not bunch with an arriving train', () => {
  const LEN = 100_000;
  const b = detectRailBunching([
    train(LEN - 200, 'layover', { lengthFt: LEN }),
    train(LEN - 2000, 'arriving', { lengthFt: LEN }),
  ]);
  assert.deepEqual(b, []);
});

test('a real same-line cluster just past the terminal zone still bunches', () => {
  const LEN = 100_000;
  const b = detectRailBunching([
    train(2000, 'a', { lengthFt: LEN }),
    train(3200, 'b', { lengthFt: LEN }),
  ]);
  assert.equal(b.length, 1);
  assert.deepEqual(b[0].trains.map((t) => t.trainId).sort(), ['a', 'b']);
});

// --- gaps ---
const LEN = 100_000;
const gapLookups = (headwayMin) => ({
  now: Date.now(),
  headwayFor: () => headwayMin,
  lengthFor: () => LEN,
});

test('a wide rail gap past the ratio + floor fires', () => {
  // 5-min headway, 40_000 ft apart ≈ 15.2 min ≈ 3.0× → gap.
  const gaps = detectRailGaps([train(20_000, 'a'), train(60_000, 'b')], gapLookups(5));
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].leading.trainId, 'b');
  assert.ok(gaps[0].ratio >= 2.5);
});

test('normal rail spacing does not fire', () => {
  // 10-min headway, 20_000 ft ≈ 7.6 min < 12-min floor.
  assert.deepEqual(detectRailGaps([train(20_000, 'a'), train(40_000, 'b')], gapLookups(10)), []);
});

test('rail trains in the terminal zone are excluded', () => {
  assert.deepEqual(detectRailGaps([train(500, 'a'), train(60_000, 'b')], gapLookups(5)), []);
});

// --- ghosts ---
const MON_11 = new Date('2026-06-15T15:00:00Z'); // Monday 11:00 ET
const railIndex = {
  routes: {
    RED: {
      0: { headways: { weekday: { 11: 6 } }, activeByHour: { weekday: { 10: 8, 11: 8 } } },
      1: { headways: { weekday: { 11: 6 } }, activeByHour: { weekday: { 10: 8, 11: 8 } } },
    },
  },
};
function railObs(counts, { line = 'RED', startTs = MON_11.getTime() } = {}) {
  const rows = [];
  counts.forEach((c, i) => {
    const ts = startTs + i * 10 * 60_000;
    for (let k = 0; k < c; k++) rows.push({ ts, train_id: `t${k}`, line });
  });
  return rows;
}

test('rail ghost fires when observed trains fall below the line schedule', () => {
  // Line scheduled active = 8+8 = 16; observed 4 across 6 snapshots → missing 12.
  const events = railGhostsFromObservations(railObs([4, 4, 4, 4, 4, 4]), {
    index: railIndex,
    now: MON_11.getTime(),
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].route, 'RED');
  assert.equal(events[0].expectedActive, 16);
  assert.equal(events[0].observedActive, 4);
});

test('full rail service does not ghost', () => {
  const events = railGhostsFromObservations(railObs([15, 15, 15, 15, 15, 15]), {
    index: railIndex,
    now: MON_11.getTime(),
  });
  assert.equal(events.length, 0);
});

// --- latestTrainPositions ---
function straightShape(distPerVertex, n) {
  const points = [];
  for (let i = 0; i < n; i++)
    points.push({ lat: 33.75, lon: -84.4 + i * 0.01, distFt: i * distPerVertex });
  return { line: 'RED', points, lengthFt: (n - 1) * distPerVertex };
}
const lineGeom = new Map([['RED', straightShape(600, 30)]]);
const V = lineGeom.get('RED').points;

test('latestTrainPositions keeps the freshest fix per train and drops stale ones', () => {
  const now = 1_781_000_000_000;
  const rows = [
    { ts: now - 60_000, train_id: 'a', line: 'RED', direction: 'N', lat: V[3].lat, lon: V[3].lon },
    { ts: now - 1_000, train_id: 'a', line: 'RED', direction: 'N', lat: V[5].lat, lon: V[5].lon },
    {
      ts: now - 10 * 60_000,
      train_id: 'b',
      line: 'RED',
      direction: 'N',
      lat: V[8].lat,
      lon: V[8].lon,
    },
  ];
  const out = latestTrainPositions(rows, lineGeom, { now });
  assert.equal(out.length, 1, 'b is stale (>3 min), a deduped to its latest');
  assert.equal(out[0].trainId, 'a');
  assert.ok(Math.abs(out[0].distFt - 3000) < 50, 'used the fresher vertex-5 fix');
});

test('latestTrainPositions can drop a freshly polled row with an old feed timestamp', () => {
  const now = 1_781_000_000_000;
  const row = (id, ageMs) => ({
    ts: now - 1_000,
    event_ts: ageMs == null ? null : now - ageMs,
    train_id: id,
    line: 'RED',
    direction: 'N',
    lat: V[3].lat,
    lon: V[3].lon,
  });
  const rows = [row('fresh', 30_000), row('frozen', 5 * 60_000), row('unstamped', null)];
  const ids = (opts) =>
    latestTrainPositions(rows, lineGeom, { now, ...opts }).map((t) => t.trainId);
  assert.deepEqual(ids(), ['fresh', 'frozen', 'unstamped']);
  assert.deepEqual(ids({ maxReportAgeMs: 3 * 60_000 }), ['fresh', 'unstamped']);
});

test('ramping service is judged against the hour the window covers', () => {
  // 11:07 window is mostly 10 o'clock service (4 + 4), not the 8 + 8 of 11:30.
  const index = {
    routes: {
      RED: {
        0: { headways: { weekday: { 11: 6 } }, activeByHour: { weekday: { 10: 4, 11: 8 } } },
        1: { headways: { weekday: { 11: 6 } }, activeByHour: { weekday: { 10: 4, 11: 8 } } },
      },
    },
  };
  const now = MON_11.getTime() + 7 * 60_000;
  const obs = railObs([8, 8, 9, 9, 9, 10], { startTs: now - 55 * 60_000 });
  assert.deepEqual(railGhostsFromObservations(obs, { index, now }), []);
});

test('two ids reporting from one spot are one train, not a bunch', () => {
  assert.deepEqual(detectRailBunching([train(10_000, 'a'), train(10_000, 'b')]), []);
});
