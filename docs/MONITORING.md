# Monitoring (Grafana Cloud)

`bin/marta/export-metrics.js` runs every minute from cron and pushes a small set
of health metrics to Grafana Cloud's hosted Prometheus. The "MARTA bots —
health" dashboard is built on them. The aim is to notice broken data within
minutes, not weeks: the 2026-11-03 bus route-id switch left every freshness
check green while thin-gaps and bus pulse silently stopped working for 26 days.

## How it works

- **Inputs:** `state/marta.sqlite` opened read-only (indexed `MAX`/`COUNT`
  queries over short windows), the job-status files `bin/marta/cron-run.sh`
  writes to `state/job-status/`, `/proc/meminfo` and `statfs` for the host, and
  a `HEAD` of the website's `alerts-recent.json` for its `Last-Modified`.
- **Output:** Influx line protocol POSTed to
  `<prometheus-host>/api/v1/push/influx/write`, which Grafana Cloud stores as
  Prometheus series. A point `m,tag=v value=1` becomes `m{tag="v"} 1` (plus a
  `__proxy_source__="influx"` label). No agent, no extra dependency.
- **Config:** `GRAFANA_METRICS_URL`, `GRAFANA_METRICS_USER` (Prometheus
  instance id) and `GRAFANA_METRICS_TOKEN_FILE` (a chmod-600 file holding a
  Cloud access-policy token scoped to `metrics:write` only) in the server's
  `.env`. Unset → the job logs and exits without pushing.
- `npm run marta:export-metrics:dry` prints the payload instead of pushing.

Logic lives in `src/marta/metrics.js` (pure, tested in `test/marta/metrics.test.js`).

## Metrics

| Metric | Labels | Meaning |
|---|---|---|
| `marta_feed_last_observation_age_seconds` | `feed` | Seconds since the newest stored row (bus, rail, streetcar) |
| `marta_feed_vehicles_last_poll` | `feed` | Rows in the newest poll |
| `marta_feed_polls_10m` | `feed` | Distinct polls in the last 10 min (bus ≈ 20, rail ≈ 60) |
| `marta_bus_routes_seen_15m` | | Distinct bus routes in the last 15 min |
| `marta_bus_route_valid_ratio_15m` | | Share of those rows whose `route` is a public number in `routes.txt`. Should be 1 |
| `marta_detections_24h` | `kind`, `detector` | `meta_signals` rows per detector in 24h |
| `marta_disruption_events_24h` | `kind`, `source` | Posted silences (thin-gap / pulse) and their clears in 24h |
| `marta_official_alerts_new_24h` | | Official MARTA alerts first seen in 24h |
| `marta_official_alerts_last_seen_age_seconds` | | Seconds since any official alert was last seen by the alerts job |
| `marta_open_incidents` | `type` | Open `silence`, `roundup`, `official-alert` incidents |
| `marta_open_incident_oldest_age_seconds` | `type` | Age of the oldest open silence / roundup (official alerts excluded: long detours are normal) |
| `marta_job_last_end_timestamp_seconds` | `job` | When the job last finished |
| `marta_job_last_exit_code` | `job` | Its exit code |
| `marta_job_last_duration_seconds` | `job` | How long it ran |
| `marta_job_last_success_timestamp_seconds` | `job` | When it last exited 0 |
| `marta_job_last_skip_timestamp_seconds` | `job` | When a tick was last skipped because the previous run still held the lock |
| `marta_website_data_age_seconds` | | Age of the published `alerts-recent.json` |
| `marta_host_mem_available_ratio` | | `MemAvailable / MemTotal` (whole shared host) |
| `marta_host_disk_free_ratio` | | Free fraction of the repo's filesystem |
| `marta_db_size_bytes` | `file` | `marta.sqlite` and its WAL |
| `marta_exporter_duration_seconds` | | Exporter runtime (should stay well under a second or two) |

## Job status files

`bin/marta/cron-run.sh` writes, per job name, atomically (temp file + rename):

- `state/job-status/<job>.last`: `"<start> <end> <exit>"` in epoch seconds for the latest finished run
- `state/job-status/<job>.ok`: end time of the latest successful run
- `state/job-status/<job>.skip`: time of the latest skipped tick

Writes are best-effort and never change the job's exit code.

## What "wrong" looks like

Suggested thresholds for the dashboard (and for alert rules, when notifications
are added):

- bus/rail feed age > 5 min during service hours
- `marta_bus_route_valid_ratio_15m` < 0.95
- open silence older than 24h
- a job's exit code ≠ 0, or no success in 3× its cron interval
- website data age > 30 min
- host memory available < 10%, disk free < 15%
