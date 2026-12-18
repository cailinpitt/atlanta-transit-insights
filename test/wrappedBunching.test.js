const test = require('node:test');
const assert = require('node:assert/strict');
const { groupBunches, parsePost, summarize } = require('../scripts/wrapped/bunching-posts');
const { buildEpisodes } = require('../scripts/wrapped/bunching-positions');

const MIN = 60_000;
const seen = (minute, ids, route = '15') => ({
  t: minute * MIN,
  mode: 'bus',
  route,
  direction: '0',
  ids,
  spanFt: 100,
});

test('a bunch that lasts, re-forms or grows is counted once', () => {
  const lasting = buildEpisodes([seen(0, ['a', 'b']), seen(1, ['a', 'b']), seen(2, ['a', 'b'])]);
  assert.equal(lasting.length, 1);
  const reformed = buildEpisodes([seen(0, ['a', 'b']), seen(9, ['a', 'b'])]);
  assert.equal(reformed.length, 1);
  const grown = buildEpisodes([seen(0, ['a', 'b']), seen(1, ['a', 'b', 'c']), seen(2, ['b', 'c'])]);
  assert.equal(grown.length, 1);
  assert.equal(grown[0].peak.ids.length, 3);
});

test('two bunches that merge are one', () => {
  const merged = buildEpisodes([
    seen(0, ['a', 'b']),
    seen(1, ['c', 'd']),
    seen(2, ['a', 'b', 'c', 'd']),
  ]);
  assert.equal(merged.length, 1);
});

test('separate vehicles, routes or a long break are separate bunches', () => {
  assert.equal(buildEpisodes([seen(0, ['a', 'b']), seen(0, ['c', 'd'])]).length, 2);
  assert.equal(buildEpisodes([seen(0, ['a', 'b']), seen(1, ['a', 'b'], '2')]).length, 2);
  assert.equal(buildEpisodes([seen(0, ['a', 'b']), seen(30, ['a', 'b'])]).length, 2);
});

const at = (iso) => Date.parse(`${iso}-04:00`);
const post = (time, vehicles, route = '15') => ({ ts: at(`2026-07-01T${time}`), route, vehicles });

test('posts sharing a vehicle within an hour are one bunch, chained', () => {
  const groups = groupBunches([
    post('08:00:00', ['1', '2']),
    post('08:50:00', ['2', '3']),
    post('09:40:00', ['3', '4']),
    post('11:00:00', ['3', '4']),
    post('08:00:00', ['1', '2'], '2'),
  ]);
  assert.equal(groups.length, 3);
});

test('reads a bunching post and leaves out replies and doubled trains', () => {
  const text = '🚇 Blue Line - Eastbound\n\n2 trains within 5 ft\n\nTrains: #111 (1), #104 (2)';
  assert.deepEqual(parsePost('train', text).vehicles, ['111', '104']);
  assert.equal(parsePost('train', '🚇 MARTA Rail · timelapse\n\n2 trains'), null);
  const raw = [
    { uri: 'a/1', ts: at('2026-07-01T08:00:00'), text },
    { uri: 'a/2', ts: at('2026-07-01T08:01:00'), text, reply: true },
    { uri: 'a/3', ts: at('2026-07-01T09:00:00'), text: text.replace('5 ft', '0.5 mi') },
  ];
  const out = summarize('train', raw, 2026);
  assert.equal(out.distinct, 1);
  assert.equal(out.excluded.rail_under_300_ft, 1);
  assert.equal(out.excluded.replies, 1);
});
