// Normalize the bus realtime feed's `trip.routeId` to the PUBLIC route number.
//
// Every bus table keys on the public number ("15"): thin-gaps, pulse, the
// cancellation rollups, the web export, and the position archive. Until
// 2026-11-03 ~22:33 ET MARTA's GTFS-rt reported exactly that. Since then it
// reports the internal GTFS `route_id` ("29140"), which silently broke every
// detector that looks observations up by route (see docs/MARTA_FEEDS.md).
//
// Map through static routes.txt at ingest so storage stays on public numbers
// whichever form the feed sends:
//   - already a route_short_name  → unchanged
//   - a known route_id            → that route's route_short_name
//   - neither (static feed stale) → unchanged, warned once per value
// Only routes.txt is read (small), so the every-minute observers stay cheap.
const Fs = require('node:fs');
const Path = require('node:path');
const { parseCsv } = require('../gtfs');

const DEFAULT_GTFS_DIR = Path.join(__dirname, '..', '..', '..', 'data', 'marta', 'gtfs');

// Pure: build the lookup from parsed routes.txt rows.
function buildRouteIdIndex(routes) {
  const shortNames = new Set();
  const shortById = new Map();
  const longByShort = new Map(); // "1" → "Joseph E. Lowery Blvd / 17th St" (dashboard labels)
  for (const r of routes || []) {
    const short = String(r.route_short_name || '').trim();
    if (!short) continue;
    shortNames.add(short);
    if (r.route_id) shortById.set(String(r.route_id), short);
    const long = String(r.route_long_name || '').trim();
    if (long) longByShort.set(short, long);
  }
  return { shortNames, shortById, longByShort };
}

// Pure: map one realtime route value through the index.
function toPublicRoute(raw, index) {
  if (raw == null || !index) return raw;
  const s = String(raw);
  if (index.shortNames.has(s)) return s;
  return index.shortById.get(s) ?? s;
}

function loadRouteIdIndex(dir = DEFAULT_GTFS_DIR) {
  return buildRouteIdIndex(parseCsv(Fs.readFileSync(Path.join(dir, 'routes.txt'), 'utf8')));
}

// Process-lifetime cache. The observers are one-shot cron jobs, so a nightly
// static-GTFS refresh is picked up by the next run.
let cached;
const warned = new Set();

function cachedIndex() {
  if (cached === undefined) {
    try {
      cached = loadRouteIdIndex();
    } catch (e) {
      console.warn(`routeIds: could not load routes.txt (${e.message}); storing raw route ids`);
      cached = null;
    }
  }
  return cached;
}

// Normalize the realtimeRouteId of each parsed vehicle / trip update.
function normalizeRealtimeRoutes(items, index = cachedIndex()) {
  if (!index) return items;
  return items.map((item) => {
    const raw = item.realtimeRouteId;
    const mapped = toPublicRoute(raw, index);
    if (raw != null && mapped === String(raw) && !index.shortNames.has(mapped)) {
      if (!warned.has(mapped)) {
        warned.add(mapped);
        console.warn(`routeIds: unknown realtime route "${mapped}" (static GTFS stale?)`);
      }
    }
    return mapped === raw ? item : { ...item, realtimeRouteId: mapped };
  });
}

module.exports = {
  buildRouteIdIndex,
  toPublicRoute,
  loadRouteIdIndex,
  normalizeRealtimeRoutes,
};
