// Shared tick-loop for the MARTA observe scripts. Cron's finest granularity is
// 1 minute, so to capture denser snapshots (rail speed comes from position
// deltas; bus ghost detection wants several polls/hour) a single cron firing can
// run multiple ticks spaced by `intervalMs`, measured start-to-start so fetch
// time doesn't push the last tick past the next cron firing. Deps are injected
// so the loop unit-tests without sleeping or hitting the network.
function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runTicks(
  tick,
  { ticks = 1, intervalMs = 30_000, sleep = defaultSleep, now = Date.now } = {},
) {
  const start = now();
  for (let i = 0; i < ticks; i++) {
    if (i > 0) await sleep(Math.max(0, start + i * intervalMs - now()));
    await tick(i);
  }
}

// Run one upstream fetch and record its outcome in feed_fetches (health
// dashboard: an erroring feed and an empty one otherwise look the same).
// Errors are recorded, then rethrown so callers keep their own handling.
// `record` is injectable so tests never touch the real DB.
function defaultRecord(outcome) {
  require('./storage').recordFeedFetch(outcome);
}

async function trackFetch(feed, fn, record = defaultRecord) {
  try {
    const result = await fn();
    record({ feed, ok: true });
    return result;
  } catch (e) {
    record({ feed, ok: false, error: e.message });
    throw e;
  }
}

module.exports = { runTicks, defaultSleep, trackFetch };
