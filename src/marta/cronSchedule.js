// Expected run interval per cron-run.sh job, read from cron/marta-crontab.txt,
// so the health dashboard can flag a job that stopped running entirely (one
// that never fails never shows up as "failing"). See docs/MONITORING.md.
//
// Supports the cron syntax the template uses: *, n, a-b, */n, a-b/n and
// comma lists, in all five fields, with standard day-of-month / day-of-week OR
// semantics when both are restricted.

const FIELD_RANGES = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 6], // day of week (7 is also Sunday)
];

function parseField(spec, [lo, hi]) {
  const out = new Set();
  for (const part of spec.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`unsupported cron field "${spec}"`);
    const step = m[4] ? Number(m[4]) : 1;
    let from = lo;
    let to = hi;
    if (m[2] != null) {
      from = Number(m[2]);
      to = m[3] != null ? Number(m[3]) : m[4] ? hi : from;
    }
    for (let v = from; v <= to; v += step) out.add(v === 7 && hi === 6 ? 0 : v);
  }
  return out;
}

function parseSchedule(fields) {
  const sets = fields.map((f, i) => parseField(f, FIELD_RANGES[i]));
  return { sets, domStar: fields[2] === '*', dowStar: fields[4] === '*' };
}

function matches({ sets, domStar, dowStar }, d) {
  const [min, hour, dom, mon, dow] = sets;
  if (!min.has(d.getUTCMinutes()) || !hour.has(d.getUTCHours()) || !mon.has(d.getUTCMonth() + 1))
    return false;
  const domOk = dom.has(d.getUTCDate());
  const dowOk = dow.has(d.getUTCDay());
  if (domStar && dowStar) return true;
  if (domStar) return dowOk;
  if (dowStar) return domOk;
  return domOk || dowOk;
}

// Longest gap between consecutive runs (seconds), simulated minute by minute
// over two weeks (three months for monthly jobs) on a fixed calendar (UTC
// getters stand in for the server's local clock; DST shifts are ignored).
// Null if it never fires.
function maxIntervalSeconds(fields) {
  const sched = parseSchedule(fields);
  const start = Date.UTC(2026, 0, 5); // a Monday
  const simulate = (days) => {
    const out = [];
    for (let i = 0; i < days * 24 * 60; i++)
      if (matches(sched, new Date(start + i * 60_000))) out.push(i);
    return out;
  };
  // Two weeks covers every job but the monthly ones; only those pay for the
  // longer simulation (this runs every minute in export-metrics).
  let runs = simulate(14);
  if (runs.length < 2) runs = simulate(92);
  if (runs.length === 0) return null;
  if (runs.length === 1) return 7 * 24 * 3600;
  let max = 0;
  for (let i = 1; i < runs.length; i++) max = Math.max(max, runs[i] - runs[i - 1]);
  return max * 60;
}

// { job → expected interval seconds } for every cron-run.sh line. A job listed
// twice keeps its shortest interval.
function jobIntervals(crontabText) {
  const out = new Map();
  for (const line of crontabText.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const m = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+.*cron-run\.sh\s+(\S+)/.exec(t);
    if (!m) continue;
    const interval = maxIntervalSeconds(m.slice(1, 6));
    if (interval == null) continue;
    const job = m[6];
    out.set(job, Math.min(out.get(job) ?? Infinity, interval));
  }
  return out;
}

module.exports = { jobIntervals, maxIntervalSeconds, parseField };
