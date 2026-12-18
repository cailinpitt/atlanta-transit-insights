#!/usr/bin/env node
// Year-in-review bunching census from the public Parquet position archive.
//
//   node scripts/wrapped/bunching-positions.js [--year 2026] [--cache DIR] [--out FILE]
//
// Replays the live bus and rail bunching detectors over every archived minute,
// then counts each bunch once (see buildEpisodes). Read-only against the public
// data origin. Run bunching-posts.js first to include the posted comparison.
// --detections FILE saves the replay there, or reuses it if the file exists.
//
// What counts as a bunch here (the same rule as Chicago's census; posted
// bunches are single snapshots and are not held to it):
//   * the detector finds vehicles together on one route and direction, checked
//     every 30 seconds;
//   * clusters that share a vehicle are one bunch, and so is a bunch that splits
//     and re-forms within 10 minutes;
//   * each stretch is measured first to last sighting (gaps of up to 90 seconds
//     count as together) and the stretches add up. Longer gaps are not counted;
//   * buses need 10 minutes in total, trains 5.
//
// Not replayed: cooldowns, daily post caps and cross-route suppression, which
// decide what gets posted, not what is bunched. Multi-route pileups are not
// bunches here.
const Fs = require('node:fs');
const Path = require('node:path');
const Crypto = require('node:crypto');
const Os = require('node:os');
const { execFileSync } = require('node:child_process');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { DuckDBInstance } = require('@duckdb/node-api');
const { loadGtfs } = require('../../src/marta/gtfs');
const { loadShapes, projectObservation } = require('../../src/marta/bus/shapes');
const {
  detectAllBunching,
  addMotionSigns,
  findParkedBusVids,
  TERMINAL_DIST_FT,
  STALE_MS,
} = require('../../src/marta/bus/bunching');
const railLines = require('../../src/marta/rail/lines');
const { buildLineGeometry } = railLines;
// Trains report the same spots over and over, and projecting is most of the
// replay's run time. Must happen before rail/trains.js is loaded.
const projectTrain = railLines.projectTrain;
const projected = new Map();
railLines.projectTrain = (lineGeom, o) => {
  const key = `${o.line}|${o.lat}|${o.lon}`;
  if (!projected.has(key)) projected.set(key, projectTrain(lineGeom, o));
  return projected.get(key);
};
const { railBunchesFromObservations } = require('../../src/marta/rail/bunching');
const { terminalZoneFt } = require('../../src/shared/geo');
const { GTFS_URL, loadManifest, download, fetchBytes } = require('./positions-stats');

const ROOT = Path.join(__dirname, '..', '..');
const WEB = Path.join(ROOT, '..', 'atlanta-transit-alerts');
const TZ = 'America/New_York';
const MIN = 60_000;
const TICK_MS = MIN / 2; // the bus poll interval
// A bunch that separates and re-forms within this long is the same bunch.
const REFORM_MS = 10 * MIN;
// Sightings this close together are one unbroken stretch.
const DROPOUT_MS = 90_000;
// Only a vehicle in the latest poll counts as seen. The live detectors carry a
// last fix for 3 minutes, which here would bridge gaps well past DROPOUT_MS.
const FRESH_MS = 45_000;
const MIN_TOGETHER_MS = { bus: 10 * MIN, rail: 5 * MIN };
// MARTA's earlier static schedules, needed to place trips run before the current
// booking. Pinned Internet Archive captures of MARTA's own file.
const ARCHIVED_GTFS = [
  `http://web.archive.org/web/20261022001612id_/${GTFS_URL}`, // 2026-08-22 to 12-11
];
const GTFS_FILES = ['routes.txt', 'trips.txt', 'shapes.txt', 'stops.txt', 'calendar.txt'];

const TICKS_PER_HOUR = (60 * MIN) / TICK_MS;
const hourFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ,
  hour: '2-digit',
  hourCycle: 'h23',
});
const dayFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const etHour = (ts) => Number(hourFmt.format(ts)) % 24;
const etDay = (ts) => dayFmt.format(ts);

// ---- Episodes --------------------------------------------------------------

// detections: [{ t, mode, route, direction, ids, spanFt, lat, lon }]. One
// episode is a run of detections on the same route and direction that share a vehicle,
// with no break longer than reformMs. A vehicle joining grows the bunch; two
// bunches that merge were one. `togetherMs` is the time the episode was
// actually seen (what the minimum applies to); `pairMs` is the longest any one
// pair spent together, used for "stayed together longest".
function buildEpisodes(detections, reformMs = REFORM_MS) {
  const open = new Map();
  const out = new Set();
  for (const d of [...detections].sort((a, b) => a.t - b.t)) {
    const key = `${d.mode}|${d.route}|${d.direction}`;
    const live = (open.get(key) ?? []).filter((e) => d.t - e.last <= reformMs);
    const hits = live.filter((e) => d.ids.some((id) => e.ids.has(id)));
    let ep = hits[0];
    if (!ep) {
      ep = {
        mode: d.mode,
        route: d.route,
        direction: d.direction,
        ids: new Set(),
        first: d.t,
        last: d.t,
        peak: d,
        pairs: new Map(),
        spans: [],
        pairMs: 0,
      };
      out.add(ep);
      live.push(ep);
    }
    for (const other of hits.slice(1)) {
      for (const id of other.ids) ep.ids.add(id);
      for (const [k, v] of other.pairs) {
        if (!ep.pairs.has(k) || ep.pairs.get(k).ms < v.ms) ep.pairs.set(k, v);
      }
      ep.first = Math.min(ep.first, other.first);
      ep.spans.push(...other.spans);
      if (other.pairMs > ep.pairMs) {
        ep.pairMs = other.pairMs;
        ep.pair = other.pair;
      }
      if (other.peak.ids.length > ep.peak.ids.length) ep.peak = other.peak;
      out.delete(other);
      live.splice(live.indexOf(other), 1);
    }
    const span = ep.spans.find((x) => d.t >= x[0] && d.t - x[1] <= DROPOUT_MS);
    if (span) span[1] = Math.max(span[1], d.t);
    else ep.spans.push([d.t, d.t]);
    ep.last = d.t;
    for (const id of d.ids) ep.ids.add(id);
    if (d.ids.length > ep.peak.ids.length) ep.peak = d;
    // Per pair, so a relay of different vehicles can't add up to the minimum.
    const sorted = [...d.ids].sort();
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const k = `${sorted[i]}+${sorted[j]}`;
        let pair = ep.pairs.get(k);
        if (!pair || d.t - pair.end > reformMs) {
          pair = { ids: [sorted[i], sorted[j]], start: d.t, end: d.t, ms: 0 };
          ep.pairs.set(k, pair);
        }
        if (d.t - pair.end <= DROPOUT_MS) pair.ms += d.t - pair.end;
        pair.end = d.t;
        if (pair.ms >= ep.pairMs) {
          ep.pairMs = pair.ms;
          ep.pair = { ...pair };
        }
      }
    }
    open.set(key, live);
  }
  return [...out].map(({ spans, pairs, ...e }) => ({ ...e, togetherMs: covered(spans) }));
}

// Total time covered by the sighting spans, not counting the breaks between them.
function covered(spans) {
  let total = 0;
  let to = Number.NEGATIVE_INFINITY;
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (start - to > DROPOUT_MS) total += end - start;
    else total += Math.max(0, end - to);
    to = Math.max(to, end);
  }
  return total;
}

const countable = (episodes, minMs) =>
  episodes.filter((e) => e.togetherMs >= (minMs ?? MIN_TOGETHER_MS[e.mode]));

// ---- Replay (one day per worker task) --------------------------------------

// What bin/marta/bus/bunching.js does with a 3-minute window of observations.
function busTick(rows, now, { gtfs, shapes, cache }) {
  const projected = [];
  const latest = new Map();
  for (const o of rows) {
    latest.set(o.vehicleId, o);
    const key = `${o.tripId}|${o.lat}|${o.lon}`;
    if (!cache.has(key)) cache.set(key, projectObservation(o, { gtfs, shapes }));
    const p = cache.get(key);
    if (p) projected.push({ vehicleId: o.vehicleId, distFt: p.distFt, ts: o.ts });
  }
  const vehicles = [];
  for (const o of latest.values()) {
    const p = cache.get(`${o.tripId}|${o.lat}|${o.lon}`);
    if (!p) continue;
    const trip = gtfs.tripsById.get(o.tripId);
    vehicles.push({
      shapeId: p.shapeId,
      distFt: p.distFt,
      route: gtfs.routesById.get(trip.route_id)?.route_short_name ?? null,
      direction: trip.direction_id,
      vehicleId: o.vehicleId,
      tmstmp: o.ts,
      lat: o.lat,
      lon: o.lon,
    });
  }
  addMotionSigns(vehicles, projected);
  let parked;
  const current = vehicles.filter((v) => now - v.tmstmp <= FRESH_MS);
  const bunches = detectAllBunching(current, now).filter((b) => {
    parked ??= findParkedBusVids(projected);
    const moving = b.vehicles.filter((v) => !parked.has(v.vehicleId)).length;
    const lengthFt = shapes.get(b.shapeId)?.lengthFt ?? 0;
    const dists = b.vehicles.map((v) => v.distFt);
    const zone = terminalZoneFt(lengthFt);
    const terminal =
      Math.min(...dists) < Math.max(zone, TERMINAL_DIST_FT) || lengthFt - Math.max(...dists) < zone;
    return moving >= 2 && !terminal;
  });
  return { vehicles, bunches };
}

async function replayDay({ date, files, gtfsDir, gaps }) {
  const gtfs = loadGtfs(gtfsDir);
  const shapes = loadShapes(gtfsDir);
  const lineGeom = buildLineGeometry(gtfs, shapes);
  const conn = await (await DuckDBInstance.create(':memory:')).connect();
  await conn.run('SET threads=1');
  const read = async (sql) => {
    const r = await conn.runAndReadAll(sql);
    const names = r.columnNames();
    return r
      .getRows()
      .map((row) =>
        Object.fromEntries(row.map((v, i) => [names[i], typeof v === 'bigint' ? Number(v) : v])),
      );
  };
  const bus = await read(
    `SELECT ts, trip_id AS "tripId", vehicle_id AS "vehicleId", lat, lon FROM read_parquet('${files.bus}') WHERE vehicle_id IS NOT NULL ORDER BY ts`,
  );
  const rail = await read(
    `SELECT ts, train_id AS "trainId", line, direction, lat, lon, delay_sec AS "delaySec" FROM read_parquet('${files.rail}') WHERE lat IS NOT NULL AND lon IS NOT NULL ORDER BY ts`,
  );
  const stats = {
    bus_rows: bus.length,
    bus_rows_unknown_trip: bus.filter((o) => !gtfs.tripsById.has(o.tripId)).length,
    bus_gap_minutes: 0,
    rail_gap_minutes: 0,
  };
  const inGap = (feed, t) =>
    gaps.some((g) => g.feeds.includes(feed) && t >= g.start && t - STALE_MS < g.end);
  const detections = [];
  const service = { bus: {}, rail: {} }; // route -> vehicle-minutes by hour
  const serve = (mode, route, hour) => {
    service[mode][route] ??= Array(24).fill(0);
    service[mode][route][hour]++;
  };
  const cache = new Map();
  const windowOf = (rows) => {
    let lo = 0;
    let hi = 0;
    return (t) => {
      while (hi < rows.length && rows[hi].ts <= t) hi++;
      while (lo < hi && rows[lo].ts < t - STALE_MS) lo++;
      return rows.slice(lo, hi);
    };
  };
  const busWindow = windowOf(bus);
  const railWindow = windowOf(rail);
  const start = Math.ceil((bus[0]?.ts ?? rail[0]?.ts ?? 0) / TICK_MS) * TICK_MS;
  const end = Math.max(bus.at(-1)?.ts ?? 0, rail.at(-1)?.ts ?? 0);
  for (let t = start; t <= end; t += TICK_MS) {
    const hour = etHour(t);
    const busRows = busWindow(t);
    const railRows = railWindow(t);
    if (inGap('bus', t)) stats.bus_gap_minutes += TICK_MS / MIN;
    else {
      const { vehicles, bunches } = busTick(busRows, t, { gtfs, shapes, cache });
      for (const v of vehicles) if (t - v.tmstmp < STALE_MS) serve('bus', v.route, hour);
      for (const b of bunches) {
        const lead = b.vehicles.at(-1);
        detections.push({
          t,
          mode: 'bus',
          route: b.route,
          direction: lead.direction,
          ids: b.vehicles.map((v) => String(v.vehicleId)),
          spanFt: Math.round(b.spanFt),
          lat: lead.lat,
          lon: lead.lon,
        });
      }
    }
    if (inGap('rail', t)) stats.rail_gap_minutes += TICK_MS / MIN;
    else {
      const seen = new Set(railRows.map((o) => `${o.line}|${o.direction}|${o.trainId}`));
      for (const k of seen) serve('rail', k.split('|')[0].toLowerCase(), hour);
      for (const b of railBunchesFromObservations(
        railRows.filter((o) => t - o.ts <= FRESH_MS),
        { lineGeom, now: t },
      )) {
        detections.push({
          t,
          mode: 'rail',
          route: b.line.toLowerCase(),
          direction: b.direction,
          ids: b.trains.map((v) => String(v.trainId)),
          spanFt: Math.round(b.spanFt),
          lat: b.trains.at(-1).lat,
          lon: b.trains.at(-1).lon,
        });
      }
    }
  }
  return { date, detections, service, stats };
}

// ---- Schedules --------------------------------------------------------------

async function loadSchedules(cache) {
  const out = [];
  // Archived captures first; MARTA's live file covers whatever they don't.
  for (const url of [...ARCHIVED_GTFS, GTFS_URL]) {
    const tag = Crypto.createHash('sha1').update(url).digest('hex').slice(0, 10);
    const dir = Path.join(cache, 'schedules', tag);
    if (!Fs.existsSync(Path.join(dir, 'x', 'trips.txt'))) {
      Fs.mkdirSync(Path.join(dir, 'x'), { recursive: true });
      const zip = Path.join(dir, 'gtfs.zip');
      Fs.writeFileSync(zip, await fetchBytes(url));
      execFileSync('unzip', ['-o', '-q', zip, ...GTFS_FILES, '-d', Path.join(dir, 'x')]);
    }
    const [head, ...rows] = Fs.readFileSync(Path.join(dir, 'x', 'calendar.txt'), 'utf8')
      .trim()
      .split(/\r?\n/);
    const cols = head.split(',');
    const pick = (name) => rows.map((r) => r.split(',')[cols.indexOf(name)]).sort();
    out.push({
      dir: Path.join(dir, 'x'),
      from: pick('start_date')[0],
      to: pick('end_date').at(-1),
    });
  }
  return out;
}

// ---- Summary ----------------------------------------------------------------

const round = (n, p = 1) => Math.round(n * 10 ** p) / 10 ** p;

function describe(e) {
  return {
    route: e.route,
    direction: e.direction,
    date: etDay(e.first),
    start_ts: e.first,
    minutes: Math.round((e.last - e.first) / MIN),
    peak: e.peak.ids.length,
    peak_ts: e.peak.t,
    peak_span_ft: e.peak.spanFt,
    peak_vehicles: e.peak.ids,
    lat: e.peak.lat,
    lon: e.peak.lon,
    together_minutes: Math.round(e.togetherMs / MIN),
    pair_minutes: Math.round(e.pairMs / MIN),
    pair: e.pair,
  };
}

// Posted bunches inside the census window that the replay also finds: same
// route, a shared vehicle, within 10 minutes.
function matchPosts(posts, episodes, from) {
  const byRoute = new Map();
  for (const e of episodes) {
    if (!byRoute.has(e.route)) byRoute.set(e.route, []);
    byRoute.get(e.route).push(e);
  }
  const inWindow = posts.filter((p) => etDay(p.ts) >= from.from && etDay(p.ts) <= from.to);
  const found = inWindow.filter((p) =>
    (byRoute.get(p.route) ?? []).some(
      (e) =>
        p.ts >= e.first - REFORM_MS &&
        p.ts <= e.last + REFORM_MS &&
        p.vehicles.some((v) => e.ids.has(v)),
    ),
  );
  return { posts: inWindow.length, found: found.length };
}

function summarizeMode(mode, detections, service, window) {
  const mine = detections.filter((d) => d.mode === mode);
  const all = buildEpisodes(mine);
  const episodes = countable(all);
  const byHour = Array(24).fill(0);
  const byMonth = {};
  const bySize = {};
  const byRoute = new Map();
  for (const e of episodes) {
    byHour[etHour(e.first)]++;
    const month = etDay(e.first).slice(0, 7);
    byMonth[month] = (byMonth[month] ?? 0) + 1;
    bySize[e.peak.ids.length] = (bySize[e.peak.ids.length] ?? 0) + 1;
    byRoute.set(e.route, (byRoute.get(e.route) ?? 0) + 1);
  }
  const hoursOf = (route) =>
    (service[mode][route] ?? []).reduce((a, b) => a + b, 0) / TICKS_PER_HOUR;
  const hourService = Array(24).fill(0);
  for (const hours of Object.values(service[mode])) {
    hours.forEach((n, h) => {
      hourService[h] += n / TICKS_PER_HOUR;
    });
  }
  const top = (key) => [...episodes].sort((a, b) => key(b) - key(a) || a.first - b.first);
  return {
    total: episodes.length,
    window,
    sensitivity: Object.fromEntries([
      ...[5, 10, 15].map((m) => [`together_${m}_min`, countable(all, m * MIN).length]),
      ...[5, 15].map((m) => [`reform_${m}_min`, countable(buildEpisodes(mine, m * MIN)).length]),
      ['no_minimum', all.length],
    ]),
    by_month: byMonth,
    by_size: bySize,
    by_hour: byHour,
    vehicle_hours_by_hour: hourService.map(Math.round),
    routes: [...byRoute]
      .map(([route, n]) => ({
        route,
        bunches: n,
        vehicle_hours: Math.round(hoursOf(route)),
        per_100_vehicle_hours: round((n / hoursOf(route)) * 100),
      }))
      .sort((a, b) => b.bunches - a.bunches || a.route.localeCompare(b.route)),
    biggest: top((e) => e.peak.ids.length * 1e9 - e.peak.spanFt)
      .slice(0, 12)
      .map(describe),
    min_together_minutes: MIN_TOGETHER_MS[mode] / MIN,
    longest: top((e) => e.pairMs)
      .slice(0, 12)
      .map(describe),
    episodes,
    all,
  };
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

async function replay(tasks) {
  console.log(`bunching: replaying ${tasks.length} days`);
  const results = [];
  const queue = [...tasks];
  const runWorker = async () => {
    for (let task = queue.shift(); task; task = queue.shift()) {
      results.push(
        await new Promise((resolve, reject) => {
          const w = new Worker(__filename, { workerData: task });
          w.once('message', resolve);
          w.once('error', reject);
          w.once('exit', (code) => code && reject(new Error(`worker exit ${code}`)));
        }),
      );
      if (results.length % 10 === 0) console.log(`  ${results.length}/${tasks.length}`);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(12, Os.cpus().length - 1)) }, runWorker),
  );
  results.sort((a, b) => a.date.localeCompare(b.date));
  return results;
}

async function main() {
  const year = Number(arg('year', '2026'));
  const cache = Path.resolve(
    arg('cache', process.env.WRAPPED_CACHE || Path.join(ROOT, 'tmp', 'wrapped-positions')),
  );
  const out = Path.resolve(
    arg('out', Path.join(WEB, 'scripts', 'wrapped', `bunching-positions-${year}.json`)),
  );
  Fs.mkdirSync(cache, { recursive: true });
  const { pointer, manifest } = await loadManifest();
  const days = manifest.days
    .filter((d) => d.date.startsWith(`${year}-`))
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!days.length) throw new Error(`no archived days for ${year}`);
  await download(
    cache,
    days.flatMap((d) => [d.files.bus, d.files.rail]),
  );
  const schedules = await loadSchedules(cache);
  const gaps = manifest.known_gaps.map((g) => ({
    feeds: g.feeds,
    start: Date.parse(g.start),
    end: Date.parse(g.end),
  }));
  const tasks = days.map((d) => {
    const ymd = d.date.replaceAll('-', '');
    const schedule = schedules.find((s) => s.from <= ymd && ymd <= s.to);
    if (!schedule) throw new Error(`no schedule covers ${d.date}; add a capture to ARCHIVED_GTFS`);
    return {
      date: d.date,
      gtfsDir: schedule.dir,
      gaps,
      files: {
        bus: Path.join(cache, d.files.bus.path),
        rail: Path.join(cache, d.files.rail.path),
      },
    };
  });
  const saved = arg('detections', null);
  const reuse = saved && Fs.existsSync(saved) ? JSON.parse(Fs.readFileSync(saved, 'utf8')) : null;
  if (reuse && reuse.manifest_path !== pointer.path) {
    throw new Error(`${saved} is from a different archive manifest; delete it and re-run`);
  }
  const results = reuse ? reuse.results : await replay(tasks);
  if (saved && !reuse) {
    Fs.writeFileSync(saved, JSON.stringify({ manifest_path: pointer.path, results }));
  }

  const detections = results.flatMap((r) => r.detections);
  const service = { bus: {}, rail: {} };
  const stats = {};
  for (const r of results) {
    for (const [k, v] of Object.entries(r.stats)) stats[k] = (stats[k] ?? 0) + v;
    for (const mode of ['bus', 'rail']) {
      for (const [route, hours] of Object.entries(r.service[mode])) {
        service[mode][route] ??= Array(24).fill(0);
        hours.forEach((n, h) => {
          service[mode][route][h] += n;
        });
      }
    }
  }
  const unknown = stats.bus_rows_unknown_trip / stats.bus_rows;
  if (unknown > 0.02) {
    throw new Error(
      `${(unknown * 100).toFixed(1)}% of bus rows have a trip no schedule knows; add a capture to ARCHIVED_GTFS`,
    );
  }
  const window = { from: days[0].date, to: days.at(-1).date, days: days.length };
  const postsFile = Path.join(WEB, 'scripts', 'wrapped', `bunching-posts-${year}.json`);
  const posted = Fs.existsSync(postsFile) ? JSON.parse(Fs.readFileSync(postsFile, 'utf8')) : null;
  const result = {
    schema_version: 1,
    city: 'atlanta',
    year,
    generated_at: Date.now(),
    manifest_path: pointer.path,
    tick_seconds: TICK_MS / 1000,
    reform_minutes: REFORM_MS / MIN,
    dropout_seconds: DROPOUT_MS / 1000,
    excluded: stats,
  };
  for (const [name, mode] of [
    ['bus', 'bus'],
    ['train', 'rail'],
  ]) {
    const { episodes, all, ...summary } = summarizeMode(mode, detections, service, window);
    if (posted?.[name]?.all) {
      summary.post_match = {
        ...matchPosts(posted[name].all, all, window),
        lasted_minimum: matchPosts(posted[name].all, episodes, window).found,
      };
    }
    result[name] = summary;
    console.log(`${name}: ${summary.total} bunches`, summary.sensitivity, summary.post_match);
  }
  Fs.mkdirSync(Path.dirname(out), { recursive: true });
  Fs.writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
  console.log(`bunching: wrote ${out}`);
}

module.exports = { buildEpisodes, countable, busTick, matchPosts, REFORM_MS };

if (!isMainThread && workerData?.gtfsDir) {
  replayDay(workerData).then((r) => parentPort.postMessage(r));
} else if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
