// node scripts/try-watermark.js <in.jpg> <out.jpg> [width]   -- applies the current watermark locally
require('dotenv').config({ quiet: true });
const fs = require('fs');
const sharp = require('sharp');
const { applyWatermarkToBase64 } = require('../pipeline');
(async () => {
  const [inp, out, w] = process.argv.slice(2);
  let buf = fs.readFileSync(inp);
  if (w) buf = await sharp(buf).resize({ width: Number(w) }).jpeg({ quality: 95 }).toBuffer();
  fs.writeFileSync(out, Buffer.from(await applyWatermarkToBase64(buf.toString('base64')), 'base64'));
  console.log('wrote', out);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
