const test = require('node:test');
const assert = require('node:assert/strict');
const Path = require('node:path');
const Fs = require('node:fs');
const Os = require('node:os');

const recap = require('../../src/marta/recap');
const { publishThread } = require('../../src/marta/shared/postThread');
const { graphemeLength } = require('../../src/shared/post');

test('rangeForWindow: week is the trailing 7 days, month the prior Eastern month', () => {
  const now = Date.parse('2026-12-13T15:45:00Z'); // Sun 10:45 ET
  const week = recap.rangeForWindow('week', now);
  assert.equal(week.until - week.since, 7 * 86400000);
  assert.equal(week.label, 'Dec 6 – 13');

  const month = recap.rangeForWindow('month', Date.parse('2027-01-01T15:45:00Z'));
  assert.equal(month.label, 'Dec 1 – 31, 2026');
  assert.equal(new Date(month.since).toISOString(), '2026-12-01T05:00:00.000Z');
  assert.equal(new Date(month.until).toISOString(), '2027-01-01T05:00:00.000Z');
});

test('serviceDatesInRange lists Eastern dates that start before `until`', () => {
  const now = Date.parse('2026-12-13T15:45:00Z');
  const { since, until } = recap.rangeForWindow('week', now);
  assert.deepEqual(recap.serviceDatesInRange(since, until), [
    '20261206',
    '20261207',
    '20261208',
    '20261209',
    '20261210',
    '20261211',
    '20261212',
  ]);
});

test('formatDelta: percent change for counts, points for rates, null without a baseline', () => {
  assert.equal(recap.formatDelta(110, 165), '▼ 33%');
  assert.equal(recap.formatDelta(5, 0), null);
  assert.equal(recap.formatDelta(0.11, 0.09, { rate: true }), '▲ 2.0 pts');
  assert.equal(recap.formatDelta(0.11, null, { rate: true }), null);
});

function writeGtfs(dir) {
  const w = (name, rows) => Fs.writeFileSync(Path.join(dir, name), `${rows.join('\n')}\n`);
  w('calendar.txt', [
    'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date',
    'WK,1,1,1,1,1,0,0,20261212,20270416',
    'SA,0,0,0,0,0,1,0,20261212,20270416',
  ]);
  w('calendar_dates.txt', ['service_id,date,exception_type', 'WK,20261214,2']);
  return {
    trips: [
      { route_id: 'r15', service_id: 'WK', trip_id: 'a' },
      { route_id: 'r15', service_id: 'WK', trip_id: 'b' },
      { route_id: 'r15', service_id: 'SA', trip_id: 'c' },
      { route_id: 'rRED', service_id: 'WK', trip_id: 'd' },
    ],
    routesById: new Map([
      ['r15', { route_id: 'r15', route_short_name: '15', route_type: '3' }],
      ['rRED', { route_id: 'rRED', route_short_name: 'RED', route_type: '1' }],
    ]),
  };
}

test('scheduledBusTrips counts bus trips per route per date, honoring exceptions', () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'marta-recap-gtfs-'));
  try {
    const gtfs = writeGtfs(dir);
    // 12-11 predates the feed (uses its timetable); 12-12 is a Saturday;
    // 12-14 is a Monday the exception removes weekday service from.
    const out = recap.scheduledBusTrips(gtfs, dir, ['20261211', '20261212', '20261214']);
    assert.equal(out.get('20261211').get('15'), 2);
    assert.equal(out.get('20261212').get('15'), 1);
    assert.equal(out.get('20261214').get('15'), undefined);
    assert.equal(out.get('20261211').get('RED'), undefined); // rail is not bus
  } finally {
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadBusCancellations skips untracked/partial days and reports coverage', () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'marta-recap-db-'));
  process.env.MARTA_HISTORY_DB_PATH = Path.join(dir, 'marta.sqlite');
  const mods = [
    '../../src/marta/storage',
    '../../src/marta/shared/incidents',
    '../../src/marta/recap',
  ];
  for (const m of mods) delete require.cache[require.resolve(m)];
  const storage = require('../../src/marta/storage');
  const { getDb } = require('../../src/marta/shared/incidents');
  const fresh = require('../../src/marta/recap');
  require('../../src/marta/bus/cancellationStore').recordCanceledTrips([]);
  try {
    const ins = getDb().prepare(
      'INSERT INTO bus_cancellations (trip_id, service_date, route, first_seen_ts) VALUES (?, ?, ?, 0)',
    );
    // Ledger starts 12-09 (partial, so skipped); 12-10 and 12-11 are tracked.
    ins.run('x', '20261209', '15');
    ins.run('y', '20261210', '15');
    ins.run('z', '20261211', '15');
    ins.run('w', '20261211', '83');
    const now = Date.parse('2026-12-13T15:45:00Z');
    const { since, until } = fresh.rangeForWindow('week', now);
    const scheduledFor = (dates) =>
      new Map(
        dates.map((d) => [
          d,
          new Map([
            ['15', 10],
            ['83', 4],
          ]),
        ]),
      );
    const r = fresh.loadBusCancellations({ since, until, scheduledFor });
    assert.equal(r.days, 7);
    assert.equal(r.trackedDays, 2);
    assert.deepEqual(r.totals, { cancelled: 3, scheduled: 28, rate: 3 / 28 });

    const text = fresh.buildBusCancellationText({
      windowLabel: 'Dec 6 – 13',
      recap: r,
      formatRoute: (x) => `#${x}`,
    });
    assert.match(text, /^🚫 Bus trips MARTA cancelled, Dec 6 – 13/);
    assert.match(text, /Based on 2 of 7 days tracked\./);
  } finally {
    storage.closeDb();
    for (const m of mods) delete require.cache[require.resolve(m)];
    delete process.env.MARTA_HISTORY_DB_PATH;
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildSummaryText leads with stats and falls back when long', () => {
  const text = recap.buildSummaryText({
    title: '🚆 MARTA trains, week in review: Dec 6 – 13',
    window: 'week',
    unit: 'line',
    stats: [
      { text: '36 bunches', delta: '▼ 8%' },
      { text: '28 headway gaps', delta: null },
    ],
    callouts: ['Most gaps: Red (19)'],
  });
  assert.match(text, /36 bunches \(▼ 8% vs prior week\)/);
  assert.match(text, /28 headway gaps\n/);
  assert.match(text, /Most gaps: Red \(19\)/);
  assert.match(text, /Details by line in the thread/);
});

test('buildRailStoppageText lists the longest waits within the post limit', () => {
  const ts = Date.parse('2026-12-12T20:00:00Z'); // a Saturday in ET
  const stoppages = [
    { ts, line: 'GOLD', from: 'CIVIC CENTER Station', to: 'LENOX Station', minutes: 62 },
    { ts, line: 'RED', from: 'ARTS CENTER Station', to: 'PEACHTREE CENTER Station', minutes: 58 },
  ];
  const text = recap.buildRailStoppageText({
    windowLabel: 'Dec 6 – 13',
    stoppages,
    stationName: (s) => s.replace(/ Station$/, '').toLowerCase(),
  });
  assert.match(text, /2 stretches went without a train well past schedule: Red 1 · Gold 1/);
  assert.match(text, /· 62 min — Sat Gold, civic center – lenox/);
  assert.ok(graphemeLength(text) <= 300);
});

test('publishThread hangs each reply off the previous post under one root', async () => {
  const calls = [];
  const fake =
    (kind) =>
    async (...args) => {
      calls.push({ kind, ref: args.at(-1) });
      const i = calls.length;
      return { uri: `at://p${i}`, cid: `c${i}`, url: `https://x/${i}` };
    };
  const log = console.log;
  console.log = () => {};
  try {
    await publishThread(
      {},
      [
        { name: 'summary', text: 's', image: Buffer.from(''), alt: 'a' },
        { name: 'gaps', text: 'g', image: Buffer.from(''), alt: 'a' },
        { name: 'stoppages', text: 't' },
      ],
      { postWithImage: fake('image'), postText: fake('text') },
    );
  } finally {
    console.log = log;
  }
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['image', 'image', 'text'],
  );
  assert.equal(calls[0].ref, undefined);
  assert.equal(calls[2].ref.root.uri, 'at://p1');
  assert.equal(calls[2].ref.parent.uri, 'at://p2');
});
