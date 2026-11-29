const test = require('node:test');
const assert = require('node:assert/strict');

const { graphemeLength, trimToLimit, firstThatFits } = require('../../src/shared/post');
const { buildPostText: buildGapText } = require('../../src/marta/bus/gapPost');
const { buildPostText: buildBusSpeedmapText } = require('../../src/marta/bus/speedmapPost');
const { buildSpeedmapPostText } = require('../../src/marta/rail/post');
const { postText } = require('../../src/marta/shared/bluesky');

const LONG_STOP_A = 'Memorial Drive Southeast @ Clifton Street Southeast Eastbound Far Side';
const LONG_STOP_B = 'Candler Road Southeast @ Glenwood Road Southeast Northbound Near Side';

function longGap() {
  return {
    route: '75',
    gapMin: 87,
    expectedMin: 25,
    flankBefore: { stopName: LONG_STOP_A },
    flankAfter: { stopName: LONG_STOP_B },
    leading: { vehicleId: '2303' },
    trailing: { vehicleId: '2417' },
  };
}

const ctx = {
  routeTitle: 'Route 75 (Lawrenceville Highway / Tucker / Indian Creek Station)',
  direction: 'Northbound toward Indian Creek Station',
  nearStopName: 'N Indian Creek Dr @ Hill St',
};
const callouts = ['3rd gap on Route 75 today', 'worst gap on Route 75 this week'];

test('gap posts that would exceed 300 graphemes shed detail instead of failing', () => {
  const text = buildGapText(longGap(), ctx, callouts, { leadingDev: 2, trailingDev: 1 });
  assert.ok(graphemeLength(text) <= 300, `got ${graphemeLength(text)}`);
  assert.match(text, /Route 75/);
  assert.match(text, /87 min gap/);
});

test('short gap posts are unchanged (all detail kept)', () => {
  const gap = { ...longGap(), flankBefore: { stopName: 'A St' }, flankAfter: { stopName: 'B St' } };
  const text = buildGapText(gap, { routeTitle: 'Route 75' }, ['3rd gap today'], {
    leadingDev: 2,
    trailingDev: 1,
  });
  assert.match(text, /between A St and B St/);
  assert.match(text, /Last seen: #2303/);
  assert.match(text, /3rd gap today/);
});

test('speedmap posts drop the legend before exceeding the cap', () => {
  const now = new Date('2026-11-29T17:00:00-05:00');
  const start = new Date(now.getTime() - 3600e3);
  const longCallouts = ['slowest hour on this route this week', '2nd slowest on Route 121 today'];
  const bus = buildBusSpeedmapText(
    'Route 121 (Memorial Drive OTP / Pleasantdale)',
    'Eastbound toward Stone Mountain',
    { avg: 7.4 },
    start,
    now,
    longCallouts,
  );
  assert.ok(graphemeLength(bus) <= 300, `bus got ${graphemeLength(bus)}`);
  assert.match(bus, /average speed 7\.4 mph/);
  const rail = buildSpeedmapPostText('RED', 'N', { avg: 31.2 }, start, now, longCallouts);
  assert.ok(graphemeLength(rail) <= 300, `rail got ${graphemeLength(rail)}`);
  // Without callouts the full legend still fits and is kept.
  const plain = buildSpeedmapPostText('RED', 'N', { avg: 31.2 }, start, now, []);
  assert.match(plain, /Each colored segment/);
});

test('trimToLimit cuts at a grapheme boundary and never leaves half a link', () => {
  const emoji = '🚌'.repeat(400);
  const cut = trimToLimit(emoji);
  assert.equal(graphemeLength(cut), 300);
  assert.ok(cut.endsWith('…'));

  const withLink = `${'x'.repeat(280)} https://atlantatransitalerts.app/event/abcdefghijklmnop`;
  const trimmed = trimToLimit(withLink);
  assert.ok(graphemeLength(trimmed) <= 300);
  assert.doesNotMatch(trimmed, /https:\/\//);
  assert.equal(trimToLimit('short'), 'short');
});

test('firstThatFits prefers the most complete candidate that fits', () => {
  assert.equal(firstThatFits(['a'.repeat(301), 'b'.repeat(10)]), 'b'.repeat(10));
  assert.equal(firstThatFits(['ok', 'shorter']), 'ok');
  assert.equal(graphemeLength(firstThatFits(['c'.repeat(500)])), 300);
});

test('postText trims over-long text instead of letting Bluesky reject it', async () => {
  const posts = [];
  const agent = {
    post: async (p) => {
      posts.push(p);
      return { uri: 'at://did:plc:x/app.bsky.feed.post/1', cid: 'c' };
    },
  };
  await postText(agent, 'y'.repeat(350));
  assert.equal(graphemeLength(posts[0].text), 300);
});
