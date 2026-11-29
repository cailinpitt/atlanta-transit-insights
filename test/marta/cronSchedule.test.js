const test = require('node:test');
const assert = require('node:assert/strict');
const { jobIntervals, maxIntervalSeconds, parseField } = require('../../src/marta/cronSchedule');

test('parseField handles *, steps, ranges and lists', () => {
  assert.deepEqual([...parseField('*/15', [0, 59])], [0, 15, 30, 45]);
  assert.deepEqual([...parseField('13-58/15', [0, 59])], [13, 28, 43, 58]);
  assert.deepEqual([...parseField('1,31', [0, 59])], [1, 31]);
  assert.deepEqual([...parseField('7', [0, 6])], [0]);
  assert.throws(() => parseField('L', [1, 31]));
});

test('maxIntervalSeconds is the longest gap between runs', () => {
  assert.equal(maxIntervalSeconds(['*', '*', '*', '*', '*']), 60);
  assert.equal(maxIntervalSeconds(['*/5', '*', '*', '*', '*']), 300);
  assert.equal(maxIntervalSeconds(['13-58/15', '*', '*', '*', '*']), 900);
  assert.equal(maxIntervalSeconds(['40', '2', '*', '*', '*']), 86400);
  assert.equal(maxIntervalSeconds(['15', '4', '*', '*', '1']), 7 * 86400);
  assert.equal(maxIntervalSeconds(['0', '0', '31', '2', '*']), null); // never fires
});

test('jobIntervals reads cron-run.sh jobs from the crontab template', () => {
  const text = [
    '# comment * * * * * cron-run.sh ignored',
    '* * * * * __REPO__/bin/marta/cron-run.sh observe-buses __NODE__ x.js >> log 2>&1',
    '4-59/5 * * * * __REPO__/bin/marta/cron-run.sh bus-gaps __NODE__ y.js',
    '40 2 * * * __REPO__/bin/marta/cron-run.sh export-positions __NODE__ z.js',
    '*/2 * * * * $HOME/other/collect.sh',
  ].join('\n');
  assert.deepEqual(Object.fromEntries(jobIntervals(text)), {
    'observe-buses': 60,
    'bus-gaps': 300,
    'export-positions': 86400,
  });
});

test('every job in the real crontab template parses', () => {
  const Fs = require('node:fs');
  const Path = require('node:path');
  const text = Fs.readFileSync(
    Path.join(__dirname, '..', '..', 'cron', 'marta-crontab.txt'),
    'utf8',
  );
  const lines = text.split('\n').filter((l) => /cron-run\.sh/.test(l) && !l.trim().startsWith('#'));
  const intervals = jobIntervals(text);
  assert.ok(intervals.size >= 30, `got ${intervals.size}`);
  assert.equal(intervals.size, new Set(lines.map((l) => /cron-run\.sh\s+(\S+)/.exec(l)[1])).size);
});
