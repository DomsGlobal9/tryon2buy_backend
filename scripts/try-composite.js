// node scripts/try-composite.js <tryon.jpg> <bgId> <out.jpg> [tone]
// Runs the local background compositor (services/blendComposite) on a file. No AI call, no upload.
require('dotenv').config({ quiet: true });
const fs = require('fs');
const { getBackground } = require('../prompts');
const { compositeOntoScene } = require('../services/blendComposite');
(async () => {
  const [tryon, bgId, out, tone] = process.argv.slice(2);
  const bg = getBackground(bgId);
  const scene = Buffer.from(await (await fetch(bg.imageUrl)).arrayBuffer());
  const t = Date.now();
  const jpeg = await compositeOntoScene(fs.readFileSync(tryon), scene, { tone: Number(tone || 0) });
  fs.writeFileSync(out, jpeg);
  console.log('composited in', Date.now() - t, 'ms ->', out);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
