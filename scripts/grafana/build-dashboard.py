"""Generate a "<agency> bots — health" Grafana dashboard (v1 schema).

Both atlanta-transit-insights and chicago-transit-insights (cta-insights) push
the same health-metric schema, under different prefixes (marta_, cta_);
AGENCIES holds the per-agency differences. This is the source of truth for both
dashboards: edit here, not in the Grafana UI (a publish overwrites UI edits).

    python3 scripts/grafana/build-dashboard.py marta /tmp/marta.json
    python3 scripts/grafana/build-dashboard.py cta /tmp/cta.json

Publish with an Editor service-account token (see docs/MONITORING.md):

    curl -X POST -H "Authorization: Bearer $(cat ~/.config/grafana-mcp/token)" \
      -H "Content-Type: application/json" --data-binary @/tmp/marta.json \
      https://<stack>.grafana.net/api/dashboards/db
"""
import json
import sys

AGENCIES = {
    "marta": {
        "prefix": "marta", "uid": "marta-health", "folder": "marta-bots",
        "title": "MARTA bots \u2014 health", "tz": "America/New_York",
        "repo": "atlanta-transit-insights", "exporter": "bin/marta/export-metrics.js",
        "site": "atlantatransitalerts.app",
        "feeds": [("bus", "Bus"), ("rail", "Rail")],
        "bot_types": "silence|roundup|gap|ghost|bunching",
        "route_valid": True, "bus_quota": False,
        "official": "marta",
        "cta_rt": False,
        "gtfs_desc": "Age of the oldest file the nightly 03:30 GTFS refresh writes (zip, schedule index, schedule DB). Over 30h = the refresh is failing and schedules are drifting.",
        "rail_note": "observe-rail exits 1 when a rail fetch fails, so expect it overnight.",
        "fetch_note": "MARTA's rail API returns HTTP 500 from about 1:45 to 4:15 AM, when no trains run; that's expected.",
        "vehicles_note": "bus is MARTA's VehiclePositions feed. bus-tripupdates is its separate TripUpdates feed (delays and cancellations, polled every 5 min): it counts trips with an update, not vehicles.",
    },
    "cta": {
        "prefix": "cta", "uid": "cta-health", "folder": "cta-bots",
        "title": "CTA bots \u2014 health", "tz": "America/Chicago",
        "repo": "cta-insights", "exporter": "bin/export-metrics.js",
        "site": "chicagotransitalerts.app",
        "feeds": [("bus", "Bus"), ("train", "Train"), ("metra", "Metra")],
        "bot_types": "silence|roundup",
        "route_valid": False, "bus_quota": True,
        "official": "official",
        "cta_rt": True,
        "gtfs_desc": "Age of data/gtfs/index.json and schedule.sqlite, rewritten nightly at 03:15 by fetch-gtfs. The index throws at 7 days, taking schedule-based detection down.",
        "rail_note": "",
        "fetch_note": "Metra's API fails about 15% of attempts (HTTP 500s and timeouts), but retries recover most of them: Polls stored shows what was lost.",
        "vehicles_note": "A train poll is a snapshot of more than one line: the video and speedmap jobs also store single-line polls, which aren't counted. cta-rt-bus / cta-rt-train are CTA's GTFS-realtime vehicle feed (cancellations only; Bus/Train Tracker stay the position source).",
    },
}
A = AGENCIES[sys.argv[1]]
P = A["prefix"]

DS = {"type": "prometheus", "uid": "grafanacloud-prom"}
BOT_TYPES = f'type=~"{A["bot_types"]}"'
panels = []
_id = [0]
y = [0]


def nid():
    _id[0] += 1
    return _id[0]


def row(title):
    panels.append({"type": "row", "title": title, "id": nid(), "collapsed": False,
                   "gridPos": {"x": 0, "y": y[0], "w": 24, "h": 1}, "panels": []})
    y[0] += 1


def steps(*pairs):
    return {"mode": "absolute", "steps": [{"color": c, "value": v} for c, v in pairs]}


def stat(x, title, expr, unit, th, desc, decimals=0, extra=None):
    d = {"unit": unit, "decimals": decimals, "color": {"mode": "thresholds"}, "thresholds": th}
    if extra:
        d.update(extra)
    panels.append({
        "type": "stat", "id": nid(), "title": title, "description": desc,
        "gridPos": {"x": x, "y": y[0], "w": 3, "h": 4}, "datasource": DS,
        "targets": [{"refId": "A", "expr": expr, "instant": True}],
        "fieldConfig": {"defaults": d, "overrides": []},
        "options": {"colorMode": "background", "graphMode": "none", "textMode": "value",
                    "reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False}},
    })


def ts(x, w, h, title, targets, unit="none", desc=None, stack=False, bars=False,
       threshold=None, legend="list", minv=0, maxv=None):
    custom = {}
    if stack:
        custom["stacking"] = {"mode": "normal", "group": "A"}
    if bars:
        custom.update({"drawStyle": "bars", "fillOpacity": 80, "lineWidth": 1})
    defaults = {"unit": unit, "custom": custom}
    if minv is not None:
        defaults["min"] = minv
    if maxv is not None:
        defaults["max"] = maxv
    if threshold:
        custom["thresholdsStyle"] = {"mode": "line"}
        defaults["thresholds"] = threshold
    p = {
        "type": "timeseries", "id": nid(), "title": title,
        "gridPos": {"x": x, "y": y[0], "w": w, "h": h}, "datasource": DS,
        "targets": [{"refId": chr(65 + i), "expr": e, "legendFormat": l}
                    for i, (e, l) in enumerate(targets)],
        "fieldConfig": {"defaults": defaults, "overrides": []},
        "options": {"legend": {"displayMode": legend, "placement": "right" if legend == "table" else "bottom",
                               **({"calcs": ["lastNotNull"]} if legend == "table" else {})},
                    "tooltip": {"mode": "multi", "sort": "desc"}},
    }
    if desc:
        p["description"] = desc
    panels.append(p)


DAY = 86400


def M(name):
    return f"{P}_{name}"


def tile_row(tiles):
    """Lay out up to 8 stat tiles across one 24-wide row."""
    for i, t in enumerate(tiles):
        stat(i * 3, *t)
    y[0] += 4


# --- Status ---------------------------------------------------------------
row("Status now")
feed_tiles = [
    (f"{label} feed age", f'max({M("feed_last_observation_age_seconds")}{{feed="{feed}"}})', "s",
     steps(("green", None), ("orange", 120), ("red", 300)),
     f"Seconds since the newest stored {label.lower()} position. Expect gaps overnight when service stops.")
    for feed, label in A["feeds"]
]
if A["route_valid"]:
    feed_tiles.append(
        ("Bus route IDs valid", f'min({M("bus_route_valid_ratio_15m")})', "percentunit",
         steps(("red", None), ("orange", 0.95), ("green", 0.99)),
         "Share of bus rows in the last 15 min whose route is a real public route number. Dropped to 0% on 2026-11-03.",
         0, {"min": 0, "max": 1}))
tile_row([
    ("Exporter heartbeat",
     f'(time() - max(timestamp({M("exporter_duration_seconds")}))) or vector(999999)', "s",
     steps(("green", None), ("red", 180)),
     "Seconds since the exporter last pushed. Red = the metrics pipeline itself is down, so every other panel is stale."),
    *feed_tiles,
    ("Oldest open bot incident",
     f'max({M("open_incident_oldest_age_seconds")}{{{BOT_TYPES}}}) or vector(0)', "s",
     steps(("green", None), ("orange", 6 * 3600), ("red", DAY)),
     "Oldest open bot incident. These normally close within minutes to a few hours; over 24h means stuck (MARTA's 2026-11-03 thin-gaps reached 26 days)."),
    ("Alerts gone from feed", f'sum({M("official_alerts_open_not_in_feed")}) or vector(0)', "none",
     steps(("green", None), ("red", 1)),
     "Official alerts still open here but not in the agency feed for 10+ minutes: their clear never happened. (Long-open alerts are normal; this is the stuck signal.)"),
    ("Bot events on site > 24h",
     f'sum({M("site_active_incidents_by_age")}{{source="bot",age=~"1d-7d|gt7d"}}) or vector(0)', "none",
     steps(("green", None), ("red", 1)),
     f"Bot-only events {A['site']} shows as active for over a day."),
    ("Website data age", f'max({M("website_data_age_seconds")})', "s",
     steps(("green", None), ("orange", 1200), ("red", 1800)),
     "Age of the published alerts-recent.json. Re-pushed every ~15 min and after posts."),
])
row2 = [
    ("Failed posts (24h)", f'sum({M("posts_24h")}{{result="failed"}}) or vector(0)', "none",
     steps(("green", None), ("red", 1)),
     "Bluesky posts rejected or errored in 24h, all accounts. A failed post leaves the job's exit code at 0, so this is the only place it shows."),
    ("Feed fetch errors (10m)", f'sum({M("feed_fetches_10m")}{{result="error"}}) or vector(0)', "none",
     steps(("green", None), ("orange", 1), ("red", 10)),
     f"Upstream HTTP attempts that errored in the last 10 min, all feeds, counting each retry. {A['fetch_note']}"),
]
if A["bus_quota"]:
    row2.append(
        ("Bus Tracker calls (24h)",
         f'sum({M("feed_fetches_24h")}{{feed=~"bus:.*"}}) or vector(0)', "none",
         steps(("green", None), ("orange", 80000), ("red", 95000)),
         "Bus Tracker requests this repo made in the trailing 24h (every attempt, retries included). The key's limit is 100k/day; other apps sharing the key aren't counted."))
row2 += [
    ("Jobs failing", f'count(max by (job) ({M("job_last_exit_code")}) != 0) or vector(0)', "none",
     steps(("green", None), ("red", 1)),
     ("Cron jobs whose latest run exited non-zero. " + A["rail_note"]).strip()),
    ("Jobs overdue",
     f'count((time() - max by (job) ({M("job_last_end_timestamp_seconds")})) > 3 * max by (job) ({M("job_expected_interval_seconds")})) or vector(0)',
     "none", steps(("green", None), ("red", 1)),
     "Jobs that haven't finished a run in 3x their scheduled interval (from the crontab). Catches jobs that stopped running entirely."),
    ("Jobs skipped (15m)",
     f'count(time() - max by (job) ({M("job_last_skip_timestamp_seconds")}) < 900) or vector(0)', "none",
     steps(("green", None), ("orange", 1), ("red", 3)),
     "Jobs that skipped a tick in 15 min because the previous run still held the lock: stuck or slow."),
    ("GTFS refresh age", f'max({M("file_age_seconds")})', "s",
     steps(("green", None), ("orange", 26 * 3600), ("red", 30 * 3600)), A["gtfs_desc"]),
    ("Archive lag", f'max({M("positions_archive_lag_seconds")})', "s",
     steps(("green", None), ("orange", 30 * 3600), ("red", 2 * DAY)),
     "Time since the end of the newest day committed to the positions archive. Normally under ~28h (exports nightly). If it grows, retention stops and the DB grows."),
]
if len(row2) < 8:
    row2.append(
        ("Memory available", f'min({M("host_mem_available_ratio")})', "percentunit",
         steps(("red", None), ("orange", 0.1), ("green", 0.2)),
         "MemAvailable / MemTotal on the shared server. The 2026-11-05 outage was the host running out of memory.",
         0, {"min": 0, "max": 1}))
tile_row(row2)

# --- Incident lifecycles --------------------------------------------------
row("Incident lifecycles")
ts(0, 8, 8, "Open bot incidents by age",
   [(f'sum by (age) ({M("open_incidents_by_age")}{{{BOT_TYPES}}})', "{{age}}")],
   stack=True, bars=True,
   desc="All open bot incidents, stacked by age. Anything in 1d-7d or gt7d is almost certainly stuck.")
ts(8, 8, 8, "Oldest open incident by type",
   [(f'max by (type) ({M("open_incident_oldest_age_seconds")}{{{BOT_TYPES}}})', "{{type}}")],
   unit="s", threshold=steps(("green", None), ("red", DAY)))
ts(16, 8, 8, "How long resolved incidents stayed open (24h)",
   [(f'max by (type) ({M("resolved_incident_duration_seconds")}{{stat="p90",{BOT_TYPES}}})', "{{type}} p90"),
    (f'max by (type) ({M("resolved_incident_duration_seconds")}{{stat="max",{BOT_TYPES}}})', "{{type}} max")],
   unit="s", legend="table",
   desc="p90 and max time-to-resolve for incidents closed in the trailing 24h. A sudden jump (or a drop to ~0) means clears are misbehaving.")
y[0] += 8
ts(0, 8, 8, "Website: active bot events by age",
   [(f'sum by (age) ({M("site_active_incidents_by_age")}{{source="bot"}})', "bot {{age}}"),
    (f'sum by (age) ({M("site_active_incidents_by_age")}{{source="both"}})', "bot+official {{age}}")],
   stack=True, bars=True,
   desc=f"What visitors see on {A['site']} (from alerts-recent.json). Official-only events are in the next panel.")
ts(8, 8, 8, "Official alerts open, by age",
   [(f'sum by (age) ({M("open_incidents_by_age")}{{type="official-alert"}})', "{{age}}"),
    (f'sum({M("official_alerts_open_not_in_feed")})', "gone from feed")],
   desc="Long-open alerts are normal (reroutes and detours run for months). 'gone from feed' should always be 0.")
ts(16, 8, 8, "Resolved in 24h, by type",
   [(f'max by (type) ({M("resolved_incidents_24h")})', "{{type}}")],
   desc="How many incidents of each type closed in the trailing 24h.")
y[0] += 8

# --- Feeds ----------------------------------------------------------------
row("Feeds")
ts(0, 8, 8, "Feed age", [(f'max by (feed) ({M("feed_last_observation_age_seconds")})', "{{feed}}")],
   unit="s", threshold=steps(("green", None), ("red", 300)))
ts(8, 8, 8, "Fetch errors (10 min)",
   [(f'max by (feed) ({M("feed_fetches_10m")}{{result="error"}})', "{{feed}}")],
   desc="Upstream fetch attempts that failed, per feed, counting each retry. An erroring feed and an empty one look identical in feed age; this tells them apart.")
ts(16, 8, 8, "Vehicles in latest poll", [(f'max by (feed) ({M("feed_vehicles_last_poll")})', "{{feed}}")],
   desc=A["vehicles_note"])
y[0] += 8
ts(0, 8, 7, "Polls stored (10 min)", [(f'max by (feed) ({M("feed_polls_10m")})', "{{feed}}")],
   desc="Expect ~20 for the 30s observers (MARTA rail/streetcar ~60, trip updates ~2).")
if A["route_valid"]:
    ts(8, 8, 7, "Bus route IDs valid", [(f'min({M("bus_route_valid_ratio_15m")})', "valid")],
       unit="percentunit", maxv=1, threshold=steps(("red", None), ("green", 0.95)))
    ts(16, 8, 7, "Bus routes seen (15 min)", [(f'max({M("bus_routes_seen_15m")})', "routes")])
else:
    ts(8, 8, 7, "Routes seen (15 min)", [(f'max by (feed) ({M("routes_seen_15m")})', "{{feed}}")],
       desc="Distinct routes / lines with a vehicle in 15 min. A sudden drop is a partial feed outage.")
    ts(16, 8, 7, "Bus Tracker calls (rolling 24h)",
       [(f'max by (feed) ({M("feed_fetches_24h")}{{feed=~"bus:.*"}})', "{{feed}}"),
        (f'sum({M("feed_fetches_24h")}{{feed=~"bus:.*"}})', "total")],
       threshold=steps(("green", None), ("red", 100000)),
       desc="Per endpoint and total, against the 100k/day key limit.")
y[0] += 7

# --- CTA GTFS-realtime: cancellations and agreement with the Trackers -------
if A["cta_rt"]:
    row("CTA GTFS-realtime (cancellations)")
    tile_row([
        ("GTFS-rt feed age", f'max({M("feed_last_observation_age_seconds")}{{feed="cta-rt"}})', "s",
         steps(("green", None), ("orange", 120), ("red", 300)),
         "Seconds since observe-cta-rt last stored a poll of CTA's GTFS-realtime feeds (every 30s)."),
        ("Bus match vs Tracker", f'min({M("rt_tracker_match_ratio")}{{feed="bus",of="tracker"}})', "percentunit",
         steps(("red", None), ("orange", 0.9), ("green", 0.95)),
         "Share of buses in the newest Bus Tracker poll that the GTFS-rt vehicle feed also reports. Same source system, so this should sit near 100%.",
         0, {"min": 0, "max": 1}),
        ("Train match vs Tracker", f'min({M("rt_tracker_match_ratio")}{{feed="train",of="tracker"}})', "percentunit",
         steps(("red", None), ("orange", 0.9), ("green", 0.95)),
         "Share of trains in the newest Train Tracker poll the GTFS-rt feed also reports. It omits trains without a fresh fix and briefly drops a few, so ~95% is normal.",
         0, {"min": 0, "max": 1}),
        ("Train trips cancelled today", f'max({M("cancellations_today_total")}{{kind="train"}}) or vector(0)', "none",
         steps(("blue", None)),
         "Confirmed (seen in 2+ polls, not revoked) train trips CTA flagged CANCELED for today's service day (resets at 3 AM). Train Tracker has no cancellations; this is new data."),
        ("Bus trips cancelled today", f'max({M("cancellations_today_total")}{{kind="bus"}}) or vector(0)', "none",
         steps(("blue", None)),
         "Confirmed bus trips CTA flagged CANCELED for today's service day."),
        ("Cancelled trips due now", f'sum({M("cancellations_active_now")}) or vector(0)', "none",
         steps(("blue", None)),
         "Confirmed cancelled trips (bus + train) whose scheduled window covers now: service missing from the street right now."),
        ("Reversed share (today)",
         f'(sum({M("cancellations_revoked_today")}) + sum({M("cancellations_withdrawn_today")})) / clamp_min(sum({M("cancellations_today_total")}) + sum({M("cancellations_revoked_today")}), 1)',
         "percentunit",
         steps(("green", None), ("orange", 0.15), ("red", 0.25)),
         "Share of today's cancellations (bus + train) CTA reversed: later seen running (revoked) or dropped from the feed before their start (withdrawn). "
         "~5-15% is normal: Dec 7-13, the train was on the line at the revoke in 70% of revokes, i.e. CTA reinstated the trip; stats already exclude them. "
         "Above 25% the flag is getting unreliable (service-cut posts would overstate).",
         0, {"min": 0, "max": 1}),
        ("Train lead time (p50)", f'max({M("cancellation_lead_minutes")}{{kind="train",stat="p50"}})', "m",
         steps(("blue", None)),
         "Median minutes between CTA first flagging a train trip cancelled and its scheduled start, today. Positive = announced ahead; the basis for service-cut heads-ups."),
    ])
    ts(0, 8, 8, "Match vs Tracker",
       [(f'max by (feed, of) ({M("rt_tracker_match_ratio")})', "{{feed}} (of {{of}})")],
       unit="percentunit", maxv=1, minv=None, threshold=steps(("red", None), ("green", 0.95)),
       desc="'of tracker' = share of Tracker vehicles the GTFS-rt feed also reports; 'of rt' = the reverse (the feed keeps buses ~1-2 min longer as they leave service).")
    ts(8, 8, 8, "Cancelled trips today",
       [(f'max by (kind) ({M("cancellations_today_total")})', "{{kind}} confirmed"),
        (f'max by (kind) ({M("cancellations_revoked_today")})', "{{kind}} revoked"),
        (f'max by (kind) ({M("cancellations_withdrawn_today")})', "{{kind}} withdrawn")],
       legend="table",
       desc="Cumulative for the service day; drops to 0 at the 3 AM rollover.")
    ts(16, 8, 8, "Cancelled trips due now, and churn",
       [(f'max by (kind) ({M("cancellations_active_now")})', "{{kind}} due now"),
        (f'max by (kind) ({M("cancellations_churn_10m")})', "{{kind}} churn (10 min)")],
       desc="Churn = max minus min cancelled count across polls in 10 min. Big swings mean the flag flaps and needs more than 2 sightings to confirm.")
    y[0] += 8
    ts(0, 8, 8, "Train cancellations today by line",
       [(f'max by (name) ({M("cancellations_today")}{{kind="train"}})', "{{name}}")], legend="table")
    ts(8, 8, 8, "Top bus routes by cancellations today",
       [(f'topk(10, max by (name) ({M("cancellations_today")}{{kind="bus"}}))', "{{name}}")], legend="table")
    ts(16, 8, 8, "Cancellation lead time",
       [(f'max by (kind, stat) ({M("cancellation_lead_minutes")})', "{{kind}} {{stat}}")],
       unit="m", minv=None, legend="table",
       desc="Scheduled start minus first seen, p50 / p90, today. Negative = flagged after the trip was due.")
    y[0] += 8
    ts(0, 12, 8, "Ghost posts vs CTA cancellations (rolling 24h)",
       [(f'max by (kind) ({M("ghost_fired_with_cancellations_24h")})', "{{kind}} ghosts CTA cancelled trips in"),
        (f'max by (kind) ({M("ghost_fired_unannounced_24h")})', "{{kind}} ghosts with no CTA cancellations"),
        (f'max by (kind) ({M("ghost_cancellation_backed_drops_24h")})', "{{kind}} dropped ghosts backed by cancellations")],
       legend="table",
       desc="Hourly ghost checks joined to CTA-confirmed cancellations for the same route/direction/hour. 'Dropped ... backed by cancellations' = checks the number-missing or steadiness gate dropped while cancellations covered >= 1.5 vehicles. Since 2026-12-13 those with >= 2 missing fire anyway (cancellation-backed override), so what's left here is < 2 missing.")
    ts(12, 12, 8, "Ghost checks by outcome (rolling 24h)",
       [(f'max by (kind, outcome) ({M("ghost_evaluations_24h")})', "{{kind}} {{outcome}}")],
       legend="table",
       desc="Every ghost check the hourly bus/train detectors made: fired, shadow (bus routes outside the posting list), or the gate that dropped it.")
    y[0] += 8
    ts(0, 12, 7, "Service cuts open",
       [(f'max by (kind) ({M("service_cuts_open")})', "{{kind}} open")],
       desc="Lines/directions where CTA has cancelled >= 3 and >= 30% of the next hour's departures (bin/train/pulse.js), recorded. One post per episode to @ctaalertinsights once it reaches >= 4 and >= 40% (since 2026-12-13).")
    ts(12, 12, 7, "Service cuts by line (rolling 24h)",
       [(f'max by (name) ({M("service_cuts_opened_24h")})', "{{name}} opened"),
        (f'max by (name) ({M("service_cuts_posted_24h")})', "{{name}} posted")],
       legend="table",
       desc="Episodes opened per line in the trailing 24h, and how many posted (>= 4 and >= 40%).")
    y[0] += 7
    ts(0, 8, 8, "L on-time share today (record-only)",
       [(f'max by (name) ({M("train_on_time_share_today")})', "{{name}}")],
       unit="percentunit", maxv=1, legend="table",
       desc="Share of today's finished train trips that reached their last stop between 1 min early and 5 min late, per CTA's trip-update forecast with <= 3 stops to go (src/shared/trainDelays.js). "
            "CTA runs the L by headway and sometimes re-tags trains to other trips, so read it as a trend, not a precise figure.")
    ts(8, 8, 8, "L running trains: median delay",
       [(f'max by (name) ({M("train_delay_running_median_minutes")})', "{{name}}")],
       unit="m", minv=None, legend="table",
       desc="Median minutes late (+) / early (-) of trains running now, predicted arrival at their next stop minus that stop's schedule. Trains reading > 10 min early are dropped as wrong trip tags.")
    ts(16, 8, 8, "L trips tracked today",
       [(f'max by (name) ({M("train_trips_finished_today")})', "{{name}} finished"),
        (f'sum({M("train_delay_running")})', "running now (all lines)")],
       legend="table",
       desc="Finished = trips with a last-stop forecast taken within 3 stops of the end; the on-time share's denominator.")
    y[0] += 8

# --- Posting & detectors -----------------------------------------------------
row("Posting and detectors")
ts(0, 8, 8, "Bluesky posts (24h)",
   [(f'max by (account) ({M("posts_24h")}{{result="ok"}})', "{{account}} ok"),
    (f'max by (account) ({M("posts_24h")}{{result="failed"}})', "{{account}} failed"),
    (f'max by (account) ({M("posts_trimmed_24h")})', "{{account}} trimmed")],
   legend="table", desc="Per account. 'trimmed' = the last-resort cut to 300 graphemes fired (builders should normally fit on their own).")
ts(8, 8, 8, "Since last successful post",
   [(f'max by (account) ({M("post_last_ok_age_seconds")})', "{{account}}")], unit="s",
   desc="A quiet day looks like this too, but a broken login or rate limit makes it climb on every account at once.")
ts(16, 8, 8, "Detections per detector (rolling 24h)",
   [(f'max by (kind, detector) ({M("detections_24h")})', "{{kind}} {{detector}}")], legend="table",
   desc="meta_signals rows in the trailing 24h. A normally busy detector flat at zero for a day is suspicious.")
y[0] += 8
ts(0, 12, 7, "Disruption events (rolling 24h)",
   [(f'max by (kind, source) ({M("disruption_events_24h")})', "{{kind}} {{source}}")])
ts(12, 12, 7, "Official alerts and accessibility",
   [(f'sum({M("official_alerts_new_24h")})', "alerts new in 24h"),
    (f'max({M("accessibility_active_outages")})', "accessibility outages active")])
y[0] += 7

# --- Jobs -------------------------------------------------------------------
row("Jobs")
J = lambda n: M(n)
panels.append({
    "type": "table", "id": nid(), "title": "Cron jobs",
    "description": "From state/job-status/ (written by cron-run.sh) and the crontab template. 'x interval' = time since last run / scheduled interval; 3+ is overdue. Daily jobs appear after their first run under the status-writing wrapper.",
    "gridPos": {"x": 0, "y": y[0], "w": 24, "h": 14}, "datasource": DS,
    "targets": [
        {"refId": "A", "expr": f"time() - max by (job) ({J('job_last_end_timestamp_seconds')})", "instant": True, "format": "table"},
        {"refId": "B", "expr": f"max by (job) ({J('job_expected_interval_seconds')})", "instant": True, "format": "table"},
        {"refId": "C", "expr": f"(time() - max by (job) ({J('job_last_end_timestamp_seconds')})) / max by (job) ({J('job_expected_interval_seconds')})", "instant": True, "format": "table"},
        {"refId": "D", "expr": f"time() - max by (job) ({J('job_last_success_timestamp_seconds')})", "instant": True, "format": "table"},
        {"refId": "E", "expr": f"max by (job) ({J('job_last_exit_code')})", "instant": True, "format": "table"},
        {"refId": "F", "expr": f"max by (job) ({J('job_last_duration_seconds')})", "instant": True, "format": "table"},
        {"refId": "G", "expr": f"time() - max by (job) ({J('job_last_skip_timestamp_seconds')})", "instant": True, "format": "table"},
    ],
    "transformations": [
        {"id": "merge", "options": {}},
        {"id": "organize", "options": {
            "excludeByName": {"Time": True},
            "indexByName": {"job": 0, "Value #A": 1, "Value #B": 2, "Value #C": 3, "Value #D": 4, "Value #E": 5, "Value #F": 6, "Value #G": 7},
            "renameByName": {"job": "Job", "Value #A": "Since last run", "Value #B": "Scheduled every",
                             "Value #C": "x interval", "Value #D": "Since last success", "Value #E": "Last exit code",
                             "Value #F": "Last duration", "Value #G": "Since last skip"}}},
        {"id": "sortBy", "options": {"sort": [{"field": "x interval", "desc": True}]}},
    ],
    "fieldConfig": {"defaults": {"unit": "s", "decimals": 0, "custom": {"align": "auto"}}, "overrides": [
        {"matcher": {"id": "byName", "options": "Job"}, "properties": [{"id": "unit", "value": "string"}]},
        {"matcher": {"id": "byName", "options": "x interval"}, "properties": [
            {"id": "unit", "value": "none"}, {"id": "decimals", "value": 1},
            {"id": "custom.cellOptions", "value": {"type": "color-background"}},
            {"id": "thresholds", "value": steps(("green", None), ("orange", 2), ("red", 3))}]},
        {"matcher": {"id": "byName", "options": "Last exit code"}, "properties": [
            {"id": "unit", "value": "none"},
            {"id": "custom.cellOptions", "value": {"type": "color-background"}},
            {"id": "thresholds", "value": steps(("green", None), ("red", 1))}]},
        {"matcher": {"id": "byName", "options": "Since last skip"}, "properties": [
            {"id": "custom.cellOptions", "value": {"type": "color-text"}},
            {"id": "thresholds", "value": steps(("orange", None), ("text", 3600))}]},
    ]},
    "options": {"showHeader": True, "cellHeight": "sm"},
})
y[0] += 14

# --- Data freshness & host --------------------------------------------------
row("Data freshness and host")
ts(0, 8, 7, "Pipeline file and data ages",
   [(f'max by (file) ({M("file_age_seconds")})', "{{file}}"),
    (f'max({M("positions_archive_lag_seconds")})', "positions archive lag"),
    (f'max({M("website_build_age_seconds")})', "site build"),
    (f'max({M("website_data_age_seconds")})', "site data"),
    (f'max({M("accessibility_last_seen_age_seconds")})', "accessibility")],
   unit="s", legend="table")
ts(8, 8, 7, "Oldest stored row (retention)",
   [(f'max by (feed) ({M("feed_oldest_row_age_seconds")})', "{{feed}}")], unit="s",
   desc="Positions should stay ~14-15 days, trip status / trip updates ~7. Growth means the rolloff or archive export stalled.")
ts(16, 8, 7, "Memory and disk available (shared server)",
   [(f'max({M("host_mem_available_ratio")})', "memory available"), (f'max({M("host_disk_free_ratio")})', "disk free")],
   unit="percentunit", maxv=1, threshold=steps(("red", None), ("green", 0.1)))
y[0] += 7
ts(0, 12, 6, "Database size", [(f'max by (file) ({M("db_size_bytes")})', "{{file}}")], unit="bytes")
ts(12, 12, 6, "Exporter runtime", [(f'max({M("exporter_duration_seconds")})', "seconds")], unit="s")

dashboard = {
    "uid": A["uid"], "title": A["title"], "tags": [P, "health"],
    # Menu of every dashboard tagged with the agency (the per-mode vehicle
    # dashboards from build-mode-dashboards.py).
    "links": [{"type": "dashboards", "tags": [P], "asDropdown": True, "title": "Dashboards",
               "includeVars": False, "keepTime": True}],
    "timezone": A["tz"], "refresh": "1m", "time": {"from": "now-24h", "to": "now"},
    "schemaVersion": 39, "editable": True,
    "description": f"Health of the {A['repo']} bots. Metrics pushed every minute by {A['exporter']}; see docs/MONITORING.md. Generated by build_dashboard.py; edit there, not in the UI.",
    "panels": panels,
}
json.dump({"dashboard": dashboard, "folderUid": A["folder"], "overwrite": True,
           "message": f"Generated {P} health dashboard"},
          open(sys.argv[2], "w"), indent=1)
print(f"{len(panels)} panels")
