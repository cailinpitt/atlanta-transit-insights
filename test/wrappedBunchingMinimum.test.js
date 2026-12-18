const test = require('node:test');
const assert = require('node:assert/strict');
const { buildEpisodes, countable } = require('../scripts/wrapped/bunching-positions');

// Sightings of `ids` every 30 seconds through each [from, to] stretch of minutes.
const seen = (stretches, { ids = ['a', 'b'], mode = 'bus' } = {}) =>
  stretches.flatMap(([from, to]) =>
    Array.from({ length: Math.round((to - from) * 2) + 1 }, (_, i) => ({
      t: (from + i / 2) * 60_000,
      mode,
      route: '15',
      direction: '0',
      ids,
      spanFt: 100,
    })),
  );
const count = (detections) => countable(buildEpisodes(detections)).length;

test('buses need 10 minutes from first to last sighting, trains 5', () => {
  assert.equal(count(seen([[0, 10]])), 1);
  assert.equal(count(seen([[0, 9.5]])), 0);
  assert.equal(count(seen([[0, 5]], { mode: 'rail' })), 1);
  assert.equal(count(seen([[0, 4.5]], { mode: 'rail' })), 0);
});

test('a gap of up to 90 seconds counts as together', () => {
  assert.equal(
    count(
      seen([
        [0, 4],
        [5.5, 10],
      ]),
    ),
    1,
  );
  // A 2-minute gap is not counted: 4 + 4 minutes.
  assert.equal(
    count(
      seen([
        [0, 4],
        [6, 10],
      ]),
    ),
    0,
  );
});

test('after a short split, the stretches add up', () => {
  assert.equal(
    count(
      seen([
        [0, 6],
        [12, 16],
      ]),
    ),
    1,
  );
  // 4 + 4 minutes, though 18 pass from first to last.
  assert.equal(
    count(
      seen([
        [0, 4],
        [14, 18],
      ]),
    ),
    0,
  );
  assert.equal(
    buildEpisodes(
      seen([
        [0, 6],
        [12, 16],
      ]),
    )[0].togetherMs,
    10 * 60_000,
  );
});

test('stretches more than 10 minutes apart are never added together', () => {
  assert.equal(
    count(
      seen([
        [0, 9],
        [20, 29],
      ]),
    ),
    0,
  );
});

test('clusters sharing a vehicle are one bunch, and time seen twice counts once', () => {
  const relay = [...seen([[0, 6]]), ...seen([[6.5, 11]], { ids: ['b', 'c'] })];
  assert.equal(count(relay), 1);
  const overlapping = [
    ...seen([[0, 6]]),
    ...seen([[0, 6]], { ids: ['c', 'd'] }),
    ...seen([[6.5, 7]], { ids: ['a', 'b', 'c', 'd'] }),
  ];
  const [episode] = buildEpisodes(overlapping);
  assert.equal(episode.togetherMs, 7 * 60_000);
});
