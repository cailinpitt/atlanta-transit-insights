const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyRailCancellation } = require('../../src/marta/alert/cancellation');

// Anchor on a fixed ET date so the parsed wall-clock departure resolves
// deterministically. 2026-06-17 12:00 ET ≈ 1750176000000 ms (DST, UTC-4).
const ANCHOR = Date.UTC(2026, 5, 17, 16, 0, 0); // noon ET

test('classifies the linked Blue Line example (cancellation + trailing delay aside)', () => {
  const c = classifyRailCancellation({
    headline: 'Rail Service Alert for Blue Line',
    description:
      'Update: Due to a previous issue on a Blue line train, the 3:59 p.m. Blue line departure from Indian Creek is cancelled. Delays continuing on the Blue line.',
    line: 'blue',
    anchorTs: ANCHOR,
  });
  assert.ok(c, 'should classify');
  assert.equal(c.origin, 'Indian Creek');
  assert.equal(c.depLabel, '3:59 PM');
  assert.equal(c.line, 'Blue');
  assert.equal(c.title, '3:59 PM Blue Line departure from Indian Creek cancelled');
  // 3:59 PM ET on the anchor day.
  const d = new Date(c.scheduledDepMs);
  assert.equal(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(d),
    '3:59 PM',
  );
});

test('stops the origin at the linking verb ("was"), not after it', () => {
  // Regression: the /i flag makes [A-Z] match lowercase too, so the lazy
  // origin capture used to swallow the verb — "from Doraville was canceled"
  // yielded origin "Doraville was".
  const c = classifyRailCancellation({
    headline: 'Rail Service Alert for Gold Line',
    description:
      'The 11:41 a.m. departure from Doraville was canceled, due to mechanical issue. Delay occurring with Gold line service.',
    line: 'gold',
    anchorTs: ANCHOR,
  });
  assert.ok(c);
  assert.equal(c.origin, 'Doraville');
  assert.equal(c.depLabel, '11:41 AM');
  assert.equal(c.title, '11:41 AM Gold Line departure from Doraville cancelled');
});

test('strips a leading article from the origin ("the Airport" → "Airport")', () => {
  const c = classifyRailCancellation({
    headline: 'Rail Service Alert for Gold Line',
    description: 'The 12:30 p.m. Gold line departure from the Airport is cancelled.',
    line: 'gold',
    anchorTs: ANCHOR,
  });
  assert.ok(c);
  // "the Airport" and "Airport" must collapse to one canonical origin so the
  // station shows up once in per-station breakdowns.
  assert.equal(c.origin, 'Airport');
  assert.equal(c.title, '12:30 PM Gold Line departure from Airport cancelled');
});

test('canonicalizes initials spacing ("H.E. Holmes" → "H. E. Holmes")', () => {
  const c = classifyRailCancellation({
    headline: 'Rail Service Alert for Blue Line',
    description: 'The 2:10 p.m. Blue line departure from H.E. Holmes is cancelled.',
    line: 'blue',
    anchorTs: ANCHOR,
  });
  assert.ok(c);
  assert.equal(c.origin, 'H. E. Holmes');
  assert.equal(c.title, '2:10 PM Blue Line departure from H. E. Holmes cancelled');
});

test('does not let initials in a station name ("H. E. Holmes") fragment the sentence', () => {
  // Regression: the sentence splitter broke on the periods in "H. E. Holmes",
  // stranding the clock time and the "cancelled" keyword in separate fragments,
  // so the alert never classified as a cancellation.
  const c = classifyRailCancellation({
    headline: 'Rail Service Alert for Blue Line',
    description:
      'Update: Due staffing shortages, the 2:10 p.m. Blue line departure from H. E. Holmes is cancelled. Delay continuing on the Blue line.',
    line: 'blue',
    anchorTs: ANCHOR,
  });
  assert.ok(c, 'should classify');
  assert.equal(c.depLabel, '2:10 PM');
  assert.equal(c.origin, 'H. E. Holmes');
  assert.equal(c.title, '2:10 PM Blue Line departure from H. E. Holmes cancelled');
});

test('classifies a pure cancellation with no origin', () => {
  const c = classifyRailCancellation({
    headline: 'Rail Service Alert for Red Line',
    description: 'The 7:15 a.m. Red line departure is cancelled.',
    line: 'red',
    anchorTs: ANCHOR,
  });
  assert.ok(c);
  assert.equal(c.origin, null);
  assert.equal(c.title, '7:15 AM Red Line departure cancelled');
});

test('rejects a vague reduced-service alert (no specific departure)', () => {
  const c = classifyRailCancellation({
    headline: 'Rail Service Alert for Green Line',
    description:
      'Green line is only servicing from Bankhead to Ashby, on the EB platform. Customers must board on the EB platform at Ashby for service to Bankhead.',
    line: 'green',
    anchorTs: ANCHOR,
  });
  assert.equal(c, null);
});

test('rejects a single-tracking alert with no cancelled departure', () => {
  const c = classifyRailCancellation({
    headline: 'Rail Service Alert for Gold Line',
    description:
      'Gold line single-tracking between Lindbergh and Buckhead due to a signal problem.',
    line: 'gold',
    anchorTs: ANCHOR,
  });
  assert.equal(c, null);
});

test('a delay aside with its own time does not steal the cancellation sentence', () => {
  // The cancellation sentence carries the cancelled departure; the delay
  // sentence has a different time and must not be picked.
  const c = classifyRailCancellation({
    headline: 'Rail Service Alert for Blue Line',
    description:
      'The 3:59 p.m. Blue line departure from Indian Creek is cancelled. Trains delayed until 4:30 p.m.',
    line: 'blue',
    anchorTs: ANCHOR,
  });
  assert.ok(c);
  assert.equal(c.depLabel, '3:59 PM');
});

test('returns null for empty text', () => {
  assert.equal(classifyRailCancellation({ headline: '', description: '', line: 'blue' }), null);
});

test('a notice naming several departures lists each one', () => {
  const anchorTs = Date.parse('2026-12-01T05:30:00-05:00') + 321;
  const c = classifyRailCancellation({
    description:
      'Due to staffing shortage, the following departures are canceled: 6:10 a.m. and 6:30 a.m. from Indian Creek, and 6:15 a.m. from Bankhead.',
    line: 'blue',
    anchorTs,
  });
  assert.deepEqual(
    c.departures.map((d) => [d.depLabel, d.origin]),
    [
      ['6:10 AM', 'Indian Creek'],
      ['6:30 AM', 'Indian Creek'],
      ['6:15 AM', 'Bankhead'],
    ],
  );
  assert.equal(c.scheduledDepMs, Date.parse('2026-12-01T06:10:00-05:00'));
});

test('departure times carry no anchor milliseconds, so reposts match', () => {
  const text = { description: 'The 3:55 p.m. departure from the Airport is cancelled.' };
  const day = Date.parse('2026-12-01T15:00:00-05:00');
  const a = classifyRailCancellation({ ...text, line: 'red', anchorTs: day + 553 });
  const b = classifyRailCancellation({ ...text, line: 'red', anchorTs: day + 60_213 });
  assert.equal(a.scheduledDepMs, b.scheduledDepMs);
});

test('24-hour and meridiem-less departure times are read', () => {
  const anchorTs = Date.parse('2026-12-01T14:00:00-05:00');
  const two = classifyRailCancellation({
    description:
      'The 15:00 NB gold line departure and the 15:20 NB red line departure from the Airport was cancelled.',
    anchorTs,
  });
  assert.deepEqual(
    two.departures.map((d) => [d.depLabel, d.line]),
    [
      ['3:00 PM', 'Gold'],
      ['3:20 PM', 'Red'],
    ],
  );
  const bare = classifyRailCancellation({
    description: 'The 2:31 Gold line departure from Doraville is cancelled.',
    anchorTs,
  });
  assert.equal(bare.depLabel, '2:31 PM');
});
