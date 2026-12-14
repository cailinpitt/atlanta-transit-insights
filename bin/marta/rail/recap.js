#!/usr/bin/env node
// Weekly/monthly MARTA rail recap thread (summary scorecard first, detail replies
// under it). See src/marta/recapThread.js for the post order.
require('../../../src/shared/env');

const argv = require('minimist')(process.argv.slice(2));

const { setup, writeDryRunAsset, runBin } = require('../../../src/marta/shared/runBin');
const { buildRailRecapThread } = require('../../../src/marta/recapThread');
const { publishThread } = require('../../../src/marta/shared/postThread');
const { loginTrain, postWithImage, postText } = require('../../../src/marta/shared/bluesky');

async function main() {
  setup();
  const window = argv.window || 'month';
  if (window !== 'week' && window !== 'month') {
    console.error(`Unknown --window: ${window}. Use week or month.`);
    process.exit(1);
  }

  const posts = await buildRailRecapThread({ window });
  if (posts.length === 0) {
    console.log('Nothing recorded this window — nothing to post.');
    return;
  }

  if (argv['dry-run']) {
    for (const p of posts) {
      console.log(`\n--- DRY RUN (${p.name}) ---\n${p.text}`);
      if (p.image) {
        const out = writeDryRunAsset(p.image, `recap-rail-${window}-${p.name}-${Date.now()}.jpg`);
        console.log(`\nAlt: ${p.alt}\nImage: ${out}`);
      }
    }
    return;
  }

  const agent = await loginTrain();
  await publishThread(agent, posts, { postWithImage, postText });
}

runBin(main);
