const test = require('node:test');
const assert = require('node:assert/strict');
const Fs = require('node:fs');
const Os = require('node:os');
const Path = require('node:path');

const TMP_DIR = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'marta-repair-test-'));
process.env.MARTA_HISTORY_DB_PATH = Path.join(TMP_DIR, 'marta.sqlite');

const storage = require('../../src/marta/storage');
const incidents = require('../../src/marta/shared/incidents');
const { main, postedAt } = require('../../bin/marta/backfill-data-repair');

test.after(() => {
  storage.closeDb();
  Fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

// The record key Bluesky would mint for a post made at `ts`.
function postUri(ts) {
  const chars = '234567abcdefghijklmnopqrstuvwxyz';
  let n = (BigInt(ts) * 1000n) << 10n;
  let key = '';
  for (let i = 0; i < 13; i++) {
    key = chars[Number(n % 32n)] + key;
    n /= 32n;
  }
  return `at://did:plc:test/app.bsky.feed.post/${key}`;
}

const SWITCH = Date.parse('2026-11-03T23:00:00-05:00');
const only = ['thin-gap', 'bunching', 'roundup', 'access'];
const run = (opts) => main({ only, log: () => {}, ...opts });

function seed() {
  const db = incidents.getDb();
  const event = db.prepare(
    `INSERT INTO disruption_events (ts, kind, line, source, posted, post_uri)
     VALUES (?, 'bus', ?, 'observed-thin', 1, ?)`,
  );
  event.run(SWITCH - 40 * 60_000, '22', postUri(SWITCH));
  event.run(SWITCH - 3 * 3600_000, '96', postUri(SWITCH - 2 * 3600_000));
  const bunch = db.prepare(
    `INSERT INTO bunching_events (ts, kind, route, vehicle_count, severity_ft, posted, post_uri)
     VALUES (?, 'rail', 'GOLD', 2, ?, 1, ?)`,
  );
  bunch.run(SWITCH, 0, postUri(SWITCH + 1));
  bunch.run(SWITCH, 1700, postUri(SWITCH + 2));
  db.prepare(
    `INSERT INTO roundup_anchors (kind, line, post_uri, ts, expires_ts, signals)
     VALUES ('bus', '22', ?, ?, ?, 'thin-gap')`,
  ).run(postUri(SWITCH + 60_000), SWITCH - 40 * 60_000, SWITCH + 3600_000);
  const outage = storage.getDb().prepare(
    `INSERT INTO accessibility_outages
       (source_id, agency, station_slug, unit_type, unit_label, description,
        first_seen_ts, last_seen_ts, restored_ts, active)
     VALUES (?, 'marta', 'west-lake-station', 'escalator', '1', ?, ?, ?, ?, ?)`,
  );
  const hour = 3600_000;
  outage.run('n1', 'Escalator 1 is out of service.', 0, hour, 24 * hour, 0);
  outage.run('n2', 'Escalator 1 is out of service.', 24.1 * hour, 30 * hour, null, 1);
  outage.run('n3', 'Escalator 1 is back in service.', 100 * hour, 101 * hour, 102 * hour, 0);
}

test('record keys decode to their posting time', () => {
  assert.equal(postedAt(postUri(SWITCH)), SWITCH);
});

test('repair is dry by default, applies once, and keeps what it removes', async () => {
  seed();
  const db = incidents.getDb();
  const posted = () =>
    db.prepare('SELECT COUNT(*) AS n FROM disruption_events WHERE posted = 1').get().n;
  const expected = {
    'thin-gap': 1,
    bunching: 1,
    roundup: 1,
    'access-notices': 1,
    'access-merged-away': 1,
  };

  assert.deepEqual(await run(), expected);
  assert.equal(posted(), 2);

  assert.deepEqual(await run({ apply: true }), expected);
  assert.equal(Fs.readdirSync(TMP_DIR).filter((f) => f.includes('.pre-repair-')).length, 1);
  const after = incidents.getDb();
  assert.equal(posted(), 1);
  assert.equal(after.prepare('SELECT COUNT(*) AS n FROM roundup_anchors').get().n, 0);
  assert.equal(after.prepare('SELECT COUNT(*) AS n FROM repair_retractions').get().n, 6);
  const [outage, ...others] = storage.getAccessibilityOutages(0);
  assert.equal(others.length, 0);
  assert.deepEqual([outage.sourceId, outage.firstSeenTs, outage.restoredTs], ['n1', 0, null]);

  assert.deepEqual(await run({ apply: true }), {
    'access-notices': 0,
    'access-merged-away': 0,
  });
});
