const { formatCallouts } = require('../shared/incidents');
const {
  formatMinutes,
  formatDeviation,
  formatDistance,
  elapsedMinutesLabel,
} = require('../shared/format');
const { firstThatFits } = require('../../shared/post');

function buildPostText(gap, ctx = {}, callouts = [], opts = {}) {
  const routeTitle = ctx.routeTitle || `Route ${gap.route}`;
  const direction = ctx.direction ? ` — ${ctx.direction}` : '';
  const before = gap.flankBefore?.stopName;
  const after = gap.flankAfter?.stopName;
  const near = ctx.nearStopName;
  let where = '';
  if (before && after) where = ` between ${before} and ${after}`;
  else if (before || after) where = ` past ${before || after}`;
  else if (near) where = ` near ${near}`;
  // Shorter fallback for long stop names: one stop instead of two.
  const shortWhere = near ? ` near ${near}` : before || after ? ` past ${before || after}` : '';

  const devSuffix = (min) => {
    const d = formatDeviation(min);
    return d ? ` (${d})` : '';
  };
  const lastSeen = gap.leading?.vehicleId
    ? `#${gap.leading.vehicleId}${devSuffix(opts.leadingDev)}`
    : null;
  const nextUp = gap.trailing?.vehicleId
    ? `#${gap.trailing.vehicleId}${devSuffix(opts.trailingDev)}`
    : null;
  const busesLine =
    lastSeen || nextUp
      ? `\n\n${[lastSeen && `Last seen: ${lastSeen}`, nextUp && `Next up: ${nextUp}`]
          .filter(Boolean)
          .join(' · ')}`
      : '';

  const nearScheduleMin = 6;
  const explainMissing =
    opts.trailingDev != null &&
    Math.abs(opts.trailingDev) <= nearScheduleMin &&
    gap.expectedMin > 0 &&
    gap.gapMin >= 2 * gap.expectedMin;
  const missingLine = explainMissing
    ? '\n\nBoth buses here are near schedule - the gap is from trips missing between them.'
    : '';

  const tail = formatCallouts(callouts);
  const compose = ({ at = where, buses = busesLine, missing = missingLine, extra = tail } = {}) => {
    const base = `🕳️ ${routeTitle}${direction}\n\nNo buses${at} - a ~${formatMinutes(gap.gapMin)} gap, scheduled around every ${formatMinutes(gap.expectedMin)} this hour${buses}${missing}`;
    return extra ? `${base}\n\n${extra}` : base;
  };
  // Bluesky caps posts at 300 graphemes. Shed optional detail, least
  // important first, rather than have the post rejected.
  return firstThatFits([
    compose(),
    compose({ missing: '' }),
    compose({ missing: '', buses: '' }),
    compose({ missing: '', buses: '', at: shortWhere }),
    compose({ missing: '', buses: '', at: shortWhere, extra: '' }),
  ]);
}

function buildAltText(gap, ctx = {}) {
  const routeTitle = ctx.routeTitle || `Route ${gap.route}`;
  const direction = ctx.direction ? ` ${String(ctx.direction).toLowerCase()}` : '';
  const before = gap.flankBefore?.stopName;
  const after = gap.flankAfter?.stopName;
  const near = ctx.nearStopName;
  let where = ' between buses';
  if (before && after) where = ` with no buses between ${before} and ${after}`;
  else if (near) where = ` between buses near ${near}`;
  return `Map of ${routeTitle}${direction} showing a ${formatMinutes(gap.gapMin)} gap${where}.`;
}

// Timelapse reply text. The clip is framed on the gap *midpoint* wait stop
// (video.stopName) with the "Next up" bus filmed closing on it, so the reply
// names that stop and flags it as "the middle of the gap" — which explains why
// the bus still has distance to cover (it's only crossing the back half). When
// no midpoint stop resolves (no on-route stop near the gap center) it falls back
// to the older generic "recent movement" line. Ported from cta-insights
// src/bus/gapPost.js buildGapVideoPostText.
function buildVideoPostText(video, gap, ctx = {}) {
  const hasMidpoint = video?.reached || video?.endDistFt != null;
  if (!hasMidpoint) {
    const elapsed = video?.elapsedSec
      ? `${Math.max(1, Math.round(video.elapsedSec / 60))} min`
      : 'Several minutes';
    return `${elapsed} of recent movement around this ~${formatMinutes(gap.gapMin)} bus gap.`;
  }
  const routeTitle = ctx.routeTitle || `Route ${gap.route}`;
  const gapMin = video.gapMin ?? Math.round(gap.gapMin);
  const lead = `~${gapMin} min ${routeTitle} gap.`;
  const run = gap.trailing?.vehicleId ? ` (#${gap.trailing.vehicleId})` : '';
  const elapsed = elapsedMinutesLabel(video.elapsedSec || 0);
  const station = video.stopName;
  if (video.reached) {
    const where = station ? `${station} — the middle of the gap —` : 'the middle of the gap';
    return `${lead} The next bus${run} reached ${where} ${elapsed} later.`;
  }
  const remaining = formatDistance(Math.max(0, video.endDistFt || 0));
  const where = station ? `${station} — the middle of the gap` : 'the middle of the gap';
  return `${lead} ${elapsed} later, the next bus${run} had closed to within ~${remaining} of ${where}.`;
}

function buildVideoAltText(gap, ctx = {}, video = null) {
  const routeTitle = ctx.routeTitle || `Route ${gap.route}`;
  const direction = ctx.direction ? ` ${String(ctx.direction).toLowerCase()}` : '';
  const hasMidpoint = video?.reached || video?.endDistFt != null;
  if (hasMidpoint) {
    const station = video.stopName;
    const where = station ? `${station}, the middle of the gap,` : 'the middle of the gap';
    const over = video.elapsedSec ? ` over ${formatMinutes(video.elapsedSec / 60)}` : '';
    return `Timelapse map of ${routeTitle}${direction}: the next bus closing on ${where}${over}.`;
  }
  return `Timelapse map of ${routeTitle}${direction} showing recent movement of the buses flanking a ${formatMinutes(gap.gapMin)} gap.`;
}

module.exports = { buildPostText, buildAltText, buildVideoPostText, buildVideoAltText };
