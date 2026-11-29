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
const { collectDbMetrics, jobMetrics, point, toLineProtocol } = require('../../src/marta/metrics');
const { loadRouteIdIndex } = require('../../src/marta/bus/routeIds');
const { runBin } = require('../../src/marta/shared/runBin');

const REPO = Path.join(__dirname, '..', '..');
const DB_PATH = process.env.MARTA_HISTORY_DB_PATH || Path.join(REPO, 'state', 'marta.sqlite');
const JOB_STATUS_DIR = Path.join(REPO, 'state', 'job-status');
const WEB_DATA_URL = 'https://data.atlantatransitalerts.app/alerts-recent.json';
const HTTP_TIMEOUT_MS = 10_000;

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

async function webDataMetrics(now) {
  try {
    const res = await axios.head(WEB_DATA_URL, { timeout: HTTP_TIMEOUT_MS });
    const modified = Date.parse(res.headers['last-modified']);
    return [point('marta_website_data_age_seconds', (now - modified) / 1000)];
  } catch (e) {
    console.warn(`export-metrics: website HEAD failed (${e.message})`);
    return [];
  }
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
  points.push(...jobMetrics(readJobStatuses()), ...hostMetrics(), ...(await webDataMetrics(now)));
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

module.exports = { readJobStatuses };

if (require.main === module) runBin(main);
