// Weekly/monthly recap threads for bin/marta/{bus,rail}/recap.js.
//   bus:  summary scorecard → bunching map → gap chart → cancellations
//   rail: summary scorecard → gap chart → where trains stopped coming
// Returns the posts in thread order: [{ name, text, image?, alt? }].

const Path = require('node:path');
const recap = require('./recap');
const { loadGtfs } = require('./gtfs');
const { loadShapes } = require('./bus/shapes');
const { displayStationName } = require('./rail/stations');
const { renderScorecard, lineChip, busChip } = require('./map/recapScorecard');
const { renderRecapBunchingMap } = require('./map/recapBunching');
const { renderGapChart } = require('./map/gapChart');

const GTFS_DIR = Path.join(__dirname, '..', '..', 'data', 'marta', 'gtfs');
const RAIL_COLORS = { RED: 'CE242B', GOLD: 'D4A723', BLUE: '0075B2', GREEN: '009D4B' };
const BUS_ROWS = 8;
const BUS_GAP_CHART_CAP = 10;

const n = (x) => (x ?? 0).toLocaleString('en-US');
const vsLabel = (window) => (window === 'month' ? 'vs prior month' : 'vs prior week');
const reviewTitle = (mode, window) =>
  `MARTA ${mode === 'bus' ? 'buses' : 'trains'} · ${window === 'month' ? 'month' : 'week'} in review`;

function countMap(rows) {
  return new Map(rows.map((r) => [String(r.route), r.count]));
}

async function buildBusRecapThread({ window, now = Date.now(), gtfsDir = GTFS_DIR }) {
  const { since, until, label } = recap.rangeForWindow(window, now);
  const prior = recap.rangeForWindow(window, since);
  const gtfs = loadGtfs(gtfsDir);
  const shapes = loadShapes(gtfsDir);
  const scheduledFor = (dates) => recap.scheduledBusTrips(gtfs, gtfsDir, dates);
  const routeName = (r) => gtfs.routesByShortName.get(String(r))?.route_long_name || `Route ${r}`;
  const routeLabel = (r) => `#${r} ${routeName(r)}`;

  const bunching = recap.countByRoute('bunching_events', 'bus', since, until);
  const gaps = recap.countByRoute('gap_events', 'bus', since, until);
  const cancel = recap.loadBusCancellations({ since, until, scheduledFor });
  const priorCancel = recap.loadBusCancellations({ ...prior, scheduledFor });
  const cur = {
    bunches: recap.total(bunching),
    gaps: recap.total(gaps),
    cancelRate: cancel ? cancel.totals.rate : null,
  };
  const prev = {
    bunches: recap.total(recap.countByRoute('bunching_events', 'bus', prior.since, prior.until)),
    gaps: recap.total(recap.countByRoute('gap_events', 'bus', prior.since, prior.until)),
    // Only compare against a fully tracked prior window.
    cancelRate:
      priorCancel && priorCancel.trackedDays === priorCancel.days ? priorCancel.totals.rate : null,
  };
  if (cur.bunches === 0 && cur.gaps === 0 && !cancel) return [];

  const bunchBy = countMap(bunching);
  const gapBy = countMap(gaps);
  const rated = new Map(
    (cancel?.routes || [])
      .filter((r) => r.scheduled >= recap.MIN_BUS_SCHEDULED)
      .map((r) => [String(r.route), r]),
  );
  const rows = [...new Set([...bunchBy.keys(), ...gapBy.keys()])]
    .map((route) => ({
      route,
      bunches: bunchBy.get(route) || 0,
      gaps: gapBy.get(route) || 0,
      cancelRate: rated.get(route)?.rate ?? null,
    }))
    .sort(
      (a, b) =>
        b.bunches + b.gaps - (a.bunches + a.gaps) ||
        a.route.localeCompare(b.route, 'en', { numeric: true }),
    )
    .slice(0, BUS_ROWS);

  const vs = vsLabel(window);
  const withVs = (d) => (d ? `${d} ${vs}` : null);
  const dBunch = recap.formatDelta(cur.bunches, prev.bunches);
  const dGap = recap.formatDelta(cur.gaps, prev.gaps);
  const dCancel = recap.formatDelta(cur.cancelRate, prev.cancelRate, { rate: true });
  const topB = recap.leader(bunching, (r) => r.count);
  const topG = recap.leader(gaps, (r) => r.count);
  const topC = recap.leader([...rated.values()], (r) => (r.cancelled > 0 ? r.rate : 0));

  const posts = [
    {
      name: 'summary',
      text: recap.buildSummaryText({
        title: `🚌 MARTA buses, ${window === 'month' ? 'month' : 'week'} in review: ${label}`,
        window,
        unit: 'route',
        stats: [
          { text: `${n(cur.bunches)} bunches`, delta: dBunch },
          { text: `${n(cur.gaps)} headway gaps`, delta: dGap },
          ...(cur.cancelRate != null
            ? [{ text: `${recap.formatPct(cur.cancelRate)} of trips cancelled`, delta: dCancel }]
            : []),
        ],
        callouts: [
          topB && `Most bunching: ${routeLabel(topB.route)} (${topB.count})`,
          topG && `Most gaps: ${routeLabel(topG.route)} (${topG.count})`,
          topC && `Highest cancel rate: ${routeLabel(topC.route)} (${recap.formatPct(topC.rate)})`,
        ].filter(Boolean),
      }),
      alt: `MARTA bus scorecard for ${label}: ${n(cur.bunches)} bunches, ${n(cur.gaps)} headway gaps${cur.cancelRate != null ? `, ${recap.formatPct(cur.cancelRate)} of trips cancelled` : ''}. Routes with the most bunches plus gaps: ${rows.map((r) => `${routeLabel(r.route)}: ${r.bunches} bunches, ${r.gaps} gaps${r.cancelRate != null ? `, ${recap.formatPct(r.cancelRate)} cancelled` : ''}`).join('; ')}.`,
      image: await renderScorecard({
        title: reviewTitle('bus', window),
        subtitle: label,
        tiles: [
          { label: 'Bunches', value: n(cur.bunches), note: withVs(dBunch) },
          { label: 'Headway gaps', value: n(cur.gaps), note: withVs(dGap) },
          {
            label: 'Trips cancelled',
            value: cur.cancelRate == null ? '—' : recap.formatPct(cur.cancelRate),
            note: cur.cancelRate == null ? 'No fully tracked days' : withVs(dCancel),
          },
        ],
        firstColLabel: 'Most bunches + gaps',
        columns: [
          { label: 'Bunches', value: (r) => r.bunches, format: n, bar: true },
          { label: 'Gaps', value: (r) => r.gaps, format: n, bar: true },
          ...(cur.cancelRate != null
            ? [
                {
                  label: 'Cancelled',
                  value: (r) => r.cancelRate,
                  format: (v) => (v == null ? '—' : recap.formatPct(v)),
                  bar: true,
                },
              ]
            : []),
        ],
        rows,
        rowLabel: (x, cy, r, maxW) => busChip(x, cy, r.route, routeName(r.route), maxW),
        footer:
          'Bunches and gaps: only what the bot observed. Cancellations: MARTA’s realtime feed.',
      }),
    },
  ];

  const { points, events } = recap.loadBusBunchPoints({ since, until, gtfs, shapes });
  if (events.length > 0) {
    const leaders = recap.busRouteLeaderboard({ events, shapes, gtfs });
    const ranked = leaders.slice(0, BUS_ROWS).map((r) => ({
      route: r.route,
      label: routeName(r.route),
      count: r.count,
      path: r.path,
      anchor: r.anchor,
      detail: `Most at ${r.anchor.label}`,
    }));
    const top = ranked.map((r) => ({ label: routeLabel(r.route), count: r.count }));
    const more = leaders.length - ranked.length;
    posts.push({
      name: 'bunching',
      text: recap.buildBusBunchingText({
        windowLabel: label,
        total: events.length,
        routeCount: leaders.length,
        top,
      }),
      alt: `Map of Atlanta showing where MARTA buses bunched from ${label}: ${n(events.length)} bunches on ${n(leaders.length)} routes, one amber dot per stop sized by count. The most-bunched routes are drawn and ranked beside the map: ${top.map((t) => `${t.label} (${t.count})`).join(', ')}.`,
      image: await renderRecapBunchingMap({
        points,
        ranked,
        title: 'Where buses bunched',
        subtitle: `${label} · ${n(events.length)} bunches on ${leaders.length} routes`,
        panelTitle: 'Most bunched routes',
        footnote: more > 0 ? `+ ${more} more route${more === 1 ? '' : 's'}` : null,
      }),
    });
  }

  if (cur.gaps > 0) {
    const entries = [...gaps]
      .map((g) => ({ route: String(g.route), count: g.count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, BUS_GAP_CHART_CAP);
    const formatRoute = (r) => `Route ${r}`;
    posts.push({
      name: 'gaps',
      text: recap.buildGapText({
        mode: 'bus',
        windowLabel: label,
        entries: [...gaps].sort((a, b) => b.count - a.count),
        formatRoute: routeLabel,
      }),
      alt: `Horizontal bar chart of headway gaps by route from ${label}: ${n(cur.gaps)} total gaps. Worst: ${entries
        .slice(0, 3)
        .map((e) => `${routeLabel(e.route)} (${e.count})`)
        .join(', ')}.`,
      image: await renderGapChart({
        kind: 'bus',
        entries,
        window,
        windowLabel: label,
        totalGaps: cur.gaps,
        formatRoute,
      }),
    });
  }

  if (cancel) {
    posts.push({
      name: 'cancellations',
      text: recap.buildBusCancellationText({
        windowLabel: label,
        recap: cancel,
        formatRoute: routeLabel,
      }),
    });
  }
  return posts;
}

async function buildRailRecapThread({ window, now = Date.now() }) {
  const { since, until, label } = recap.rangeForWindow(window, now);
  const prior = recap.rangeForWindow(window, since);
  const lineName = (l) => recap.RAIL_NAMES[l] || l;

  const totalsFor = (from, to) => {
    const bunching = countMap(recap.countByRoute('bunching_events', 'rail', from, to));
    const gaps = countMap(recap.countByRoute('gap_events', 'rail', from, to));
    const stoppages = recap.loadRailStoppages(from, to);
    return {
      bunching,
      gaps,
      stoppages,
      bunches: [...bunching.values()].reduce((s, c) => s + c, 0),
      gapCount: [...gaps.values()].reduce((s, c) => s + c, 0),
    };
  };
  const cur = totalsFor(since, until);
  const prev = totalsFor(prior.since, prior.until);
  if (cur.bunches === 0 && cur.gapCount === 0 && cur.stoppages.length === 0) return [];

  const rows = recap.RAIL_LINES.map((line) => ({
    route: line,
    bunches: cur.bunching.get(line) || 0,
    gaps: cur.gaps.get(line) || 0,
    stoppages: cur.stoppages.filter((s) => s.line === line).length,
  }));
  const vs = vsLabel(window);
  const withVs = (d) => (d ? `${d} ${vs}` : null);
  const dBunch = recap.formatDelta(cur.bunches, prev.bunches);
  const dGap = recap.formatDelta(cur.gapCount, prev.gapCount);
  const dStop = recap.formatDelta(cur.stoppages.length, prev.stoppages.length);
  const topB = recap.leader(rows, (r) => r.bunches);
  const topG = recap.leader(rows, (r) => r.gaps);
  const topS = recap.leader(rows, (r) => r.stoppages);

  const posts = [
    {
      name: 'summary',
      text: recap.buildSummaryText({
        title: `🚆 MARTA trains, ${window === 'month' ? 'month' : 'week'} in review: ${label}`,
        window,
        unit: 'line',
        stats: [
          { text: `${n(cur.bunches)} bunches`, delta: dBunch },
          { text: `${n(cur.gapCount)} headway gaps`, delta: dGap },
          { text: `${n(cur.stoppages.length)} stretches without trains`, delta: dStop },
        ],
        callouts: [
          topB && `Most bunching: ${lineName(topB.route)} (${topB.bunches})`,
          topG && `Most gaps: ${lineName(topG.route)} (${topG.gaps})`,
          topS && `Most stoppages: ${lineName(topS.route)} (${topS.stoppages})`,
        ].filter(Boolean),
      }),
      alt: `MARTA rail scorecard for ${label}: ${n(cur.bunches)} bunches, ${n(cur.gapCount)} headway gaps, ${n(cur.stoppages.length)} stretches that went without a train. By line: ${rows.map((r) => `${lineName(r.route)}: ${r.bunches} bunches, ${r.gaps} gaps, ${r.stoppages} stoppages`).join('; ')}.`,
      image: await renderScorecard({
        title: reviewTitle('rail', window),
        subtitle: label,
        tiles: [
          { label: 'Bunches', value: n(cur.bunches), note: withVs(dBunch) },
          { label: 'Headway gaps', value: n(cur.gapCount), note: withVs(dGap) },
          { label: 'Stoppages', value: n(cur.stoppages.length), note: withVs(dStop) },
        ],
        firstColLabel: 'Line',
        columns: [
          { label: 'Bunches', value: (r) => r.bunches, format: n, bar: true, barOffset: 74 },
          { label: 'Gaps', value: (r) => r.gaps, format: n, bar: true, barOffset: 74 },
          { label: 'Stoppages', value: (r) => r.stoppages, format: n, bar: true, barOffset: 74 },
        ],
        rows,
        rowLabel: (x, cy, r, maxW) =>
          lineChip(x, cy, RAIL_COLORS[r.route], lineName(r.route), maxW),
        footer:
          'Only what the bot observed. Stoppage = a stretch with no train well past its headway.',
      }),
    },
  ];

  if (cur.gapCount > 0) {
    const entries = recap.RAIL_LINES.map((route) => ({
      route,
      count: cur.gaps.get(route) || 0,
    })).sort((a, b) => b.count - a.count);
    posts.push({
      name: 'gaps',
      text: recap.buildGapText({
        mode: 'rail',
        windowLabel: label,
        entries,
        formatRoute: lineName,
      }),
      alt: `Horizontal bar chart of headway gaps by line from ${label}: ${n(cur.gapCount)} total gaps. ${entries.map((e) => `${lineName(e.route)} ${e.count}`).join(', ')}.`,
      image: await renderGapChart({
        kind: 'rail',
        entries,
        window,
        windowLabel: label,
        totalGaps: cur.gapCount,
        lineNames: recap.RAIL_NAMES,
        lineColors: RAIL_COLORS,
      }),
    });
  }

  if (cur.stoppages.length > 0) {
    posts.push({
      name: 'stoppages',
      text: recap.buildRailStoppageText({
        windowLabel: label,
        stoppages: cur.stoppages,
        stationName: displayStationName,
      }),
    });
  }
  return posts;
}

module.exports = { buildBusRecapThread, buildRailRecapThread };
