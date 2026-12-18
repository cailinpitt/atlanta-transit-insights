const test = require('node:test');
const assert = require('node:assert/strict');
const {
  railTripsAround,
  isPointExpected,
  scheduledPasses,
} = require('../../src/marta/rail/serviceSchedule');

// A straight north-south "Red line": end to end is about 36,000 ft, and the
// short turn stops halfway.
const SOUTH = [33.7, -84.4];
const MID = [33.75, -84.4];
const NORTH = [33.8, -84.4];
const geom = {
  points: [
    { lat: SOUTH[0], lon: SOUTH[1], distFt: 0 },
    { lat: NORTH[0], lon: NORTH[1], distFt: 36_400 },
  ],
  lengthFt: 36_400,
};

const at = (h, m) => h * 3600 + m * 60;
const trips = [];
// Full-length southbound trips through 8 PM, short turns after 9 PM.
for (let t = at(5, 0); t < at(20, 0); t += 15 * 60) trips.push([t, t + 20 * 60, 'full']);
for (let t = at(21, 0); t < at(24, 0); t += 20 * 60) trips.push([t, t + 10 * 60, 'short']);
const index = {
  rail: {
    RED: { shapes: { full: [NORTH, SOUTH], short: [NORTH, MID] }, trips: { weekday: trips } },
  },
};

// Monday 2026-12-14, Eastern.
const et = (hhmm) => Date.parse(`2026-12-14T${hhmm}:00-05:00`);
const expected = (hhmm, distFt) =>
  isPointExpected(railTripsAround({ index, line: 'RED', geom, ts: et(hhmm) }), {
    direction: 'S',
    distFt,
    now: et(hhmm),
    windowMs: 50 * 60 * 1000,
  });

test('a short-turned tail is not expected to have trains', () => {
  assert.equal(expected('22:30', 27_000), true, 'north half still runs');
  assert.equal(expected('22:30', 9_000), false, 'south half does not');
  assert.equal(expected('14:00', 9_000), true);
});

test('nothing is expected before the first trips have had time to arrive', () => {
  assert.equal(expected('05:12', 9_000), false);
  assert.equal(expected('06:00', 9_000), true);
});

test('only trips in the asked direction count', () => {
  const t = railTripsAround({ index, line: 'RED', geom, ts: et('14:00') });
  const window = { distFt: 18_000, sinceMs: et('13:00'), untilMs: et('14:00') };
  assert.equal(scheduledPasses(t, { ...window, direction: 'N' }), 0);
  assert.ok(scheduledPasses(t, { ...window, direction: 'S' }) >= 3);
});

test('an index without rail trips skips the check', () => {
  assert.equal(railTripsAround({ index: {}, line: 'RED', geom, ts: et('14:00') }), null);
});
