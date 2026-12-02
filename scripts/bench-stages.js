// Times the non-model stages of a try-on and an edit, old way vs new way, on real files.
// No AI calls. Uploads go to results/bench-tmp/ and are deleted at the end.
//   node scripts/bench-stages.js <path-to-a-2K-result.jpg> [runs]
require('dotenv').config({ quiet: true });
const fs = require('fs');
const sharp = require('sharp');
const supabase = require('../supabaseClient');
const { BUCKET, uploadBase64ToSupabase, uploadBufferToPath } = require('../storage');
const pipeline = require('../pipeline');
const { saveCleanTwin, editSourceFor, fetchEditSource } = require('../services/cleanCopy');
const { processWatermark, shouldWatermark } = require('../services/watermarkManager');

const SAREE = 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/garments/_DSC0149.jpg';
const BLOUSE = 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/garments/blouse1.JPG';
const PERSON = 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/43.jpeg';
const BG = 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/bg1.png';
const VENDOR = '58fabe7b-506e-485a-a5e2-764302e01cdb';

async function imageUrlToBase64Old(url) { // the pre-2 Dec helper, unchanged
  const buf = Buffer.from(await (await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } })).arrayBuffer());
  return (await sharp(buf).rotate().resize(768, 1024, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
    .flatten({ background: { r: 255, g: 255, b: 255 } }).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer()).toString('base64');
}
const toPngB64 = async (b64) => (await sharp(Buffer.from(b64, 'base64')).resize(2048, 2048, { fit: 'inside', withoutEnlargement: true }).png().toBuffer()).toString('base64');
const time = async (fn) => { const t = Date.now(); const v = await fn(); return [Date.now() - t, v]; };
const uploaded = [];

(async () => {
  const [resultPath, runsArg] = process.argv.slice(2);
  const runs = Number(runsArg || 3);
  // The model hands back a PNG; simulate it from a real 2K result.
  const modelPngB64 = (await sharp(resultPath).png().toBuffer()).toString('base64');
  // A real watermarked result + clean twin to edit from.
  const seed = await pipeline.finishResult(modelPngB64, { folder: 'results/bench-tmp', watermark: true });
  uploaded.push(seed.url);
  const rows = [];
  for (let i = 0; i < runs; i++) {
    const r = {};
    [r.tryonInputsOld] = await time(async () => { for (const u of [PERSON, SAREE, BLOUSE]) await imageUrlToBase64Old(u); });
    [r.tryonInputsNew] = await time(() => Promise.all([PERSON, SAREE, BLOUSE].map(imageUrlToBase64Old)));
    [r.saveOld] = await time(async () => {
      const marked = await processWatermark(modelPngB64, VENDOR);
      const url = await uploadBase64ToSupabase(marked, 'results/bench-tmp'); uploaded.push(url);
      await saveCleanTwin(url, modelPngB64);
    });
    [r.saveNew] = await time(async () => {
      const { url } = await pipeline.finishResult(modelPngB64, { folder: 'results/bench-tmp', watermark: shouldWatermark(VENDOR) });
      uploaded.push(url);
    });
    [r.editInputsOld] = await time(async () => {
      const a = Buffer.from(await (await fetch(await editSourceFor(seed.url))).arrayBuffer()).toString('base64');
      const b = Buffer.from(await (await fetch(BG)).arrayBuffer()).toString('base64');
      await toPngB64(a); await toPngB64(b);
    });
    [r.editInputsNew] = await time(async () => {
      const [a] = await Promise.all([fetchEditSource(seed.url), fetch(BG).then(x => x.arrayBuffer())]);
      // what imageForModel does for our own JPEG: nothing but a metadata read
      await sharp(a).metadata();
    });
    rows.push(r);
    console.log(JSON.stringify(r));
  }
  const avg = {};
  for (const k of Object.keys(rows[0])) avg[k] = Math.round(rows.reduce((a, r) => a + r[k], 0) / rows.length);
  console.log('AVERAGE', JSON.stringify(avg));
  // sizes: what the browser downloads
  const marked = Buffer.from(await pipeline.applyWatermarkToBase64((await sharp(Buffer.from(modelPngB64, 'base64')).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer()).toString('base64')), 'base64');
  console.log('SIZES raw PNG (old unwatermarked studio file) KB', Math.round(Buffer.from(modelPngB64, 'base64').length / 1024), '| JPEG 95 file KB', Math.round(marked.length / 1024));
  // clean up every file this made, twins included
  const { data } = await supabase.storage.from(BUCKET).list('results/bench-tmp', { limit: 1000 });
  const paths = (data || []).map(f => `results/bench-tmp/${f.name}`);
  const twins = require('../services/cleanCopy');
  for (const u of uploaded) { const tp = twins.twinPathFor(u); if (tp) paths.push(tp); }
  if (paths.length) await supabase.storage.from(BUCKET).remove(paths);
  console.log('cleaned', paths.length, 'files');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
