# MARTA accessibility archive

Capture-only archive for MARTA elevator, escalator, entrance, and accessibility
notices. These alerts are deliberately not posted to Bluesky; the timeline gate
still treats them as minor, while this pipeline preserves the current status and
recent history for the website's `accessibility.json`.

## Source

`bin/marta/accessibility.js` reuses the same merged official-alert fetch as the
republisher: `src/marta/alert/api.js#fetchAlerts`, with OTP GraphQL primary and
the documented GTFS-rt protobuf secondary. No extra login or posting is involved.

The gate in `src/marta/accessibility.js` keeps an alert when:

- `effect === "ACCESSIBILITY_ISSUE"`, or
- the header/description mentions elevator, escalator, accessibility, or
  entrance text.

This is intentionally separate from `src/marta/alert/significance.js`; loosening
the Bluesky significance gate would make routine unit outages noisy.

## Parsing

MARTA's feed carries station and unit details in prose, not structured fields.
The parser scans the combined header and description, longest-matches against
`src/marta/rail-stations.json`, and emits:

- `stationName` and `stationSlug` when the station resolves to the rail roster.
- `stationName` with `stationSlug: null` when prose names a station we cannot
  resolve. The website can still show the outage, just without a station link.
- `unitType`: `elevator`, `escalator`, `entrance`, or `other`.
- `unitLabel`: the clause near the unit keyword when present, such as "to the
  Red/Gold Line platform".

Resolved station slugs use the same slug rules as the website station roster.

## Storage

Rows live in `accessibility_outages` in the shared MARTA SQLite database
initialized by `src/marta/storage.js`.

`upsertAccessibilityOutages(rows, now)` creates or refreshes active rows keyed by
the upstream alert id. MARTA re-issues a continuing outage under a new id
(nightly, for renovations), so a new id whose station + unit match a record that
is open, or was restored within two hours, is filed under that record
(`accessibility_aliases`). "Back in service" notices are not outages and are
skipped. `reconcileAccessibilityOutages(seenIds, now)` marks active
rows restored after `ACCESSIBILITY_CLEAR_TICKS` consecutive missing feed ticks,
backdating `restored_ts` to the first missing tick. A reappearing source id
reopens the same row and clears `restored_ts`.

Restored outages are kept 400 days (`ACCESSIBILITY_RETENTION_MS`); the public
export still publishes only the last 180 (`ACCESSIBILITY_ROLLOFF_MS`). Active
outages are never rolled off.
The public archive starts on June 23, 2026; until retention catches up, exports
report that launch date rather than a synthetic 180-day lookback date.

Station fields are only written while an alert is live, so a row stored before a
parser improvement keeps its old (possibly null) station after the alert
restores and drops out of the feed. `bin/marta/backfill-accessibility-stations.js`
re-runs the current parser over each stored row's headline + description and
fills in station fields for any row that still has no `stationSlug`. It is
idempotent and safe to re-run; pass `--dry-run` to preview without writing.

## Export

`bin/marta/export-accessibility.js` writes schema-versioned
`accessibility.json`:

```json
{
  "schema_version": 1,
  "generated_at": 1781920688280,
  "data_start_ts": 1782216000000,
  "window_days": 180,
  "outages": []
}
```

`bin/marta/push-web-data.sh` exports and uploads it beside `alerts.json`,
`daily-counts.json`, and `alerts.csv`, then triggers the same site rebuild when
the data changes.
