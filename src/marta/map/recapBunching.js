// Bus bunching map for the weekly/monthly recap thread (bin/marta/bus/recap.js),
// ported from the CTA recap: every bunch as a dot sized by count, the most-
// bunched routes drawn and ranked in a side panel keyed to route shields.

const sharp = require('sharp');
const { fitZoom, project } = require('../../shared/projection');
const {
  STYLE,
  requireMapboxToken,
  fetchMapboxStatic,
  xmlEscape,
  measureTextWidth,
  fitText,
  bboxOf,
  paddedBbox,
} = require('./common');

// Square — Bluesky crops non-square images in the feed. Palette matches
// gapChart.js and recapScorecard.js so the recap thread reads as one set.
const SIZE = 1200;
const HEADER_H = 150;
const MAP_W = 760;
const MAP_H = SIZE - HEADER_H;
const PANEL_X = MAP_W;
const PANEL_W = SIZE - MAP_W;
const PANEL_PAD = 32;

const BG = '#1a1a1d';
const TEXT = '#f5f5f7';
const SUBTEXT = '#9a9aa2';
const FONT = 'Inter, Helvetica, Arial, sans-serif';
const MARKER_COLOR = '#ffb020';
const BADGE_R = 16;
const ROW_H = 96;

// Area ∝ count, so a 9 reads as 3× a 1, not 9×.
function markerRadius(count) {
  return 3 + 2.5 * Math.sqrt(count);
}

function frameFor(points) {
  const bbox = paddedBbox(bboxOf(points.map((p) => [p.lat, p.lon])), 0.04, 0.08);
  const centerLat = (bbox.minLat + bbox.maxLat) / 2;
  const centerLon = (bbox.minLon + bbox.maxLon) / 2;
  const zoom = Math.min(13, fitZoom(bbox, MAP_W, MAP_H, 30));
  const proj = (lat, lon) => {
    const { x, y } = project(lat, lon, centerLat, centerLon, zoom, MAP_W, MAP_H);
    return { x, y: y + HEADER_H };
  };
  return { centerLat, centerLon, zoom, proj };
}

function pathD(coords, proj) {
  return coords
    .map(([lat, lon], i) => {
      const { x, y } = proj(lat, lon);
      return `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join('');
}

// Push overlapping route shields apart so every label stays readable; a leader
// line back to the true spot is drawn when a shield moved.
function placeBadges(anchors, minX, maxX, minY, maxY) {
  const items = anchors.map((a) => ({ ...a, bx: a.x, by: a.y }));
  const minDist = BADGE_R * 2 + 4;
  for (let iter = 0; iter < 200; iter++) {
    let moved = false;
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i];
        const b = items[j];
        let dx = b.bx - a.bx;
        let dy = b.by - a.by;
        let d = Math.hypot(dx, dy);
        if (d >= minDist) continue;
        if (d < 0.01) {
          dx = 1;
          dy = 0.5;
          d = Math.hypot(dx, dy);
        }
        const push = (minDist - d) / 2;
        const ux = dx / d;
        const uy = dy / d;
        // The higher-ranked shield stays closer to its true position.
        a.bx -= ux * push * 0.5;
        a.by -= uy * push * 0.5;
        b.bx += ux * push * 1.5;
        b.by += uy * push * 1.5;
        moved = true;
      }
    }
    for (const it of items) {
      it.bx = Math.min(maxX - BADGE_R, Math.max(minX + BADGE_R, it.bx));
      it.by = Math.min(maxY - BADGE_R, Math.max(minY + BADGE_R, it.by));
    }
    if (!moved) break;
  }
  return items;
}

// Fixed for up to 3 characters so stacked panel rows line up.
const shieldWidth = (label) => Math.max(56, 14 + label.length * 13);

function shieldSvg(x, y, label) {
  const w = shieldWidth(label);
  return [
    `<rect x="${(x - w / 2).toFixed(1)}" y="${(y - BADGE_R).toFixed(1)}" width="${w}" height="${BADGE_R * 2}" rx="6" fill="#fff" stroke="${BG}" stroke-width="2"/>`,
    `<text x="${x.toFixed(1)}" y="${(y + 7).toFixed(1)}" fill="${BG}" text-anchor="middle" font-family="${FONT}" font-size="20" font-weight="800">${xmlEscape(label)}</text>`,
  ].join('');
}

async function renderPanel({ ranked, panelTitle, footnote, keyMax }) {
  const x0 = PANEL_X + PANEL_PAD;
  const innerW = PANEL_W - PANEL_PAD * 2;
  const parts = [
    `<text x="${x0}" y="${HEADER_H + 44}" fill="${SUBTEXT}" font-family="${FONT}" font-size="20" font-weight="700" letter-spacing="1.5">${xmlEscape(panelTitle.toUpperCase())}</text>`,
  ];
  const maxCount = Math.max(1, ...ranked.map((r) => r.count));
  const textX = x0 + 72;
  const countW = 56;
  for (let i = 0; i < ranked.length; i++) {
    const r = ranked[i];
    const cy = HEADER_H + 72 + i * ROW_H + 26;
    parts.push(shieldSvg(x0 + 30, cy, r.route));
    const name = await fitText(r.label, innerW - (textX - x0) - countW, 22, 22);
    parts.push(
      `<text x="${textX}" y="${cy + 9}" fill="${TEXT}" font-family="${FONT}" font-size="${name.size}" font-weight="700">${xmlEscape(name.text)}</text>`,
      `<text x="${x0 + innerW}" y="${cy + 10}" fill="${TEXT}" text-anchor="end" font-family="${FONT}" font-size="30" font-weight="800">${r.count}</text>`,
    );
    if (r.detail) {
      const detail = await fitText(r.detail, x0 + innerW - textX, 18, 15, { bold: false });
      parts.push(
        `<text x="${textX}" y="${cy + 43}" fill="${SUBTEXT}" font-family="${FONT}" font-size="${detail.size}" font-weight="500">${xmlEscape(detail.text)}</text>`,
      );
    }
    const barW = Math.max(6, (r.count / maxCount) * (innerW - (textX - x0)));
    parts.push(
      `<rect x="${textX}" y="${cy + 54}" width="${barW.toFixed(1)}" height="6" rx="3" fill="${MARKER_COLOR}" fill-opacity="0.85"/>`,
    );
  }

  // Size key: the smallest and largest dot actually on the map.
  const keyY = SIZE - 110;
  let kx = x0;
  for (const c of [...new Set([1, keyMax])]) {
    const rad = markerRadius(c);
    parts.push(
      `<circle cx="${kx + rad}" cy="${keyY}" r="${rad}" fill="${MARKER_COLOR}" fill-opacity="0.8" stroke="${BG}" stroke-width="2"/>`,
      `<text x="${kx + rad * 2 + 8}" y="${keyY + 6}" fill="${SUBTEXT}" font-family="${FONT}" font-size="18">${c}</text>`,
    );
    kx += rad * 2 + 8 + (await measureTextWidth(String(c), 18)) + 20;
  }
  parts.push(
    `<text x="${kx}" y="${keyY + 6}" fill="${SUBTEXT}" font-family="${FONT}" font-size="18">bunches at a stop</text>`,
  );
  if (footnote) {
    parts.push(
      `<text x="${x0}" y="${SIZE - 56}" fill="${SUBTEXT}" font-family="${FONT}" font-size="18">${xmlEscape(footnote)}</text>`,
    );
  }
  return parts.join('\n');
}

/**
 * points: every bunching stop { lat, lon, count }.
 * ranked: panel rows { route, label, count, detail?, path: [[lat, lon], …], anchor: { lat, lon } }.
 */
async function renderRecapBunchingMap({
  points,
  ranked,
  title,
  subtitle,
  panelTitle,
  footnote = null,
}) {
  const { centerLat, centerLon, zoom, proj } = frameFor(points);

  const token = requireMapboxToken();
  const url = `https://api.mapbox.com/styles/v1/${STYLE}/static/${centerLon.toFixed(5)},${centerLat.toFixed(5)},${zoom.toFixed(2)}/${MAP_W}x${MAP_H}@2x?access_token=${token}`;
  const baseMap = await sharp(await fetchMapboxStatic(url, 30000))
    .resize(MAP_W, MAP_H)
    .modulate({ brightness: 0.85 })
    .toBuffer();

  const layers = [];
  for (const r of ranked) {
    if (!r.path || r.path.length < 2) continue;
    layers.push(
      `<path d="${pathD(r.path, proj)}" fill="none" stroke="#fff" stroke-opacity="0.55" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/>`,
    );
  }
  for (const p of [...points].sort((a, b) => a.count - b.count)) {
    const { x, y } = proj(p.lat, p.lon);
    if (x < 0 || x > MAP_W || y < HEADER_H || y > SIZE) continue;
    layers.push(
      `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${markerRadius(p.count).toFixed(1)}" fill="${MARKER_COLOR}" fill-opacity="0.75" stroke="${BG}" stroke-width="1"/>`,
    );
  }

  const placed = placeBadges(
    ranked.map((r) => ({ ...proj(r.anchor.lat, r.anchor.lon), route: r.route })),
    0,
    MAP_W,
    HEADER_H,
    SIZE,
  );
  for (const b of placed) {
    if (Math.hypot(b.bx - b.x, b.by - b.y) > BADGE_R) {
      layers.push(
        `<line x1="${b.x.toFixed(1)}" y1="${b.y.toFixed(1)}" x2="${b.bx.toFixed(1)}" y2="${b.by.toFixed(1)}" stroke="#fff" stroke-width="2"/>`,
      );
    }
  }
  for (const b of [...placed].reverse()) layers.push(shieldSvg(b.bx, b.by, b.route));

  const titleFit = await fitText(title, SIZE - 80, 48, 30);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}">
    ${layers.join('\n')}
    <text x="40" y="76" fill="${TEXT}" font-family="${FONT}" font-size="${titleFit.size}" font-weight="700">${xmlEscape(titleFit.text)}</text>
    <text x="40" y="118" fill="${SUBTEXT}" font-family="${FONT}" font-size="26" font-weight="500">${xmlEscape(subtitle)}</text>
    ${await renderPanel({ ranked, panelTitle, footnote, keyMax: Math.max(1, ...points.map((p) => p.count)) })}
  </svg>`;

  return sharp({ create: { width: SIZE, height: SIZE, channels: 3, background: BG } })
    .composite([
      { input: baseMap, top: HEADER_H, left: 0 },
      { input: Buffer.from(svg), top: 0, left: 0 },
    ])
    .jpeg({ quality: 88 })
    .toBuffer();
}

module.exports = { renderRecapBunchingMap };
