#!/usr/bin/env bash
# Usage: cron-run.sh <job-name> <command> [args...]
# Runs <command> from the repo root under a per-job flock. If the previous run
# of <job-name> is still going (stuck on a DB lock, a slow API, a long
# timelapse), this tick prints a skip line and exits 0 rather than stacking
# another process on top of it. Output and logging stay with the caller's
# redirect, so the skip line lands in the job's own log.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
NAME=$1
shift

mkdir -p state/locks state/job-status
STATUS="state/job-status/$NAME"
exec 9>"state/locks/$NAME.lock"
if ! flock -n 9; then
  echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') skipped: previous $NAME run still in progress"
  date +%s >"$STATUS.skip" || true
  exit 0
fi

# Job status for bin/marta/export-metrics.js (docs/MONITORING.md):
#   <job>.last  "<start> <end> <exit>" (epoch s) for the latest finished run
#   <job>.ok    end time of the latest successful run
#   <job>.skip  time of the latest lock-held skip
# Written via a temp file + rename so the exporter never reads a partial line.
START=$(date +%s)

# 9>&- keeps the lock fd out of the job, so an orphaned grandchild (chromium,
# ffmpeg) can't hold the lock after the job exits.
set +e
"$@" 9>&-
RC=$?
set -e

END=$(date +%s)
# Status is best-effort: a write failure must never change the job's exit code.
{ echo "$START $END $RC" >"$STATUS.last.tmp" && mv "$STATUS.last.tmp" "$STATUS.last"; } || true
if [ "$RC" -eq 0 ]; then
  { echo "$END" >"$STATUS.ok.tmp" && mv "$STATUS.ok.tmp" "$STATUS.ok"; } || true
fi
exit "$RC"
