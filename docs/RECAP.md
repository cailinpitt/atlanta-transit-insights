# Weekly/monthly recaps

A port of the CTA recap threads. Each mode posts one thread a week (Sundays) and
one a month (on the 1st, covering the prior calendar month, Eastern time). The
first post is a summary of the window; the replies carry the detail.

| | Bus (`@martabusinsights`) | Rail (`@martatraininsights`) |
|---|---|---|
| Root | Scorecard: bunches, headway gaps, % of trips cancelled, each vs the prior window; the 8 routes with the most bunches + gaps | Scorecard: bunches, headway gaps, stoppages, each vs the prior window; every line |
| Reply 1 | Where buses bunched (map: every bunch at its stop, the most-bunched routes drawn and ranked) | Headway gaps by line (bar chart) |
| Reply 2 | Headway gaps by route (bar chart, top 10) | Longest stoppages (text) |
| Reply 3 | Trips MARTA cancelled (text, highest rates by route) | — |

Code: `src/marta/recapThread.js` (thread order), `src/marta/recap.js` (windows,
loaders, post text), `src/marta/map/{recapScorecard,recapBunching,gapChart}.js`,
`bin/marta/{bus,rail}/recap.js`. Cron: `bus-recap`/`rail-recap` (weekly) and
`bus-recap-month`/`rail-recap-month` in `cron/marta-crontab.txt`.

## What's counted

- **Bunches / gaps** — `bunching_events` / `gap_events`, `posted = 1` only, so
  cooldown-suppressed repeats don't inflate chronically bad routes. Bus
  bunching points resolve `near_stop` to a `stops.txt` stop (the same-named stop
  closest to the event's shape).
- **Stoppages (rail)** — rail pulse `disruption_events` with `source =
  'observed'` that posted: a stretch of track with no train well past its
  headway. The reply lists the longest waits (`minutesSinceLastTrain`).
- **Cancellations (bus)** — the `bus_cancellations` ledger (trips MARTA's
  GTFS-rt marked CANCELED) over scheduled trips counted from the static GTFS
  calendar. A service date counts only when the ledger also has the day before
  it, so a partially pruned or first day is skipped; the reply notes
  "Based on N of 7 days tracked" when any are. Dates before the current feed's
  `start_date` use its timetable as the baseline. The ledger keeps 70 days
  (`PRUNE_MS` in `src/marta/bus/cancellationStore.js`) so a monthly recap can
  compare against the prior month.

Week-over-week cancellation changes only show against a fully tracked prior
window.

## Preview

```
npm run marta:bus-recap:dry
npm run marta:rail-recap:dry
node bin/marta/bus/recap.js --window=month --dry-run
```

Dry runs write the images under `assets/` and print every post's text.
