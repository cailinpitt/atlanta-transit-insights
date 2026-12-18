// Where the timetable says trains should be. Line-level headway and active-trip
// counts can't tell "no train here" from "no train scheduled here": weeknight
// short turns (Red stops at Lindbergh Center, Green at Vine City) and the first
// trips of the day leave long stretches legitimately empty. This answers that
// per point on the line, from the per-trip table build-schedule-index.js writes
// under `index.rail`. Trips are interpolated linearly between their end points,
// which is close enough for rail.
const { projectToShape } = require('../bus/shapes');
const { dayTypeFor } = require('../bus/schedule');

const DAY_SEC = 24 * 60 * 60;
// Terminal stops can sit a little past the end of the line geometry.
const EDGE_SLACK_FT = 1500;
// A train this late has not "missed" its pass yet.
const PASS_GRACE_MS = 5 * 60 * 1000;
// Scheduled passes that must have gone missing before a stretch counts as cold.
const MIN_SCHEDULED_PASSES = 2;

function etSecondsOfDay(ts) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ts));
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return get('hour') * 3600 + get('minute') * 60 + get('second');
}

// The feed's N/S/E/W letter for a shape, from which way it runs.
function directionLetter(line, [fromLat, fromLon], [toLat, toLon]) {
  if (line === 'RED' || line === 'GOLD') return toLat > fromLat ? 'N' : 'S';
  return toLon > fromLon ? 'E' : 'W';
}

// Trips that could matter around `ts`, as absolute times and line distances.
// Includes yesterday's service day so after-midnight trips are seen. Returns
// null when the index predates `index.rail` (callers then skip the check).
function railTripsAround({ index, line, geom, ts }) {
  const data = index?.rail?.[line];
  if (!data || !geom) return null;
  const ends = new Map();
  for (const [shapeId, [from, to]] of Object.entries(data.shapes || {})) {
    const a = projectToShape(geom, from[0], from[1]);
    const b = projectToShape(geom, to[0], to[1]);
    if (!a || !b) continue;
    ends.set(shapeId, {
      fromFt: a.distFt,
      toFt: b.distFt,
      direction: directionLetter(line, from, to),
    });
  }
  const sec = etSecondsOfDay(ts);
  const midnight = ts - (ts % 1000) - sec * 1000;
  const out = [];
  for (const [offsetSec, day] of [
    [0, new Date(ts)],
    [-DAY_SEC, new Date(ts - DAY_SEC * 1000)],
  ]) {
    for (const [dep, arr, shapeId] of data.trips?.[dayTypeFor(day)] || []) {
      const e = ends.get(String(shapeId));
      if (!e) continue;
      out.push({
        ...e,
        depMs: midnight + (dep + offsetSec) * 1000,
        arrMs: midnight + (arr + offsetSec) * 1000,
      });
    }
  }
  return out;
}

function passTime(trip, distFt) {
  const lo = Math.min(trip.fromFt, trip.toFt);
  const hi = Math.max(trip.fromFt, trip.toFt);
  if (distFt < lo - EDGE_SLACK_FT || distFt > hi + EDGE_SLACK_FT || hi === lo) return null;
  const f = Math.max(0, Math.min(1, (distFt - trip.fromFt) / (trip.toFt - trip.fromFt)));
  return trip.depMs + f * (trip.arrMs - trip.depMs);
}

// How many trips were timetabled to pass `distFt` going `direction` in
// [sinceMs, untilMs]. A null direction counts both.
function scheduledPasses(trips, { direction, distFt, sinceMs, untilMs }) {
  let n = 0;
  for (const trip of trips) {
    if (direction && trip.direction !== direction) continue;
    const t = passTime(trip, distFt);
    if (t != null && t >= sinceMs && t <= untilMs) n++;
  }
  return n;
}

// Should a train have been by `distFt` often enough in the last `windowMs` that
// seeing none means something?
function isPointExpected(trips, { direction, distFt, now, windowMs }) {
  return (
    scheduledPasses(trips, {
      direction,
      distFt,
      sinceMs: now - windowMs,
      untilMs: now - PASS_GRACE_MS,
    }) >= MIN_SCHEDULED_PASSES
  );
}

module.exports = {
  directionLetter,
  railTripsAround,
  scheduledPasses,
  isPointExpected,
  PASS_GRACE_MS,
  MIN_SCHEDULED_PASSES,
};
