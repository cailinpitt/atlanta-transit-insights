#!/usr/bin/env node
// One-off repair for the 2026-11-03 bus route-id switch.
//
// From ~22:33 ET on 2026-11-03 MARTA's bus GTFS-rt reported the internal GTFS
// route_id ("29140") in trip.routeId instead of the public number ("15"), and
// ingest stored it verbatim (fixed going forward in src/marta/bus/routeIds.js).
// Two repairs, both idempotent:
//
//   1. Rewrite `route` in the bus tables from route_id to the public number.
//   2. Close the route-silence incidents (thin-gap / bus pulse) the switch left
//      open. Each gets a synthetic observed-clear (no Bluesky reply) at the
//      first moment its buses really were observed again after it opened,
//      found in the SQLite hot window or the local Parquet archive. An incident
//      with no such observation is reported and left open.
//   3. Drop the hourly "still no buses" progress updates (incident_updates)
//      of every incident closed in step 2: the buses were running, so the
//      updates were false. The Bluesky replies themselves are left as posted.
//
// Run AFTER deploying the ingest fix, so no new raw ids arrive behind it.
// Dry run by default; pass --apply to write.
//
//   node scripts/marta/backfill-bus-route-ids.js            # report only
//   node scripts/marta/backfill-bus-route-ids.js --apply
//
// Options: --since / --until (ISO) bound which open incidents are closed
// (default: the 2026-11-03 and 2026-11-04 Atlanta days).
require('../../src/shared/env');

const Fs = require('node:fs');
const { loadRouteIdIndex } = require('../../src/marta/bus/routeIds');
const { localDate, addDays } = require('../../src/marta/positionsArchive');

const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_SINCE = '2026-11-03T00:00:00-05:00';
const DEFAULT_UNTIL = '2026-11-05T00:00:00-05:00';
const SILENCE_SOURCES = ['observed-thin', 'observed'];

// Tables with a poll `ts` are rewritten in hour-sized transactions so the
// every-minute observers never wait long on the write lock.
const TS_TABLES = ['bus_observations', 'bus_trip_status', 'bus_trip_updates'];
const OTHER_TABLES = ['bus_cancellations'];

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

// Raw route ids → public numbers for every stored value that needs rewriting,
// plus any stored value that is neither (left alone, reported).
function planRewrites(db, index) {
  const plan = [];
  for (const table of [...TS_TABLES, ...OTHER_TABLES]) {
    if (!tableExists(db, table)) continue;
    const rows = db
      .prepare(`SELECT route, COUNT(*) AS n FROM ${table} WHERE route IS NOT NULL GROUP BY route`)
      .all();
    const mapping = [];
    const unknown = [];
    let rowCount = 0;
    for (const { route, n } of rows) {
      if (index.shortNames.has(route)) continue;
      const short = index.shortById.get(route);
      if (short) {
        mapping.push([route, short]);
        rowCount += n;
      } else unknown.push({ route, rows: n });
    }
    plan.push({ table, mapping, rows: rowCount, unknown });
  }
  return plan;
}

function applyRewrite(db, { table, mapping }) {
  if (mapping.length === 0) return 0;
  const update = db.prepare(`UPDATE ${table} SET route = ? WHERE route = ?`);
  if (!TS_TABLES.includes(table)) {
    return db.transaction(() =>
      mapping.reduce((n, [raw, short]) => n + update.run(short, raw).changes, 0),
    )();
  }
  const ranged = db.prepare(`UPDATE ${table} SET route = ? WHERE route = ? AND ts >= ? AND ts < ?`);
  const span = db.prepare(`SELECT MIN(ts) AS lo, MAX(ts) AS hi FROM ${table}`).get();
  if (span.lo == null) return 0;
  let changed = 0;
  for (let from = span.lo; from <= span.hi; from += HOUR_MS) {
    changed += db.transaction(() =>
      mapping.reduce(
        (n, [raw, short]) => n + ranged.run(short, raw, from, from + HOUR_MS).changes,
        0,
      ),
    )();
  }
  return changed;
}

// Open (no observed-clear at/after) posted bus silences that opened in the window.
function findOpenSilences(db, { sinceTs, untilTs }) {
  const placeholders = SILENCE_SOURCES.map(() => '?').join(',');
  return db
    .prepare(`
      SELECT d.id, d.ts, d.line, d.source
      FROM disruption_events d
      WHERE d.kind = 'bus' AND d.source IN (${placeholders})
        AND d.posted = 1 AND d.post_uri IS NOT NULL
        AND d.ts >= ? AND d.ts < ?
        AND NOT EXISTS (
          SELECT 1 FROM disruption_events c
          WHERE c.kind = 'bus' AND c.source = 'observed-clear'
            AND c.line = d.line AND c.ts >= d.ts
        )
      ORDER BY d.ts ASC
    `)
    .all(...SILENCE_SOURCES, sinceTs, untilTs);
}

// Every stored spelling of a public route: itself plus each route_id for it.
function routeSpellings(index, short) {
  const out = [short];
  for (const [id, s] of index.shortById) if (s === short) out.push(id);
  return out;
}

function firstSqliteObservation(db, spellings, afterTs) {
  const placeholders = spellings.map(() => '?').join(',');
  return (
    db
      .prepare(
        `SELECT MIN(ts) AS ts FROM bus_observations WHERE route IN (${placeholders}) AND ts > ?`,
      )
      .get(...spellings, afterTs)?.ts ?? null
  );
}

// Local Parquet bus file per Atlanta day, from the committed positions manifest.
function parquetBusFiles(manifestPath, archiveDir) {
  const { localPath } = require('../../src/marta/positionsPublication');
  if (!Fs.existsSync(manifestPath)) return new Map();
  const manifest = JSON.parse(Fs.readFileSync(manifestPath, 'utf8'));
  const out = new Map();
  for (const [date, entry] of Object.entries(manifest.days || {})) {
    const file = entry?.files?.bus;
    if (!file?.path) continue;
    const path = localPath(archiveDir, file.path);
    if (Fs.existsSync(path)) out.set(date, path);
  }
  return out;
}

async function firstParquetObservation(connection, files, spellings, afterTs, days = 2) {
  const { sqlString } = require('../../src/marta/positionsParquet');
  const start = localDate(afterTs);
  for (let i = 0; i < days; i++) {
    const path = files.get(addDays(start, i));
    if (!path) continue;
    const list = spellings.map(sqlString).join(', ');
    const result = await connection.runAndReadAll(
      `SELECT min(ts) FROM read_parquet(${sqlString(path)}) WHERE route IN (${list}) AND ts > ${Math.floor(afterTs)}`,
    );
    const v = result.getRows()[0][0];
    if (v != null) return Number(v);
  }
  return null;
}

async function planClears(db, index, { sinceTs, untilTs, findInParquet }) {
  const plans = [];
  for (const row of findOpenSilences(db, { sinceTs, untilTs })) {
    const spellings = routeSpellings(index, row.line);
    let clearTs = firstSqliteObservation(db, spellings, row.ts);
    let via = 'sqlite';
    // The hot window may only start days later; an archived earlier
    // re-observation is the true one, so prefer the archive when it has one.
    const archived = findInParquet ? await findInParquet(spellings, row.ts) : null;
    if (archived != null && (clearTs == null || archived < clearTs)) {
      clearTs = archived;
      via = 'parquet';
    }
    plans.push({ ...row, clearTs, via: clearTs == null ? null : via });
  }
  return plans;
}

function countUpdates(db, ids) {
  if (ids.length === 0 || !tableExists(db, 'incident_updates')) return 0;
  const placeholders = ids.map(() => '?').join(',');
  return db
    .prepare(`SELECT COUNT(*) AS n FROM incident_updates WHERE disruption_id IN (${placeholders})`)
    .get(...ids).n;
}

function dropUpdates(db, ids) {
  if (ids.length === 0 || !tableExists(db, 'incident_updates')) return 0;
  const placeholders = ids.map(() => '?').join(',');
  return db
    .prepare(`DELETE FROM incident_updates WHERE disruption_id IN (${placeholders})`)
    .run(...ids).changes;
}

function iso(ts) {
  return ts == null ? '-' : new Date(ts).toISOString();
}

async function main() {
  const argv = require('minimist')(process.argv.slice(2));
  const apply = !!argv.apply;
  const sinceTs = Date.parse(argv.since || DEFAULT_SINCE);
  const untilTs = Date.parse(argv.until || DEFAULT_UNTIL);
  if (!Number.isFinite(sinceTs) || !Number.isFinite(untilTs))
    throw new Error('bad --since/--until');

  const storage = require('../../src/marta/storage');
  const incidents = require('../../src/marta/shared/incidents');
  const db = storage.getDb();
  const index = loadRouteIdIndex();
  console.log(apply ? 'APPLY' : 'DRY RUN (pass --apply to write)');

  // 1. Route rewrite.
  for (const p of planRewrites(db, index)) {
    console.log(`${p.table}: ${p.rows} rows across ${p.mapping.length} raw route ids`);
    for (const u of p.unknown)
      console.warn(`  ${p.table}: unknown route value "${u.route}" (${u.rows} rows) left as-is`);
    if (apply && p.rows > 0) console.log(`  rewrote ${applyRewrite(db, p)} rows`);
  }

  // 2. Close stuck silences. Read the archive only after the rewrite, so the
  // SQLite lookups see public numbers too.
  const { MANIFEST_PATH, ARCHIVE_DIR } = require('../../bin/marta/export-positions');
  const files = parquetBusFiles(MANIFEST_PATH, ARCHIVE_DIR);
  let instance;
  let connection;
  try {
    if (files.size > 0) {
      const { DuckDBInstance } = require('@duckdb/node-api');
      instance = await DuckDBInstance.create();
      connection = await instance.connect();
    } else {
      console.warn('No local Parquet bus archive found; using the SQLite hot window only');
    }
    const findInParquet = connection
      ? (spellings, afterTs) => firstParquetObservation(connection, files, spellings, afterTs)
      : null;
    const plans = await planClears(db, index, { sinceTs, untilTs, findInParquet });
    console.log(
      `${plans.length} open bus silence incident(s) in ${iso(sinceTs)} – ${iso(untilTs)}`,
    );
    // observed-clear is line-keyed: one clear closes every open row on that
    // line at or before it, so never record a second for the same line.
    const clearedAt = new Map();
    const closedIds = [];
    for (const p of plans) {
      const prior = clearedAt.get(p.line);
      if (prior != null && prior >= p.ts) {
        console.log(
          `  #${p.id} route ${p.line}: closed by the clear already planned at ${iso(prior)}`,
        );
        closedIds.push(p.id);
        continue;
      }
      if (p.clearTs == null) {
        console.warn(
          `  #${p.id} ${p.source} route ${p.line} opened ${iso(p.ts)}: no re-observation found, left open`,
        );
        continue;
      }
      console.log(
        `  #${p.id} ${p.source} route ${p.line} opened ${iso(p.ts)} → clear ${iso(p.clearTs)} (${p.via})`,
      );
      clearedAt.set(p.line, p.clearTs);
      closedIds.push(p.id);
      if (apply)
        incidents.recordDisruption(
          { kind: 'bus', line: p.line, source: 'observed-clear', posted: false, postUri: null },
          p.clearTs,
        );
    }

    // 3. Drop the closed incidents' false progress updates.
    const updates = countUpdates(db, closedIds);
    console.log(
      `incident_updates: ${updates} progress update(s) on ${closedIds.length} closed incident(s)`,
    );
    if (apply && updates > 0) console.log(`  deleted ${dropUpdates(db, closedIds)} rows`);
  } finally {
    connection?.closeSync();
    instance?.closeSync();
  }
}

module.exports = {
  planRewrites,
  applyRewrite,
  findOpenSilences,
  routeSpellings,
  planClears,
  countUpdates,
  dropUpdates,
};

if (require.main === module) require('../../src/marta/shared/runBin').runBin(main);
