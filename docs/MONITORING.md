# Monitoring (Grafana Cloud)

`bin/marta/export-metrics.js` runs every minute from cron and pushes a small set
of health metrics to Grafana Cloud's hosted Prometheus. The "MARTA bots —
health" dashboard is built on them. The aim is to notice broken data within
minutes, not weeks: the 2026-11-03 bus route-id switch left every freshness
check green while thin-gaps and bus pulse silently stopped working for 26 days.

## How it works

- **Inputs:** `state/marta.sqlite` opened read-only (indexed `MAX`/`COUNT`
  queries over short windows), including two health tables written for this
  purpose: `post_attempts` (one row per Bluesky post attempt, from
  `sendPost` in `src/marta/shared/bluesky.js`) and `feed_fetches` (one row per
  upstream fetch, from `trackFetch` in `src/marta/observeUtil.js`), both on the
  7-day rolloff. Also the job-status files `bin/marta/cron-run.sh` writes to
  `state/job-status/`, each job's schedule from `cron/marta-crontab.txt`
  (`src/marta/cronSchedule.js`), the positions manifest, the mtimes of the
  files the nightly GTFS refresh writes, `/proc/meminfo` and `statfs`, and
  `HEAD`s of the site and of `alerts-recent.json`. `alerts-recent.json` itself is
  downloaded only when its `Last-Modified` changes; the derived site view is
  cached in `state/metrics-site-view.json` and re-sent each minute.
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
| `marta_feed_oldest_row_age_seconds` | `feed` | Age of the oldest stored row. Positions ≈ 14–15 days, trip status ≈ 7; growth means the rolloff stalled |
| `marta_feed_fetches_10m` | `feed`, `result` | Upstream fetches in 10 min, `ok` / `error` (`bus`, `bus-tripupdates`, `rail`, `streetcar`) |
| `marta_feed_last_ok_fetch_age_seconds` | `feed` | Seconds since a fetch last succeeded |
| `marta_bus_routes_seen_15m` | | Distinct bus routes in the last 15 min |
| `marta_vehicles_by_route` | `feed` (`bus`, `rail`), `route`, `name` | Vehicles per bus route / rail line in the newest poll (the streetcar is `rail` line `SC`, name `Streetcar`). Routes seen in the last hour but absent now report 0. `name` is the display label (`1 Joseph E. Lowery Blvd / 17th St`, `Red`) |
| `marta_bus_route_valid_ratio_15m` | | Share of those rows whose `route` is a public number in `routes.txt`. Should be 1 |
| `marta_detections_24h` | `kind`, `detector` | `meta_signals` rows per detector in 24h |
| `marta_disruption_events_24h` | `kind`, `source` | Posted silences (thin-gap / pulse) and their clears in 24h |
| `marta_official_alerts_new_24h` | | Official MARTA alerts first seen in 24h |
| `marta_official_alerts_last_seen_age_seconds` | | Seconds since any official alert was last seen by the alerts job |
| `marta_open_incidents` | `type` | Open incidents: `silence`, `roundup`, `gap`, `ghost`, `bunching`, `official-alert` (posted ones only) |
| `marta_open_incidents_by_age` | `type`, `age` | Open incidents per age bucket: `lt1h`, `1h-6h`, `6h-24h`, `1d-7d`, `gt7d` |
| `marta_open_incident_oldest_age_seconds` | `type` | Age of the oldest open incident of that type |
| `marta_resolved_incidents_24h` | `type` | Incidents resolved in the last 24h |
| `marta_resolved_incident_duration_seconds` | `type`, `stat` | How long those stayed open: `p50`, `p90`, `max` |
| `marta_official_alerts_open_not_in_feed` | | Official alerts still open but not seen in MARTA's feed for 10+ min: a missed clear. (Age alone isn't a signal for official alerts: detours run for months) |
| `marta_site_active_incidents_by_age` | `source`, `age` | Active incidents on the public site (`alerts-recent.json`) by `bot` / `marta` / `both` and age bucket: what visitors see |
| `marta_site_active_incident_oldest_age_seconds` | `source` | Oldest active incident on the site per source |
| `marta_accessibility_active_outages` | | Active elevator/escalator outages |
| `marta_accessibility_last_seen_age_seconds` | | Seconds since the accessibility job last saw an active outage (it refreshes every run) |
| `marta_posts_24h` | `account`, `result` | Bluesky post attempts in 24h, `ok` / `failed`. A rejected post doesn't change the job's exit code, so this is the only place it shows |
| `marta_posts_trimmed_24h` | `account` | Posts the last-resort trim cut to 300 graphemes (builders should normally fit on their own) |
| `marta_post_last_ok_age_seconds` | `account` | Seconds since that account last posted successfully |
| `marta_job_last_end_timestamp_seconds` | `job` | When the job last finished |
| `marta_job_last_exit_code` | `job` | Its exit code |
| `marta_job_last_duration_seconds` | `job` | How long it ran |
| `marta_job_last_success_timestamp_seconds` | `job` | When it last exited 0 |
| `marta_job_last_skip_timestamp_seconds` | `job` | When a tick was last skipped because the previous run still held the lock |
| `marta_job_expected_interval_seconds` | `job` | Longest gap between scheduled runs, from the crontab template. A job is overdue when time since its last run exceeds 3× this |
| `marta_file_age_seconds` | `file` | Age of what the nightly GTFS refresh writes: `gtfs-zip`, `schedule-index`, `schedule-db`. (Not `routes.txt`: unzip keeps MARTA's own timestamps) |
| `marta_positions_archive_lag_seconds` | | Time since the end of the newest Atlanta day committed to the positions archive. ~1 day normally |
| `marta_website_build_age_seconds` | | Age of the site's homepage (`Last-Modified`), i.e. the last GitHub Pages deploy |
| `marta_website_data_age_seconds` | | Age of the published `alerts-recent.json` |
| `marta_host_mem_available_ratio` | | `MemAvailable / MemTotal` (whole shared host) |
| `marta_host_disk_free_ratio` | | Free fraction of the repo's filesystem |
| `marta_db_size_bytes` | `file` | `marta.sqlite` and its WAL |
| `marta_exporter_duration_seconds` | | Exporter runtime (should stay well under a second or two) |

## Dashboard

The "MARTA bots — health" dashboard (and the CTA one) is generated by
`scripts/grafana/build-dashboard.py`, the source of truth for both: edit the
script, not the Grafana UI, since publishing overwrites the dashboard. The
script's header has the generate + publish commands (publishing needs a
Grafana service-account token with the Editor role). The CTA dashboard adds a
"CTA GTFS-realtime (cancellations)" row (`cta_rt: True` in `AGENCIES`): feed
age, agreement with Bus/Train Tracker, today's trip cancellations and the
share CTA reversed, ghost and service-cut panels, and record-only L on-time
performance; see cta-insights `docs/CTA_GTFS_RT.md`.

The per-mode "vehicles by line / route" dashboards (MARTA rail and buses;
CTA trains and buses; Metra) are generated the same way by
`scripts/grafana/build-mode-dashboards.py` (`marta|cta <out-dir>`), from
`*_vehicles_by_route`; the CTA train and bus dashboards also chart
`cta_cancellations_today` per line / route, and the train dashboard charts
on-time share and running delay per line. Every dashboard links to the others through its
"Dashboards" menu (dashboards tagged with the agency).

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
- feed fetch errors during service hours (MARTA's rail API returns 500 overnight
  when no trains run; that's expected)
- `marta_bus_route_valid_ratio_15m` < 0.95
- any open bot incident (gap, ghost, bunching, roundup, silence) older than 24h;
  normally they close within minutes to a few hours
- any official alert open but not in MARTA's feed
- any bot event active on the site for over 24h
- any failed Bluesky post
- a job's exit code ≠ 0, or no run in 3× its scheduled interval. (`observe-rail`
  exits 1 when a rail fetch fails, so it reads as failing overnight)
- GTFS refresh files older than 30h, archive lag over 2 days
- website data age > 30 min
- host memory available < 10%, disk free < 15%
