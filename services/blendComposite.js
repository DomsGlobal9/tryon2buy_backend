/**
 * Step 1 of the background change (default since 2 Dec; TRYON_BG_MODE=ai for the old one):
 * the person is NOT redrawn. Step 2 is pipeline.harmonizeComposite, an AI light-only pass.
 *
 * The AI background change re-paints the whole picture, person included, and every repaint
 * risks the face. This puts the try-on result's OWN pixels on the new scene instead:
 *
 *   1. cut the person out of the clean try-on result (local segmentation model, no AI call)
 *   2. soften the cut edge a little (hair keeps the model's matte)
 *   3. fit the scene behind them -- the person stays exactly where and as large as they were
 *   4. a soft contact shadow at the feet, and a faint "light wrap" of the scene into the edge
 *   5. optional gentle white-balance pull toward the scene (TRYON_BG_TONE, 0..0.5, default 0):
 *      0 keeps every pixel of the person, face included, identical to the try-on result.
 *
 * No AI call here: ~2s of CPU warm (segmentation on a 1024px copy, small model), inside withHeavySlot.
 */
const sharp = require('sharp');

let removeBackgroundFn = null;
async function cutOut(buffer) {
  if (!removeBackgroundFn) removeBackgroundFn = require('@imgly/background-removal-node').removeBackground;
  // the model works at ~1024px anyway: send it a 1024px copy (much faster decode/encode), small model;
  // the light pass that follows cleans the edge, so the matte does not need the large model
  const small = await sharp(buffer).resize({ height: 1024 }).jpeg({ quality: 92 }).toBuffer();
  const blob = new Blob([small], { type: 'image/jpeg' });
  const out = await removeBackgroundFn(blob, { model: process.env.TRYON_SEG_MODEL || 'small', output: { format: 'image/png', type: 'foreground' } });
  return Buffer.from(await out.arrayBuffer());
}

/** Bounding box of alpha > 128, and the mean colour of the opaque pixels. */
function measure(rgba, width, height) {
  let minX = width, minY = height, maxX = -1, maxY = -1, n = 0, r = 0, g = 0, b = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (rgba[i + 3] > 128) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        n++; r += rgba[i]; g += rgba[i + 1]; b += rgba[i + 2];
      }
    }
  }
  return { box: { minX, minY, maxX, maxY }, mean: n ? [r / n, g / n, b / n] : [128, 128, 128], n };
}

/** 1-D box pass over rows (axis 0) or columns (axis 1): out = 1 where the window count passes test. */
function boxPass(mask, W, H, r, axis, test) {
  const out = new Uint8Array(W * H);
  const len = axis === 0 ? W : H, lines = axis === 0 ? H : W;
  const pre = new Int32Array(len + 1);
  for (let l = 0; l < lines; l++) {
    const idx = (k) => (axis === 0 ? l * W + k : k * W + l);
    for (let k = 0; k < len; k++) pre[k + 1] = pre[k] + mask[idx(k)];
    for (let k = 0; k < len; k++) {
      const a = Math.max(0, k - r), b = Math.min(len, k + r + 1);
      out[idx(k)] = test(pre[b] - pre[a], b - a) ? 1 : 0;
    }
  }
  return out;
}
/** Morphological closing of alpha>=128: gaps narrower than ~2r inside the person become opaque. */
function closeGaps(alpha, W, H, r) {
  let m = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) m[i] = alpha[i] >= 128 ? 1 : 0;
  m = boxPass(boxPass(m, W, H, r, 0, (c) => c > 0), W, H, r, 1, (c) => c > 0);          // dilate
  m = boxPass(boxPass(m, W, H, r, 0, (c, n) => c === n), W, H, r, 1, (c, n) => c === n); // erode
  for (let i = 0; i < W * H; i++) if (m[i] && alpha[i] < 128) alpha[i] = 255;
}

/** Background = low-alpha pixels reachable from the border. Every other low-alpha pixel is a hole. */
function fillInteriorHoles(alpha, W, H, thresh = 128) {
  const seen = new Uint8Array(W * H);
  const stack = [];
  const push = (i) => { if (!seen[i] && alpha[i] < thresh) { seen[i] = 1; stack.push(i); } };
  for (let x = 0; x < W; x++) { push(x); push((H - 1) * W + x); }
  for (let y = 0; y < H; y++) { push(y * W); push(y * W + W - 1); }
  while (stack.length) {
    const i = stack.pop();
    const x = i % W;
    if (x > 0) push(i - 1);
    if (x < W - 1) push(i + 1);
    if (i >= W) push(i - W);
    if (i < W * (H - 1)) push(i + W);
  }
  let filled = 0;
  for (let i = 0; i < W * H; i++) if (alpha[i] < thresh && !seen[i]) { alpha[i] = 255; filled++; }
  return filled;
}

async function meanColour(buffer) {
  const { channels } = await sharp(buffer).stats();
  return channels.slice(0, 3).map((c) => c.mean);
}

/**
 * @param {Buffer} tryOnJpeg  the clean try-on result (the picture whose person must not change)
 * @param {Buffer} sceneBuf   the background image
 * @param {{ tone?: number, place?: boolean, height?: number }} [opts]
 * @returns {Promise<Buffer>} JPEG 95 4:4:4, same size as the try-on result
 */
async function compositeOntoScene(tryOnJpeg, sceneBuf, opts = {}) {
  return require('./heavySlot').withHeavySlot(() => compositeNow(tryOnJpeg, sceneBuf, opts));
}

async function compositeNow(tryOnJpeg, sceneBuf, opts) {
  const t0 = Date.now();
  const tone = Math.max(0, Math.min(0.5, Number(opts.tone ?? process.env.TRYON_BG_TONE ?? 0)));
  // opts.place === false keeps the person exactly where and as large as in the try-on
  const meta = await sharp(tryOnJpeg).metadata();
  const W = meta.width, H = meta.height;

  // 1. the person, with the segmentation model's own soft alpha (hair strands included)
  const cut = await sharp(await cutOut(tryOnJpeg)).ensureAlpha().resize(W, H, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  const tCut = Date.now();
  const rgba = cut.data;
  const { box, n } = measure(rgba, W, H);
  if (!n || box.maxY < 0) throw new Error('No person found in the try-on picture.');

  // 2. alpha. The model sometimes leaves holes INSIDE the person (a dark pallu fold read as
  //    background): anything not connected to the picture's edge is filled back in, so the
  //    scene can never show through the fabric. Then a light feather (the matte is already
  //    soft in hair).
  const alpha = Buffer.alloc(W * H);
  for (let i = 0; i < W * H; i++) alpha[i] = rgba[i * 4 + 3];
  closeGaps(alpha, W, H, Math.round(W * 0.008));
  fillInteriorHoles(alpha, W, H);
  const alphaSoft = await sharp(alpha, { raw: { width: W, height: H, channels: 1 } })
    .blur(1.2).extractChannel(0).raw().toBuffer();
  if (alphaSoft.length !== W * H) throw new Error('alpha size mismatch');

  // 3. the scene, covering the frame (person stays where they are)
  const scene = await sharp(sceneBuf).rotate().resize(W, H, { fit: 'cover', position: 'centre' }).removeAlpha().toBuffer();
  const sceneRaw = await sharp(scene).raw().toBuffer();

  // 5. optional white-balance pull toward the scene: per-channel gain only, no redraw
  let personRaw = await sharp(tryOnJpeg).removeAlpha().raw().toBuffer();
  if (tone > 0) {
    const sceneMean = await meanColour(scene);
    const { mean: personMean } = measure(rgba, W, H);
    const lum = (m) => (m[0] + m[1] + m[2]) / 3;
    const gains = [0, 1, 2].map((c) => 1 + tone * ((sceneMean[c] / lum(sceneMean)) / (personMean[c] / lum(personMean)) - 1));
    personRaw = await sharp(personRaw, { raw: { width: W, height: H, channels: 3 } }).linear(gains, [0, 0, 0]).raw().toBuffer();
  }

  // 3b. scale and place: resize the person's own pixels (Lanczos), never re-draw them
  const targetH = Math.round(H * Number(opts.height ?? 0.72));
  const boxH = box.maxY - box.minY + 1;
  if (opts.place !== false && boxH > targetH) {
    const rgbaFull = Buffer.alloc(W * H * 4);
    for (let i = 0; i < W * H; i++) {
      rgbaFull[i * 4] = personRaw[i * 3]; rgbaFull[i * 4 + 1] = personRaw[i * 3 + 1];
      rgbaFull[i * 4 + 2] = personRaw[i * 3 + 2]; rgbaFull[i * 4 + 3] = alphaSoft[i];
    }
    const pad = 8;
    const ex = { left: Math.max(0, box.minX - pad), top: Math.max(0, box.minY - pad) };
    ex.width = Math.min(W, box.maxX + pad + 1) - ex.left;
    ex.height = Math.min(H, box.maxY + pad + 1) - ex.top;
    const k = targetH / boxH;
    const small = await sharp(rgbaFull, { raw: { width: W, height: H, channels: 4 } })
      .extract(ex).resize(Math.round(ex.width * k), Math.round(ex.height * k), { kernel: 'lanczos3' }).png().toBuffer({ resolveWithObject: true });
    const left = Math.round(W / 2 - small.info.width / 2);
    const top = Math.round(H * 0.9 - small.info.height);
    const placed = await sharp({ create: { width: W, height: H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: small.data, left, top }]).raw().toBuffer();
    personRaw = Buffer.alloc(W * H * 3);
    for (let i = 0; i < W * H; i++) {
      personRaw[i * 3] = placed[i * 4]; personRaw[i * 3 + 1] = placed[i * 4 + 1]; personRaw[i * 3 + 2] = placed[i * 4 + 2];
      alphaSoft[i] = placed[i * 4 + 3];
    }
    box.minX = left + Math.round(pad * k); box.maxX = left + small.info.width - Math.round(pad * k);
    box.minY = top; box.maxY = top + small.info.height - Math.round(pad * k);
  }

  // 4a. contact shadow: a soft dark ellipse under the feet
  const feetY = box.maxY;
  const bodyW = box.maxX - box.minX;
  const shW = Math.round(bodyW * 0.9), shH = Math.max(8, Math.round(H * 0.022));
  const cx = Math.round((box.minX + box.maxX) / 2);
  const shadowSvg = Buffer.from(`<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">
    <ellipse cx="${cx}" cy="${feetY - Math.round(shH * 0.2)}" rx="${shW / 2}" ry="${shH / 2}" fill="black" fill-opacity="0.42"/>
  </svg>`);
  const shadowAlpha = await sharp(shadowSvg).ensureAlpha().blur(Math.max(4, shH * 0.6)).extractChannel(3).raw().toBuffer();
  if (shadowAlpha.length !== W * H) throw new Error('shadow size mismatch');

  // 4b. light wrap: a blurred copy of the scene bleeds a little into the outermost edge only
  const sceneBlur = await sharp(scene).blur(18).raw().toBuffer();

  const out = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H; i++) {
    const a = alphaSoft[i] / 255;
    const s = 1 - (shadowAlpha[i] / 255) * (1 - a);              // shadow only where no person
    const edge = a > 0 && a < 1 ? (1 - Math.abs(a * 2 - 1)) * 0.25 : 0; // strongest at half-alpha
    for (let c = 0; c < 3; c++) {
      const bg = sceneRaw[i * 3 + c] * s;
      let fg = personRaw[i * 3 + c];
      if (edge) fg = fg * (1 - edge) + sceneBlur[i * 3 + c] * edge;
      out[i * 3 + c] = Math.round(fg * a + bg * (1 - a));
    }
  }
  const jpeg = await sharp(out, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
  console.log(`[Composite] cut-out ${tCut - t0}ms, total ${Date.now() - t0}ms`);
  return jpeg;
}

module.exports = { compositeOntoScene };
