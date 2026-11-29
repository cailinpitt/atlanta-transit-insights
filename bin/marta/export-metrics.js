#!/usr/bin/env node
// Push health metrics to Grafana Cloud's Prometheus, once a minute from cron.
// Reads the history DB read-only plus the cron-run.sh job-status files, host
// memory/disk, and the website data's Last-Modified; renders Influx line
// protocol (src/marta/metrics.js) and POSTs it. See docs/MONITORING.md.
//
// Config (.env, server only):
//   GRAFANA_METRICS_URL         https://<prom-host>/api/v1/push/influx/write
//   GRAFANA_METRICS_USER        the Prometheus instance id
//   GRAFANA_METRICS_TOKEN_FILE  file holding a Cloud access-policy token (metrics:write)
// Unset → nothing is pushed (dev checkouts). --dry-run prints the payload.
require('../../src/shared/env');

const Fs = require('node:fs');
const Path = require('node:path');
const axios = require('axios');
const Database = require('better-sqlite3');
const {
  AGE_BUCKETS,
  collectDbMetrics,
  jobMetrics,
  point,
  toLineProtocol,
} = require('../../src/marta/metrics');
const { jobIntervals } = require('../../src/marta/cronSchedule');
const { dayBounds } = require('../../src/marta/positionsArchive');
const { loadRouteIdIndex } = require('../../src/marta/bus/routeIds');
const { runBin } = require('../../src/marta/shared/runBin');

const REPO = Path.join(__dirname, '..', '..');
const DB_PATH = process.env.MARTA_HISTORY_DB_PATH || Path.join(REPO, 'state', 'marta.sqlite');
const JOB_STATUS_DIR = Path.join(REPO, 'state', 'job-status');
const WEB_DATA_URL = 'https://data.atlantatransitalerts.app/alerts-recent.json';
const SITE_URL = 'https://atlantatransitalerts.app/';
const HTTP_TIMEOUT_MS = 10_000;
const CRONTAB_TEMPLATE = Path.join(REPO, 'cron', 'marta-crontab.txt');
const MANIFEST_PATH =
  process.env.POSITIONS_MANIFEST_PATH || Path.join(REPO, 'state', 'positions-manifest.json');
// The site view is re-derived only when alerts-recent.json changes (~15 min);
// in between, the cached points are re-sent so the series stay continuous.
const SITE_VIEW_CACHE = Path.join(REPO, 'state', 'metrics-site-view.json');
// Files the nightly gtfs-refresh rewrites. Stale ones mean that job is broken
// and route ids / headways are drifting from reality. (Not routes.txt itself:
// unzip keeps MARTA's archive timestamps, so its mtime says nothing about the
// refresh; the zip is rewritten on every download.)
const REFRESHED_FILES = {
  'gtfs-zip': Path.join(REPO, 'data', 'marta', 'google_transit.zip'),
  'schedule-index':
    process.env.MARTA_SCHEDULE_INDEX_PATH ||
    Path.join(REPO, 'data', 'marta', 'schedule-index.json'),
  'schedule-db': Path.join(REPO, 'data', 'marta', 'schedule.sqlite'),
};

function readNumbers(path) {
  try {
    return Fs.readFileSync(path, 'utf8').trim().split(/\s+/).map(Number);
  } catch (_e) {
    return null;
  }
}

// state/job-status/<job>.{last,ok,skip} → one status per job.
function readJobStatuses(dir = JOB_STATUS_DIR) {
  let names;
  try {
    names = Fs.readdirSync(dir);
  } catch (_e) {
    return [];
  }
  const jobs = new Set(
    names.filter((n) => /\.(last|ok|skip)$/.test(n)).map((n) => n.replace(/\.(last|ok|skip)$/, '')),
  );
  return [...jobs].sort().map((job) => {
    const last = readNumbers(Path.join(dir, `${job}.last`));
    const ok = readNumbers(Path.join(dir, `${job}.ok`));
    const skip = readNumbers(Path.join(dir, `${job}.skip`));
    return {
      job,
      lastStart: last?.[0] ?? null,
      lastEnd: last?.[1] ?? null,
      lastExit: last?.[2] ?? null,
      lastSuccess: ok?.[0] ?? null,
      lastSkip: skip?.[0] ?? null,
    };
  });
}

function hostMetrics() {
  const out = [];
  try {
    const mem = Fs.readFileSync('/proc/meminfo', 'utf8');
    const kb = (key) => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(mem)?.[1]);
    out.push(point('marta_host_mem_available_ratio', kb('MemAvailable') / kb('MemTotal')));
  } catch (_e) {
    // Not Linux (dev): skip.
  }
  try {
    const fs = Fs.statfsSync(REPO);
    out.push(point('marta_host_disk_free_ratio', fs.bavail / fs.blocks));
  } catch (_e) {
    // statfs unavailable: skip.
  }
  for (const suffix of ['', '-wal']) {
    try {
      out.push(
        point('marta_db_size_bytes', Fs.statSync(`${DB_PATH}${suffix}`).size, {
          file: suffix ? 'wal' : 'db',
        }),
      );
    } catch (_e) {
      // missing file: skip.
    }
  }
  return out;
}

function fileAgeMetrics(now) {
  const out = [];
  for (const [file, path] of Object.entries(REFRESHED_FILES)) {
    try {
      out.push(point('marta_file_age_seconds', (now - Fs.statSync(path).mtimeMs) / 1000, { file }));
    } catch (_e) {
      // missing: the dashboard shows no data for it.
    }
  }
  return out;
}

function jobIntervalMetrics() {
  try {
    const intervals = jobIntervals(Fs.readFileSync(CRONTAB_TEMPLATE, 'utf8'));
    return [...intervals].map(([job, s]) =>
      point('marta_job_expected_interval_seconds', s, { job }),
    );
  } catch (e) {
    console.warn(`export-metrics: could not read job schedule (${e.message})`);
    return [];
  }
}

// Position archive progress: the newest Atlanta day committed to the public
// Parquet manifest. Should be yesterday after each nightly export.
function archiveMetrics(now) {
  try {
    const manifest = JSON.parse(Fs.readFileSync(MANIFEST_PATH, 'utf8'));
    const committed = Object.entries(manifest.days || {})
      .filter(([, e]) => e?.committed)
      .map(([d]) => d)
      .sort();
    const newest = committed[committed.length - 1];
    if (!newest) return [];
    // Lag past the end of that Atlanta day (DST-correct).
    const { end } = dayBounds(newest);
    return [point('marta_positions_archive_lag_seconds', (now - end) / 1000)];
  } catch (_e) {
    return [];
  }
}

async function headAge(url, name, now) {
  try {
    const res = await axios.head(url, { timeout: HTTP_TIMEOUT_MS });
    const modified = Date.parse(res.headers['last-modified']);
    return { modified, points: [point(name, (now - modified) / 1000)] };
  } catch (e) {
    console.warn(`export-metrics: HEAD ${url} failed (${e.message})`);
    return { modified: null, points: [] };
  }
}

// What visitors actually see: active incidents on the site by source and age,
// from alerts-recent.json (the 46 stuck thin-gaps showed here as "open 24+
// days"). Fetched only when its Last-Modified changes.
function siteViewPoints(doc, now) {
  const counts = new Map();
  const oldest = new Map();
  for (const inc of doc?.incidents || []) {
    if (!inc?.lifecycle?.active) continue;
    const srcs = inc.sources || [];
    const source = srcs.includes('bot') ? (srcs.includes('marta') ? 'both' : 'bot') : 'marta';
    const age = (now - inc.lifecycle.first_seen_ts) / 1000;
    const bucket = AGE_BUCKETS.find(([, hi]) => age < hi)[0];
    const key = `${source}|${bucket}`;
    counts.set(key, (counts.get(key) || 0) + 1);
    oldest.set(source, Math.max(oldest.get(source) || 0, age));
  }
  const out = [];
  for (const source of ['bot', 'marta', 'both']) {
    for (const [bucket] of AGE_BUCKETS)
      out.push(
        point('marta_site_active_incidents_by_age', counts.get(`${source}|${bucket}`) || 0, {
          source,
          age: bucket,
        }),
      );
    if (oldest.has(source))
      out.push(
        point('marta_site_active_incident_oldest_age_seconds', oldest.get(source), { source }),
      );
  }
  return out;
}

async function webMetrics(now) {
  const data = await headAge(WEB_DATA_URL, 'marta_website_data_age_seconds', now);
  const site = await headAge(SITE_URL, 'marta_website_build_age_seconds', now);
  const out = [...data.points, ...site.points];

  let cache = null;
  try {
    cache = JSON.parse(Fs.readFileSync(SITE_VIEW_CACHE, 'utf8'));
  } catch (_e) {}
  if (data.modified != null && cache?.modified !== data.modified) {
    try {
      const res = await axios.get(WEB_DATA_URL, { timeout: 30_000 });
      // Ages are stored relative to the doc so cached replays stay correct.
      cache = { modified: data.modified, fetchedAt: now, points: siteViewPoints(res.data, now) };
      Fs.writeFileSync(SITE_VIEW_CACHE, JSON.stringify(cache));
    } catch (e) {
      console.warn(`export-metrics: site view fetch failed (${e.message})`);
    }
  }
  if (cache?.points) {
    const drift = (now - cache.fetchedAt) / 1000;
    for (const p of cache.points) {
      if (!p) continue;
      // Advance cached ages by the time since they were computed; counts as-is.
      const value = p.name.endsWith('_age_seconds') ? p.value + drift : p.value;
      out.push({ ...p, value });
    }
  }
  return out;
}

function pushConfig() {
  const url = process.env.GRAFANA_METRICS_URL;
  const user = process.env.GRAFANA_METRICS_USER;
  const tokenFile = process.env.GRAFANA_METRICS_TOKEN_FILE;
  if (!url || !user || !tokenFile) return null;
  return { url, user, token: Fs.readFileSync(tokenFile, 'utf8').trim() };
}

async function main() {
  const argv = require('minimist')(process.argv.slice(2));
  const dryRun = !!argv['dry-run'];
  const started = Date.now();
  const now = started;

  let routeIndex = null;
  try {
    routeIndex = loadRouteIdIndex();
  } catch (e) {
    console.warn(`export-metrics: no routes.txt (${e.message}); skipping route validity`);
  }

  const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
  let points;
  try {
    db.pragma(`busy_timeout = ${Number(process.env.SQLITE_BUSY_TIMEOUT_MS) || 30000}`);
    points = collectDbMetrics(db, { now, routeIndex });
  } finally {
    db.close();
  }
  points.push(
    ...jobMetrics(readJobStatuses()),
    ...jobIntervalMetrics(),
    ...fileAgeMetrics(now),
    ...archiveMetrics(now),
    ...hostMetrics(),
    ...(await webMetrics(now)),
  );
  points.push(point('marta_exporter_duration_seconds', (Date.now() - started) / 1000));

  const body = toLineProtocol(points, now);
  if (dryRun) {
    console.log(body);
    return;
  }
  const cfg = pushConfig();
  if (!cfg) {
    console.log('export-metrics: GRAFANA_METRICS_* not set, nothing pushed');
    return;
  }
  await axios.post(cfg.url, body, {
    auth: { username: cfg.user, password: cfg.token },
    headers: { 'Content-Type': 'text/plain' },
    timeout: HTTP_TIMEOUT_MS,
  });
  console.log(`export-metrics: pushed ${body.split('\n').length} series`);
}

module.exports = { readJobStatuses, siteViewPoints };

if (require.main === module) runBin(main);
