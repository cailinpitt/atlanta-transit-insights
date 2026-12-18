#!/usr/bin/env node
// Year-in-review service stats from the published Parquet position archive.
//
//   node scripts/wrapped/positions-stats.js [--year 2026] [--cache DIR] [--out FILE]
//
// Downloads the public manifest + daily files (sha256-verified, cached), then
// writes the JSON that atlanta-transit-alerts/scripts/generate-wrapped.js merges
// into the "service" section. Read-only against the public data origin.
//
// Defaults: cache = <repo>/tmp/wrapped-positions (gitignored; or WRAPPED_CACHE),
// out = ../atlanta-transit-alerts/scripts/wrapped/positions-<year>.json.
//
// Method notes (also copied into the output's `notes`):
//  * speed = distance / time between consecutive distinct vehicle reports
//    (straight line, so slightly under road distance), intervals of 10-180s,
//    anything over 70 mph dropped. Includes stops and traffic; layover at the
//    two ends of a trip (within 250 m) is excluded.
//  * rail speed is not derived from positions (tunnel gaps); instead we time
//    terminal-to-terminal runs.
//  * crowding (bus occupancy) is deliberately NOT summarized: a handful of
//    buses report FULL for most of the day, which would dominate any ranking.
const Fs = require('node:fs');
const Path = require('node:path');
const Crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DuckDBInstance } = require('@duckdb/node-api');
const { parseCsv } = require('../../src/marta/gtfs');
const STATIONS = require('../../src/marta/rail-stations.json');

const ORIGIN = 'https://data.atlantatransitalerts.app/';
const GTFS_URL = 'https://itsmarta.com/google_transit_feed/google_transit.zip';
const ROOT = Path.join(__dirname, '..', '..');
const TZ = 'America/New_York';
const MAX_MPS = 31.3; // ~70 mph
const MIN_ROUTE_HOURS = 200; // a route needs this much observed running time to be ranked
const RAIL_TERMINALS = {
  RED: ['AIRPORT Station', 'NORTH SPRINGS Station'],
  GOLD: ['AIRPORT Station', 'DORAVILLE Station'],
  BLUE: ['HAMILTON E HOLMES Station', 'INDIAN CREEK Station'],
  GREEN: ['BANKHEAD Station', 'EDGEWOOD-CANDLER PARK Station'],
};

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

async function fetchBytes(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'wrapped-stats/1' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

const sha = (buf) => Crypto.createHash('sha256').update(buf).digest('hex');

async function loadManifest() {
  const pointer = JSON.parse(await fetchBytes(`${ORIGIN}positions/index.json`));
  const body = await fetchBytes(ORIGIN + pointer.path);
  if (sha(body) !== pointer.sha256) throw new Error('manifest checksum mismatch');
  return { pointer, manifest: JSON.parse(body) };
}

async function download(cache, files) {
  const queue = [...files];
  const worker = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const dest = Path.join(cache, f.path);
      // Paths are content-addressed, so size is enough to trust a cached copy.
      if (Fs.existsSync(dest) && Fs.statSync(dest).size === f.bytes) continue;
      const body = await fetchBytes(ORIGIN + f.path);
      if (sha(body) !== f.sha256) throw new Error(`checksum mismatch: ${f.path}`);
      Fs.mkdirSync(Path.dirname(dest), { recursive: true });
      Fs.writeFileSync(dest, body);
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
}

async function loadRoutes(cache) {
  const dir = Path.join(cache, 'gtfs');
  const routesTxt = Path.join(dir, 'x', 'routes.txt');
  if (!Fs.existsSync(routesTxt)) {
    Fs.mkdirSync(Path.join(dir, 'x'), { recursive: true });
    const zip = Path.join(dir, 'google_transit.zip');
    Fs.writeFileSync(zip, await fetchBytes(GTFS_URL));
    execFileSync('unzip', ['-o', '-q', zip, 'routes.txt', '-d', Path.join(dir, 'x')]);
  }
  return parseCsv(Fs.readFileSync(routesTxt, 'utf8'));
}

const q = (s) => `'${String(s).replaceAll("'", "''")}'`;

// SQL expression: epoch-ms column -> America/New_York wall-clock timestamp.
// Offsets are computed here so DuckDB needs no ICU extension.
function localExpr(col, year) {
  const offsetAt = (ms) => {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'shortOffset' })
      .formatToParts(new Date(ms))
      .find((p) => p.type === 'timeZoneName').value;
    return Number(name.replace('GMT', ''));
  };
  const cases = [];
  let prev = Date.UTC(year, 0, 1);
  for (let t = prev; t < Date.UTC(year + 1, 0, 2); t += 3600_000) {
    if (offsetAt(t) !== offsetAt(prev)) cases.push(`WHEN ${col} < ${t} THEN ${offsetAt(prev)}`);
    prev = t;
  }
  return `epoch_ms(CAST(${col} + 3600000 * (CASE ${cases.join(' ')} ELSE ${offsetAt(prev)} END) AS BIGINT))`;
}

const haversine = (a, b, c, d) =>
  `2*6371008.8*asin(sqrt(pow(sin(radians(${c}-${a})/2),2)+cos(radians(${a}))*cos(radians(${c}))*pow(sin(radians(${d}-${b})/2),2)))`;

const round = (n, p = 1) => (n == null ? null : Math.round(Number(n) * 10 ** p) / 10 ** p);
const MPH = 2.236936;
const MILE_M = 1609.344;

async function main() {
  const year = Number(arg('year', '2026'));
  const cache = Path.resolve(
    arg('cache', process.env.WRAPPED_CACHE || Path.join(ROOT, 'tmp', 'wrapped-positions')),
  );
  const out = Path.resolve(
    arg(
      'out',
      Path.join(
        ROOT,
        '..',
        'atlanta-transit-alerts',
        'scripts',
        'wrapped',
        `positions-${year}.json`,
      ),
    ),
  );
  Fs.mkdirSync(cache, { recursive: true });

  const { pointer, manifest } = await loadManifest();
  const days = manifest.days.filter((d) => d.date.startsWith(`${year}-`));
  if (days.length === 0) throw new Error(`no archived days for ${year}`);
  console.log(`positions: ${days.length} days, fetching into ${cache}`);
  await download(
    cache,
    days.flatMap((d) => Object.values(d.files)),
  );
  const routeRows = await loadRoutes(cache);
  const list = (kind) => `[${days.map((d) => q(Path.join(cache, d.files[kind].path))).join(',')}]`;

  const dbFile = Path.join(cache, 'work.duckdb');
  Fs.rmSync(dbFile, { force: true });
  const conn = await (await DuckDBInstance.create(dbFile)).connect();
  const run = (sql) => conn.run(sql);
  const rows = async (sql) => {
    const r = await conn.runAndReadAll(sql);
    const names = r.columnNames();
    return r
      .getRows()
      .map((row) =>
        Object.fromEntries(row.map((v, i) => [names[i], typeof v === 'bigint' ? Number(v) : v])),
      );
  };
  await run("SET memory_limit='3GB'");

  // Known-gap windows per feed, and the dates they touch.
  const gapsFor = (feed) => manifest.known_gaps.filter((g) => g.feeds.includes(feed));
  const gapFilter = (feed, col) =>
    gapsFor(feed)
      .map((g) => `AND NOT (${col} >= ${Date.parse(g.start)} AND ${col} < ${Date.parse(g.end)})`)
      .join(' ');
  const gapDates = (feed) =>
    new Set(
      days
        .map((d) => d.date)
        .filter((date) =>
          gapsFor(feed).some((g) => g.start.slice(0, 10) <= date && date <= g.end.slice(0, 10)),
        ),
    );

  // ---- Bus route ids --------------------------------------------------------
  // From 2026-11-03 the feed sent internal GTFS route_ids for a while, and those
  // days were archived raw. Internal ids are 5 digits; map them through the
  // static routes.txt, then (for retired schedule bookings) through trip_ids
  // seen under a public number on other days.
  console.log('positions: bus');
  await run(
    `CREATE TABLE raw AS SELECT route, trip_id, vehicle_id, vehicle_ts, ts, lat, lon FROM read_parquet(${list('bus')}) WHERE lat BETWEEN 30 AND 36 AND lon BETWEEN -87 AND -82 ${gapFilter('bus', 'ts')}`,
  );
  await run('CREATE TABLE idmap(raw VARCHAR, public VARCHAR)');
  const values = routeRows.map((r) => `(${q(r.route_id)},${q(r.route_short_name)})`).join(',');
  await run(`INSERT INTO idmap VALUES ${values}`);
  await run(
    `INSERT INTO idmap SELECT i.route, mode(p.route) FROM (SELECT DISTINCT route, trip_id FROM raw WHERE regexp_matches(route,'^[0-9]{5}$') AND route NOT IN (SELECT raw FROM idmap)) i JOIN (SELECT DISTINCT route, trip_id FROM raw WHERE NOT regexp_matches(route,'^[0-9]{5}$')) p USING (trip_id) GROUP BY i.route`,
  );
  const [idStats] = await rows(
    `SELECT count(*) total, count(*) FILTER (regexp_matches(route,'^[0-9]{5}$')) internal, count(*) FILTER (regexp_matches(route,'^[0-9]{5}$') AND route NOT IN (SELECT raw FROM idmap)) unmapped FROM raw`,
  );
  await run(
    `CREATE TABLE bus AS SELECT coalesce(m.public, r.route) route, r.trip_id, r.vehicle_id, r.vehicle_ts*1000 AS t, any_value(r.lat) lat, any_value(r.lon) lon FROM raw r LEFT JOIN idmap m ON r.route = m.raw WHERE r.vehicle_ts IS NOT NULL AND r.trip_id IS NOT NULL AND NOT (regexp_matches(r.route,'^[0-9]{5}$') AND m.public IS NULL) GROUP BY 1,2,3,4`,
  );
  await run('DROP TABLE raw');
  await run(
    `CREATE TABLE ends AS SELECT vehicle_id, trip_id, CAST(floor(t/86400000) AS BIGINT) d, arg_min(lat,t) la0, arg_min(lon,t) lo0, arg_max(lat,t) la1, arg_max(lon,t) lo1 FROM bus GROUP BY 1,2,3`,
  );
  await run(`CREATE TABLE seg AS
    WITH l AS (SELECT *, lag(t) OVER w pt, lag(lat) OVER w plat, lag(lon) OVER w plon, lag(trip_id) OVER w ptrip FROM bus WINDOW w AS (PARTITION BY vehicle_id ORDER BY t)),
    s AS (SELECT route, trip_id, vehicle_id, t, lat, lon, plat, plon, (t-pt)/1000.0 dt, ${haversine('plat', 'plon', 'lat', 'lon')} m FROM l WHERE pt IS NOT NULL AND ptrip = trip_id)
    SELECT s.route, s.vehicle_id, s.t, s.dt, s.m,
      NOT ((${haversine('s.lat', 's.lon', 'e.la0', 'e.lo0')} < 250 AND ${haversine('s.plat', 's.plon', 'e.la0', 'e.lo0')} < 250)
        OR (${haversine('s.lat', 's.lon', 'e.la1', 'e.lo1')} < 250 AND ${haversine('s.plat', 's.plon', 'e.la1', 'e.lo1')} < 250)) AS moving_part
    FROM s JOIN ends e ON e.vehicle_id = s.vehicle_id AND e.trip_id = s.trip_id AND e.d = CAST(floor(s.t/86400000) AS BIGINT)
    WHERE s.dt BETWEEN 10 AND 180 AND s.m / s.dt <= ${MAX_MPS}`);

  const [sys] = await rows(
    'SELECT sum(m) FILTER (moving_part)/sum(dt) FILTER (moving_part) AS mps, sum(m) AS meters, count(DISTINCT vehicle_id) vehicles FROM seg',
  );
  const names = new Map(routeRows.map((r) => [r.route_short_name, r.route_long_name]));
  const busRoutes = (
    await rows(
      `SELECT route, sum(m) FILTER (moving_part)/sum(dt) FILTER (moving_part) AS mps, sum(dt) FILTER (moving_part)/3600 AS hours, sum(m) AS meters FROM seg GROUP BY route ORDER BY mps`,
    )
  )
    .filter((r) => r.hours >= MIN_ROUTE_HOURS)
    .map((r) => ({
      route: r.route,
      name: names.get(r.route) ?? null,
      mph: round(r.mps * MPH),
      hours_observed: Math.round(r.hours),
      miles: Math.round(r.meters / MILE_M),
    }));

  const local = localExpr('t', year);
  const heat = await rows(
    `SELECT isodow(${local})-1 d, hour(${local}) h, sum(m)/sum(dt) AS mps, sum(dt)/3600 AS hours FROM seg WHERE moving_part GROUP BY 1,2`,
  );
  const grid = () => Array.from({ length: 7 }, () => Array(24).fill(null));
  const busSpeedGrid = grid();
  // Cells with under 500 observed bus-hours (overnight) are left null.
  for (const c of heat) if (c.hours >= 500) busSpeedGrid[c.d][c.h] = round(c.mps * MPH);
  const weekdayHourly = (
    await rows(
      `SELECT hour(${local}) h, sum(m)/sum(dt) AS mps, sum(dt)/3600 AS hours FROM seg WHERE moving_part AND isodow(${local}) <= 5 GROUP BY 1 ORDER BY 1`,
    )
  ).map((r) => ({ hour: r.h, mph: round(r.mps * MPH), hours: Math.round(r.hours) }));

  // Fleet on the road: distinct vehicles per 10-minute slot, averaged per hour,
  // over days with no known gap.
  async function fleetByHour(table, idExpr, feed) {
    const skip = [...gapDates(feed)].map(q).join(',') || "''";
    const tl = localExpr('t', year);
    const r = await rows(
      `WITH slot AS (SELECT CAST(${tl} AS DATE) date, CAST(floor(t/600000) AS BIGINT) s, any_value(hour(${tl})) h, count(DISTINCT ${idExpr}) n FROM ${table} GROUP BY 1,2)
       SELECT (isodow(date) <= 5) weekday, h, avg(n) n FROM slot WHERE CAST(date AS VARCHAR) NOT IN (${skip}) GROUP BY 1,2`,
    );
    const pick = (wd) =>
      Array.from({ length: 24 }, (_, h) =>
        Math.round(r.find((x) => x.weekday === wd && x.h === h)?.n ?? 0),
      );
    return { weekday: pick(true), weekend: pick(false) };
  }
  const busFleet = await fleetByHour('bus', 'vehicle_id', 'bus');

  const [topBus] = await rows(
    'SELECT vehicle_id, sum(m) AS meters, count(DISTINCT route) routes FROM seg GROUP BY 1 ORDER BY 2 DESC LIMIT 1',
  );
  const dayRows = await rows(
    `SELECT CAST(CAST(${local} AS DATE) AS VARCHAR) AS date, sum(m) AS meters, sum(m) FILTER (moving_part)/sum(dt) FILTER (moving_part) AS mps FROM seg GROUP BY 1 ORDER BY 1`,
  );
  await run('DROP TABLE seg');
  await run('DROP TABLE ends');
  await run('DROP TABLE bus');

  // ---- Rail -----------------------------------------------------------------
  console.log('positions: rail');
  await run(
    `CREATE TABLE rail AS SELECT line, direction, train_id, coalesce(event_ts, ts) t, any_value(lat) lat, any_value(lon) lon, any_value(delay_sec) delay_sec FROM read_parquet(${list('rail')}) WHERE lat IS NOT NULL ${gapFilter('rail', 'ts')} GROUP BY 1,2,3,4`,
  );
  const coord = (name) => {
    const s = STATIONS.find((x) => x.name === name);
    if (!s) throw new Error(`unknown station ${name}`);
    return s;
  };
  const tag = Object.entries(RAIL_TERMINALS)
    .flatMap(([line, ends]) =>
      ends.map((name) => {
        const s = coord(name);
        return `WHEN line=${q(line)} AND ${haversine('lat', 'lon', s.lat, s.lon)} < 450 THEN ${q(name)}`;
      }),
    )
    .join(' ');
  const runs = await rows(
    `WITH p AS (SELECT line, direction, train_id, t, CASE ${tag} END term,
        CASE WHEN t - lag(t) OVER w > 1200000 THEN 1 ELSE 0 END brk FROM rail WINDOW w AS (PARTITION BY line, train_id ORDER BY t)),
      g AS (SELECT *, sum(brk) OVER (PARTITION BY line, train_id ORDER BY t) grp FROM p),
      e AS (SELECT *, lag(term) OVER w pterm, lag(t) OVER w pt, lag(grp) OVER w pgrp FROM g WHERE term IS NOT NULL WINDOW w AS (PARTITION BY line, train_id ORDER BY t)),
      r AS (SELECT line, pterm origin, term dest, (t-pt)/60000.0 AS minutes FROM e WHERE pterm <> term AND grp = pgrp)
    SELECT line, count(*) AS runs, median(minutes) AS med, quantile_cont(minutes,0.9) AS p90 FROM r WHERE minutes BETWEEN 10 AND 90 GROUP BY 1`,
  );
  // MARTA's own reported delay, clipped to +/- 1 h (the raw field has +/-32000 junk).
  // Averaged per day, so the faster polling from mid-November isn't over-weighted.
  const delays = await rows(
    `WITH d AS (SELECT line, CAST(floor((t - 18000000)/86400000) AS BIGINT) AS day, median(delay_sec) AS med, avg((delay_sec >= 300)::int) AS late5 FROM rail WHERE delay_sec BETWEEN -3600 AND 3600 GROUP BY 1,2)
     SELECT line, median(med) AS med, avg(late5) AS late5 FROM d GROUP BY 1`,
  );
  const [railClip] = await rows(
    'SELECT avg((delay_sec IS NULL)::int) AS nul, avg((abs(delay_sec) > 3600)::int) AS junk FROM rail',
  );
  const railFleet = await fleetByHour('rail', 'line || direction || train_id', 'rail');
  const railLines = Object.keys(RAIL_TERMINALS).map((line) => {
    const r = runs.find((x) => x.line === line);
    const d = delays.find((x) => x.line === line);
    return {
      line: line.toLowerCase(),
      terminals: RAIL_TERMINALS[line].map((n) =>
        n.replace(/ Station$/, '').replace(/\b([A-Z])([A-Z']+)/g, (_, a, b) => a + b.toLowerCase()),
      ),
      runs: r?.runs ?? 0,
      median_run_min: round(r?.med),
      p90_run_min: round(r?.p90),
      reported_late_5min_share: round(d?.late5 * 100),
      reported_delay_median_sec: d?.med ?? null,
    };
  });

  // ---- Streetcar ------------------------------------------------------------
  console.log('positions: streetcar');
  await run(
    `CREATE TABLE sc AS SELECT vehicle_id, coalesce(event_ts, ts) t, any_value(lat) lat, any_value(lon) lon FROM read_parquet(${list('streetcar')}) WHERE lat IS NOT NULL ${gapFilter('streetcar', 'ts')} GROUP BY 1,2`,
  );
  // Loop route with no clean terminus, so stops and layovers are included.
  const [sc] = await rows(
    `WITH l AS (SELECT vehicle_id, t, lat, lon, lag(t) OVER w pt, lag(lat) OVER w plat, lag(lon) OVER w plon FROM sc WINDOW w AS (PARTITION BY vehicle_id ORDER BY t)),
     s AS (SELECT (t-pt)/1000.0 dt, ${haversine('plat', 'plon', 'lat', 'lon')} m FROM l WHERE pt IS NOT NULL)
     SELECT sum(m)/sum(dt) AS mps, sum(m) AS meters FROM s WHERE dt BETWEEN 10 AND 180 AND m/dt <= ${MAX_MPS}`,
  );
  const scFleet = await fleetByHour('sc', 'vehicle_id', 'streetcar');

  const [busGap, railGap] = [gapDates('bus'), gapDates('rail')];
  // Only archived dates (stale reports can carry the previous day's timestamp)
  // with no collection gap.
  const archived = new Set(days.map((d) => d.date));
  const fullDays = dayRows
    .filter((d) => archived.has(d.date) && !busGap.has(d.date))
    .map((d) => ({
      date: d.date,
      miles: Math.round(d.meters / MILE_M),
      mph: round(d.mps * MPH, 2),
    }));
  const byMiles = [...fullDays].sort((a, b) => b.miles - a.miles);
  const bySpeed = [...fullDays].sort((a, b) => a.mph - b.mph);

  const result = {
    schema_version: 1,
    city: 'atlanta',
    year,
    generated_at: Date.now(),
    manifest_path: pointer.path,
    window: { from: days.at(-1).date, to: days[0].date, days: days.length },
    notes: [
      'Speeds are measured between consecutive position reports in a straight line, include stops and traffic, and leave out layover at trip ends.',
      'Rail run times are timed terminal to terminal from train positions; "late" is the delay MARTA’s own rail feed reports.',
      'Periods when position collection was down are left out.',
    ],
    excluded: {
      bus_internal_route_id_rows: idStats.internal,
      bus_unmapped_route_id_rows: idStats.unmapped,
      bus_rows: idStats.total,
      rail_delay_null_share: round(railClip.nul * 100),
      rail_delay_out_of_range_share: round(railClip.junk * 100, 2),
      rail_gap_dates: [...railGap].sort(),
      bus_gap_dates: [...busGap].sort(),
      crowding: 'not summarized (faulty occupancy sensors on a few vehicles)',
    },
    bus: {
      system_mph: round(sys.mps * MPH),
      miles: Math.round(sys.meters / MILE_M),
      vehicles_seen: sys.vehicles,
      routes: busRoutes,
      speed_by_day_hour: busSpeedGrid,
      weekday_speed_by_hour: weekdayHourly,
      fleet_by_hour: busFleet,
      top_vehicle: {
        id: topBus.vehicle_id,
        miles: Math.round(topBus.meters / MILE_M),
        routes: topBus.routes,
      },
      busiest_day: byMiles[0],
      quietest_day: byMiles.at(-1),
      slowest_day: bySpeed[0],
      fastest_day: bySpeed.at(-1),
      days: fullDays,
    },
    rail: { lines: railLines, fleet_by_hour: railFleet },
    streetcar: {
      mph: round(sc.mps * MPH),
      miles: Math.round(sc.meters / MILE_M),
      fleet_by_hour: scFleet,
    },
  };
  Fs.mkdirSync(Path.dirname(out), { recursive: true });
  Fs.writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
  Fs.rmSync(dbFile, { force: true });
  // The web repo lints this file, so format it with that repo's Biome if present.
  const webRoot = Path.join(ROOT, '..', 'atlanta-transit-alerts');
  const biome = Path.join(webRoot, 'node_modules', '.bin', 'biome');
  if (Fs.existsSync(biome) && out.startsWith(Path.resolve(webRoot) + Path.sep)) {
    execFileSync(biome, ['format', '--write', out], { cwd: webRoot, stdio: 'ignore' });
  }
  console.log(`positions: wrote ${out}`);
}

module.exports = { ORIGIN, GTFS_URL, loadManifest, download, fetchBytes };

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
