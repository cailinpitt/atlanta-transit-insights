#!/usr/bin/env node
// One-shot repair of records the detectors and ingest got wrong before the
// December 2026 fixes:
//
//   pulse       rail "no trains" posts for stretches the timetable had no trains
//               on (short turns, start of service)
//   thin-gap    the 2026-11-03 evening bus thin-gaps fired by a route-id change
//   bunching    rail "bunches" that were one train listed twice by the feed
//   ghost       "missing vehicles" counted against a later hour's schedule
//   roundup     roundup posts whose every signal is retracted above
//   access      one outage stored as many records, and "back in service"
//               notices stored as outages
//
// Dry-run by default; --apply writes, after copying the DB with VACUUM INTO.
// Removed or rewritten rows are kept verbatim in repair_retractions, and a
// second run finds nothing to do. Nothing is posted or deleted on Bluesky.
//
//   node bin/marta/backfill-data-repair.js [--apply] [--only=pulse,access]
//
// Ghost and pulse checks use the current schedule index, so rebuild it first.
require('../../src/shared/env');

const Path = require('node:path');

const incidents = require('../../src/marta/shared/incidents');
const { loadGtfs } = require('../../src/marta/gtfs');
const { loadShapes } = require('../../src/marta/bus/shapes');
const { buildLineGeometry } = require('../../src/marta/rail/lines');
const { stationsAlongLine } = require('../../src/marta/rail/pulse');
const { railTripsAround, isPointExpected } = require('../../src/marta/rail/serviceSchedule');
const {
  loadScheduleIndex,
  activeForLine,
  activeTripsForRoute,
  activeOverTrailingHour,
} = require('../../src/marta/bus/schedule');
const { DUPLICATE_TRAIN_FT } = require('../../src/marta/rail/bunching');
const { unitKey, isRestorationNotice, MERGE_GAP_MS } = require('../../src/marta/accessibility');
const RAIL_STATIONS = require('../../src/marta/rail-stations.json');

const REPAIRS = ['pulse', 'thin-gap', 'bunching', 'ghost', 'roundup', 'access'];

// Route-id change went live the evening of 2026-11-03; thin-gaps posted in this
// window saw no buses only because they were filed under the new ids.
const ROUTE_ID_FROM = Date.parse('2026-11-03T22:33:00-05:00');
const ROUTE_ID_TO = Date.parse('2026-11-04T06:00:00-05:00');

const TID_CHARS = '234567abcdefghijklmnopqrstuvwxyz';

// When a Bluesky post was made, from its record key. disruption_events.ts is the
// back-dated onset, not the posting time.
function postedAt(postUri) {
  const rkey = String(postUri || '')
    .split('/')
    .pop();
  if (rkey.length !== 13 || [...rkey].some((c) => !TID_CHARS.includes(c))) return null;
  let n = 0n;
  for (const c of rkey) n = n * 32n + BigInt(TID_CHARS.indexOf(c));
  return Number((n >> 10n) / 1000n);
}

function etHour(ts) {
  return Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hourCycle: 'h23',
      hour: '2-digit',
    }).format(new Date(ts)),
  );
}

const etLabel = (ts) =>
  new Date(ts).toLocaleString('sv-SE', { timeZone: 'America/New_York' }).slice(0, 16);

function parseJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

// Was this posted pulse about a stretch with no trains timetabled?
function pulseWasUnscheduled(row, { index, lineGeom }) {
  const line = String(row.line).toUpperCase();
  const geom = lineGeom.get(line);
  const evidence = parseJson(row.evidence);
  const at = postedAt(row.post_uri) ?? row.ts;
  const hour = etHour(at);
  // Only the hours where short turns and start of service apply: at midday the
  // older schedules this history ran under may differ from today's.
  if (!geom || !evidence?.coldThresholdMin || (hour >= 8 && hour < 20)) return false;
  const trips = railTripsAround({ index, line, geom, ts: at });
  if (!trips) return false;
  const names = evidence.coldStationNames?.length
    ? evidence.coldStationNames
    : [evidence.from, evidence.to];
  const stations = stationsAlongLine(RAIL_STATIONS, line, geom).filter((s) =>
    names.includes(s.station.name),
  );
  if (stations.length === 0) return false;
  const direction = ['N', 'S', 'E', 'W'].includes(row.direction) ? row.direction : null;
  const expected = stations.filter((s) =>
    isPointExpected(trips, {
      direction,
      distFt: s.trackDist,
      now: at,
      windowMs: evidence.coldThresholdMin * 60 * 1000,
    }),
  );
  // The short-turn station itself stays scheduled; one station is not a stretch.
  return expected.length < Math.min(2, stations.length);
}

// The expected count a fixed ghost detector would have used, scaled onto the
// stored one so an older schedule pick doesn't skew the comparison.
function correctedExpected(row, index) {
  const at = new Date(row.ts);
  const lookup =
    row.kind === 'rail'
      ? (when) => activeForLine(index, String(row.route).toUpperCase(), when)
      : (when) => activeTripsForRoute(index, row.route, row.direction, when);
  const current = lookup(at);
  if (!current || !row.expected) return null;
  return (row.expected * activeOverTrailingHour(lookup, at)) / current;
}

function findPulses(db, ctx) {
  return db
    .prepare(
      `SELECT * FROM disruption_events
       WHERE kind = 'rail' AND source IN ('observed', 'observed-held') AND posted = 1
       ORDER BY ts`,
    )
    .all()
    .filter((row) => pulseWasUnscheduled(row, ctx))
    .map((row) => ({
      row,
      note: `${etLabel(row.ts)} ${row.line} ${row.direction} ${parseJson(row.evidence).from} → ${parseJson(row.evidence).to}`,
    }));
}

function findThinGaps(db) {
  return db
    .prepare(
      `SELECT * FROM disruption_events
       WHERE kind = 'bus' AND source = 'observed-thin' AND posted = 1 ORDER BY ts`,
    )
    .all()
    .filter((row) => {
      const at = postedAt(row.post_uri);
      return at != null && at >= ROUTE_ID_FROM && at <= ROUTE_ID_TO;
    })
    .map((row) => ({ row, note: `${etLabel(postedAt(row.post_uri))} route ${row.line}` }));
}

function findBunching(db) {
  return db
    .prepare(
      `SELECT * FROM bunching_events
       WHERE kind = 'rail' AND posted = 1 AND severity_ft < ? ORDER BY ts`,
    )
    .all(DUPLICATE_TRAIN_FT)
    .map((row) => ({
      row,
      note: `${etLabel(row.ts)} ${row.route} ${row.vehicle_count} trains within ${row.severity_ft} ft`,
    }));
}

function findGhosts(db, { index }) {
  const out = [];
  for (const row of db.prepare('SELECT * FROM ghost_events ORDER BY ts').all()) {
    const expected = correctedExpected(row, index);
    if (expected == null || expected >= row.expected - 0.01 || row.observed == null) continue;
    // The detector's own floors: 2 missing (trailing) and 25% of expected.
    const missing = expected - row.observed;
    if (missing >= 2 && missing / expected >= 0.25) continue;
    out.push({
      row,
      note: `${etLabel(row.ts)} ${row.kind} ${row.route}: ${row.observed} of ${row.expected} expected; ${expected.toFixed(1)} were due over that hour`,
    });
  }
  return out;
}

const SIGNAL_EVENTS = {
  'pulse-cold': { table: 'disruption_events', where: "source = 'observed'", key: 'line' },
  'pulse-held': { table: 'disruption_events', where: "source = 'observed-held'", key: 'line' },
  'thin-gap': { table: 'disruption_events', where: "source = 'observed-thin'", key: 'line' },
  bunching: { table: 'bunching_events', where: '1 = 1', key: 'route' },
  gap: { table: 'gap_events', where: '1 = 1', key: 'route' },
  ghost: { table: 'ghost_events', where: '1 = 1', key: 'route' },
};

// A roundup goes only when each of its signals had at least one record on the
// line at the time and every such record is being retracted. A signal with no
// record at all can't be judged, so the roundup stays.
function findRoundups(db, retracted) {
  const gone = new Set(retracted.map((r) => `${r.table}:${r.row.id}`));
  const out = [];
  for (const row of db.prepare('SELECT * FROM roundup_anchors ORDER BY ts').all()) {
    const signals = String(row.signals || '')
      .split(',')
      .filter(Boolean);
    const posted = postedAt(row.post_uri) ?? row.ts;
    const unsupported =
      signals.length > 0 &&
      signals.every((signal) => {
        const src = SIGNAL_EVENTS[signal];
        if (!src) return false;
        const events = db
          .prepare(
            `SELECT id FROM ${src.table}
             WHERE kind = ? AND lower(${src.key}) = lower(?) AND ${src.where} AND ts BETWEEN ? AND ?`,
          )
          .all(row.kind, row.line, row.ts - 60 * 60 * 1000, posted);
        return events.length > 0 && events.every((e) => gone.has(`${src.table}:${e.id}`));
      });
    if (unsupported) {
      out.push({ row, note: `${etLabel(posted)} ${row.kind} ${row.line} (${row.signals})` });
    }
  }
  return out;
}

// Outage records to drop (restoration notices) and runs to fold into their
// first record.
function findAccessibility(db) {
  const rows = db.prepare('SELECT * FROM accessibility_outages ORDER BY first_seen_ts').all();
  const notices = [];
  const groups = [];
  const open = new Map();
  for (const row of rows) {
    if (isRestorationNotice({ header: row.headline, description: row.description })) {
      notices.push(row);
      continue;
    }
    const key = unitKey(row.unit_label);
    if (!row.station_slug || !key) continue;
    const id = `${row.station_slug}|${row.unit_type}|${key}`;
    const group = open.get(id);
    if (group && row.first_seen_ts <= group.until + MERGE_GAP_MS) {
      group.rows.push(row);
      group.until = Math.max(group.until, row.restored_ts ?? Number.POSITIVE_INFINITY);
      continue;
    }
    const next = { rows: [row], until: row.restored_ts ?? Number.POSITIVE_INFINITY };
    open.set(id, next);
    groups.push(next);
  }
  return { notices, merges: groups.filter((g) => g.rows.length > 1).map((g) => g.rows) };
}

function mergeOutages(db, rows) {
  const [first, ...rest] = rows;
  const latest = rows.reduce((a, b) => (b.last_seen_ts >= a.last_seen_ts ? b : a));
  const active = rows.some((r) => r.active);
  db.prepare(`
    UPDATE accessibility_outages
    SET headline = ?, description = ?, unit_label = ?, source_url = ?, last_seen_ts = ?,
        restored_ts = ?, active = ?, clear_ticks = ?, clear_started_ts = ?
    WHERE source_id = ?
  `).run(
    latest.headline,
    latest.description,
    latest.unit_label,
    latest.source_url,
    latest.last_seen_ts,
    active ? null : Math.max(...rows.map((r) => r.restored_ts ?? 0)),
    active ? 1 : 0,
    latest.clear_ticks,
    latest.clear_started_ts,
    first.source_id,
  );
  const alias = db.prepare(
    'INSERT OR REPLACE INTO accessibility_aliases (alert_id, source_id) VALUES (?, ?)',
  );
  for (const row of rest) {
    alias.run(row.source_id, first.source_id);
    db.prepare('UPDATE accessibility_aliases SET source_id = ? WHERE source_id = ?').run(
      first.source_id,
      row.source_id,
    );
    db.prepare('DELETE FROM accessibility_outages WHERE source_id = ?').run(row.source_id);
  }
}

function scheduleContext() {
  const dir =
    process.env.MARTA_GTFS_DIR || Path.join(__dirname, '..', '..', 'data', 'marta', 'gtfs');
  const index = loadScheduleIndex();
  if (!index?.rail) {
    throw new Error('schedule index has no rail trips: run scripts/marta/build-schedule-index.js');
  }
  return { index, lineGeom: buildLineGeometry(loadGtfs(dir), loadShapes(dir)) };
}

async function main({
  apply = false,
  only = REPAIRS,
  context = null,
  log = console.log,
  now = Date.now(),
} = {}) {
  const db = incidents.getDb();
  const needsSchedule = only.includes('pulse') || only.includes('ghost');
  const ctx = context ?? (needsSchedule ? scheduleContext() : {});
  const found = [];
  const add = (repair, table, list) => {
    if (only.includes(repair)) found.push(...list().map((f) => ({ ...f, repair, table })));
  };
  add('pulse', 'disruption_events', () => findPulses(db, ctx));
  add('thin-gap', 'disruption_events', () => findThinGaps(db));
  add('bunching', 'bunching_events', () => findBunching(db));
  add('ghost', 'ghost_events', () => findGhosts(db, ctx));
  add('roundup', 'roundup_anchors', () => findRoundups(db, found));
  const access = only.includes('access') ? findAccessibility(db) : { notices: [], merges: [] };

  const counts = {};
  for (const f of found) {
    counts[f.repair] = (counts[f.repair] || 0) + 1;
    log(`[${f.repair}] retract #${f.row.id} ${f.note} ${f.row.post_uri ?? ''}`);
  }
  for (const row of access.notices) {
    log(`[access] drop restoration notice ${row.source_id} ${row.station_slug}`);
  }
  for (const rows of access.merges) {
    log(
      `[access] merge ${rows.length} records into ${rows[0].source_id}: ${rows[0].station_slug} ${rows[0].unit_type} ${rows[0].unit_label}`,
    );
  }
  counts['access-notices'] = access.notices.length;
  counts['access-merged-away'] = access.merges.reduce((n, rows) => n + rows.length - 1, 0);
  log(`${apply ? 'applying' : '[dry-run] would apply'}: ${JSON.stringify(counts)}`);

  if (!apply || found.length + access.notices.length + access.merges.length === 0) return counts;

  const backup = `${db.name}.pre-repair-${new Date(now).toISOString().replace(/[:.]/g, '-')}`;
  db.prepare('VACUUM INTO ?').run(backup);
  log(`backup written to ${backup}`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS repair_retractions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repair TEXT NOT NULL,
      table_name TEXT NOT NULL,
      row_json TEXT NOT NULL,
      retracted_ts INTEGER NOT NULL
    )
  `);
  const keep = db.prepare(
    'INSERT INTO repair_retractions (repair, table_name, row_json, retracted_ts) VALUES (?, ?, ?, ?)',
  );
  db.transaction(() => {
    for (const { repair, table, row } of found) {
      keep.run(repair, table, JSON.stringify(row), now);
      // Events with a `posted` flag stay (cooldowns and history); the export
      // only publishes posted ones. The others have no such flag.
      const sql =
        table === 'ghost_events' || table === 'roundup_anchors'
          ? `DELETE FROM ${table} WHERE id = ?`
          : `UPDATE ${table} SET posted = 0 WHERE id = ?`;
      db.prepare(sql).run(row.id);
    }
    for (const row of [...access.notices, ...access.merges.flat()]) {
      keep.run('access', 'accessibility_outages', JSON.stringify(row), now);
    }
    for (const row of access.notices) {
      db.prepare('DELETE FROM accessibility_outages WHERE source_id = ?').run(row.source_id);
    }
    for (const rows of access.merges) mergeOutages(db, rows);
  })();
  return counts;
}

if (require.main === module) {
  const onlyArg = process.argv.find((a) => a.startsWith('--only='));
  const only = onlyArg ? onlyArg.slice('--only='.length).split(',') : REPAIRS;
  const unknown = only.filter((r) => !REPAIRS.includes(r));
  if (unknown.length) {
    console.error(`unknown repair: ${unknown.join(', ')} (expected ${REPAIRS.join(', ')})`);
    process.exit(1);
  }
  main({ apply: process.argv.includes('--apply'), only }).catch((e) => {
    console.error(e.stack || e);
    process.exit(1);
  });
}

module.exports = { main, postedAt };
