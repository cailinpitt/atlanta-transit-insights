#!/usr/bin/env node
// Year-in-review "bunches we posted": distinct bunches from the bus and train
// bots' own public Bluesky posts (no auth).
//
//   node scripts/wrapped/bunching-posts.js [--year 2026] [--cache DIR] [--out FILE] [--offline]
//
// Counting rule: one bunch = posts on the same route that share at least one
// vehicle number, chained while consecutive posts are <= 60 minutes apart. A
// bunch is counted once however many times it was posted.
const Fs = require('node:fs');
const Path = require('node:path');

const ROOT = Path.join(__dirname, '..', '..');
const WEB = Path.join(ROOT, '..', 'atlanta-transit-alerts');
const API = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed';
const HANDLES = {
  bus: 'martabusinsights.atlantatransitalerts.app',
  train: 'martatraininsights.atlantatransitalerts.app',
};
const TZ = 'America/New_York';
const START = '2026-06-14'; // the bots' first bunching posts
const CHAIN_MS = 60 * 60 * 1000;
// Rail: two "trains" this close are one train listed twice by MARTA's feed.
const DUPLICATE_TRAIN_FT = 300;

// Posts read by hand whose size is wrong. Each is still a bunch.
const REVIEWED = {
  // 2026-06-14 Blue Line "4 trains": the post's map shows trains 2 and 3 on the
  // same spot at Five Points, under 300 ft apart (one train listed twice).
  '3mocadv65ik25': 3,
};

const dayFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const etDay = (ts) => dayFmt.format(ts);

// A detector's bunching post, or null for anything else (gaps, speedmaps,
// recaps, multi-route or multi-line pileups, which list no single route).
function parsePost(mode, text) {
  const [head, ...rest] = text.split('\n');
  const route =
    mode === 'bus'
      ? head.match(/^🚌 Route ([0-9A-Z]+)\b/u)?.[1]
      : head.match(/^🚇 (red|gold|blue|green) line\b/iu)?.[1]?.toLowerCase();
  if (!route) return null;
  const body = rest.join('\n');
  const noun = mode === 'bus' ? 'buses' : 'trains';
  const size = body.match(new RegExp(`^(\\d+) ${noun} within ([\\d.,]+) (ft|mi)\\b`, 'm'));
  if (!size) return null;
  const list = body.match(/^(?:Buses|Trains|Runs): (.+)$/m)?.[1] ?? '';
  const vehicles = [...new Set([...list.matchAll(/#([0-9A-Za-z]+)/g)].map((m) => m[1]))];
  const distance = Number(size[2].replaceAll(',', ''));
  return {
    route,
    count: Number(size[1]),
    spanFt: Math.round(size[3] === 'mi' ? distance * 5280 : distance),
    vehicles,
    near: body.match(/ near (.+)$/m)?.[1] ?? null,
  };
}

// posts: [{ uri, ts, route, count, spanFt, vehicles }] for one mode.
function groupBunches(posts) {
  const open = new Map(); // route -> groups still within the chain window
  const out = [];
  for (const post of [...posts].sort((a, b) => a.ts - b.ts)) {
    const live = (open.get(post.route) ?? []).filter((g) => post.ts - g.lastTs <= CHAIN_MS);
    const hits = live.filter((g) => post.vehicles.some((v) => g.vehicles.has(v)));
    let group = hits[0];
    if (!group) {
      group = { route: post.route, vehicles: new Set(), posts: [], lastTs: post.ts };
      out.push(group);
      live.push(group);
    }
    // A post that bridges two groups shows they were one bunch.
    for (const other of hits.slice(1)) {
      for (const v of other.vehicles) group.vehicles.add(v);
      group.posts.push(...other.posts);
      out.splice(out.indexOf(other), 1);
      live.splice(live.indexOf(other), 1);
    }
    for (const v of post.vehicles) group.vehicles.add(v);
    group.posts.push(post);
    group.lastTs = post.ts;
    open.set(post.route, live);
  }
  return out;
}

function summarize(mode, raw, year) {
  const excluded = { replies: 0, rail_under_300_ft: 0, no_vehicle_numbers: 0, other_posts: 0 };
  const posts = [];
  for (const p of raw) {
    const date = etDay(p.ts);
    if (!date.startsWith(`${year}-`) || date < START) continue;
    if (p.reply) {
      excluded.replies++;
      continue;
    }
    const parsed = parsePost(mode, p.text);
    if (!parsed) excluded.other_posts++;
    else if (mode === 'train' && parsed.spanFt < DUPLICATE_TRAIN_FT) excluded.rail_under_300_ft++;
    else if (parsed.vehicles.length < 2) excluded.no_vehicle_numbers++;
    else {
      const reviewed = REVIEWED[p.uri.split('/').at(-1)];
      posts.push({ uri: p.uri, ts: p.ts, ...parsed, ...(reviewed ? { count: reviewed } : {}) });
    }
  }
  const groups = groupBunches(posts);
  const months = {};
  const bunches = groups.map((g) => {
    // The size of a bunch is the most vehicles in any one post, never the
    // union of everything that passed through it.
    const peak = [...g.posts].sort((a, b) => b.count - a.count || a.spanFt - b.spanFt)[0];
    const ts = Math.min(...g.posts.map((p) => p.ts));
    const month = etDay(ts).slice(0, 7);
    months[month] = (months[month] ?? 0) + 1;
    return {
      route: g.route,
      ts,
      date: etDay(ts),
      posts: g.posts.length,
      post_ts: peak.ts,
      count: peak.count,
      span_ft: peak.spanFt,
      near: peak.near,
      vehicles: peak.vehicles,
      uri: peak.uri,
      url: postUrl(mode, peak.uri),
    };
  });
  bunches.sort((a, b) => b.count - a.count || a.span_ft - b.span_ft || a.ts - b.ts);
  return {
    handle: HANDLES[mode],
    from: posts.length ? etDay(posts.reduce((m, p) => Math.min(m, p.ts), Infinity)) : null,
    to: posts.length ? etDay(posts.reduce((m, p) => Math.max(m, p.ts), 0)) : null,
    posts: posts.length,
    distinct: bunches.length,
    reposts_merged: posts.length - bunches.length,
    by_month: months,
    by_size: bunches.reduce((m, b) => {
      m[b.count] = (m[b.count] ?? 0) + 1;
      return m;
    }, {}),
    excluded,
    by_day: bunches.reduce((m, b) => {
      m[b.date] = (m[b.date] ?? 0) + 1;
      return m;
    }, {}),
    biggest: bunches.slice(0, 12),
    // Every post, for bunching-positions.js to check its replay against.
    all: posts.map(({ ts, route, vehicles }) => ({ ts, route, vehicles })),
  };
}

const postUrl = (mode, uri) =>
  `https://bsky.app/profile/${HANDLES[mode]}/post/${uri.split('/').at(-1)}`;

async function getPage(actor, cursor) {
  const url = `${API}?${new URLSearchParams({ actor, limit: '100', filter: 'posts_with_replies', ...(cursor ? { cursor } : {}) })}`;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { headers: { 'user-agent': 'wrapped-stats/1' } });
    if (res.ok) return res.json();
    if (attempt >= 5) throw new Error(`HTTP ${res.status} for ${url}`);
    await new Promise((r) => setTimeout(r, attempt * 5000));
  }
}

// The whole feed back to START; cached posts are kept, so a re-run only walks
// back to the newest one it already has.
async function fetchFeed(mode, cacheDir, offline) {
  const file = Path.join(cacheDir, `${mode}.json`);
  const cached = Fs.existsSync(file) ? JSON.parse(Fs.readFileSync(file, 'utf8')) : [];
  if (offline) return cached;
  const byUri = new Map(cached.map((p) => [p.uri, p]));
  const newest = cached.reduce((m, p) => Math.max(m, p.ts), 0);
  const floor = Date.parse(`${START}T00:00:00-04:00`);
  for (let cursor; ; ) {
    const page = await getPage(HANDLES[mode], cursor);
    let oldest = Infinity;
    for (const { post, reason } of page.feed) {
      if (reason) continue; // reposts
      const ts = Date.parse(post.record.createdAt);
      oldest = Math.min(oldest, ts);
      byUri.set(post.uri, {
        uri: post.uri,
        ts,
        text: post.record.text,
        reply: !!post.record.reply,
      });
    }
    cursor = page.cursor;
    // A week of overlap picks up anything indexed late.
    if (!cursor || oldest < floor || (newest && oldest < newest - 7 * 86400_000)) break;
  }
  const all = [...byUri.values()].sort((a, b) => a.ts - b.ts);
  Fs.writeFileSync(file, JSON.stringify(all));
  return all;
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

async function main() {
  const year = Number(arg('year', '2026'));
  const cacheDir = Path.resolve(arg('cache', Path.join(ROOT, 'tmp', 'wrapped-posts')));
  const out = Path.resolve(
    arg('out', Path.join(WEB, 'scripts', 'wrapped', `bunching-posts-${year}.json`)),
  );
  Fs.mkdirSync(cacheDir, { recursive: true });
  const result = { schema_version: 1, city: 'atlanta', year, generated_at: Date.now() };
  for (const mode of Object.keys(HANDLES)) {
    result[mode] = summarize(
      mode,
      await fetchFeed(mode, cacheDir, process.argv.includes('--offline')),
      year,
    );
    const { distinct, posts, excluded } = result[mode];
    console.log(`${mode}: ${posts} bunching posts -> ${distinct} distinct`, excluded);
  }
  Fs.mkdirSync(Path.dirname(out), { recursive: true });
  Fs.writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
  console.log(`wrote ${out}`);
}

module.exports = { parsePost, groupBunches, summarize, CHAIN_MS };

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
