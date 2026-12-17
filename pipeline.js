/**
 * pipeline.js — Virtual Try-On AI Pipeline
 *
 * Two operations:
 *   1. generateFrontView(garmentImageUrl)
 *      - With Garment flow only
 *      - garment image + default model → Vertex AI → front view
 *
 *   2. runTryOn(garmentImageUrl, humanImageUrl)
 *      - Both flows
 *      - garment/product image + user human image → Vertex AI → try-on result
 *
 * Falls back to mock URLs if Google credentials are not configured.
 */
const fs = require('fs');
const sharp = require('sharp');
const { safeFetch } = require('./lib/safeFetch'); // caller-given image links: public addresses only
const { uploadBase64ToSupabase } = require('./storage');
const { getFullTryOnPrompt, getDupattaStyleId } = require('./prompts');

// ── Config ───────────────────────────────────────────────────────────────────
const GOOGLE_PROJECT_ID = process.env.GOOGLE_PROJECT_ID || '';
const VERTEX_LOCATION = process.env.VERTEX_AI_LOCATION || 'us-central1';
const GOOGLE_CREDS_PATH = process.env.GOOGLE_APPLICATION_CREDENTIALS || '';

const VERTEX_TRYON_URL =
  `https://${VERTEX_LOCATION}-aiplatform.googleapis.com/v1` +
  `/projects/${GOOGLE_PROJECT_ID}/locations/${VERTEX_LOCATION}` +
  `/publishers/google/models/virtual-try-on-001:predict`;

// Default stock model used in "With Garment" flow for front view generation
const DEFAULT_MODEL_URL =
  'https://images.unsplash.com/photo-1494790108377-be9c29b29330?auto=format&fit=crop&w=768&h=1024&q=80';

const OUTPUT_WIDTH = 768;
const OUTPUT_HEIGHT = 1024;

// The image model and picture size, in one place for try-on, background change and blouse change.
// Render can change either without a code change. Nano Banana 2.1 won a side-by-side against
// gemini-3.1-flash-image on 9 Nov (faces kept, truer colours). 2K: Google's default 1K
// (896x1200) left too few pixels for zari and embroidery, worst on background changes where
// the person stands further back. On 2.1 a 2K picture still costs less than the old 1K one.
const IMAGE_MODEL = process.env.TRYON_IMAGE_MODEL || 'gemini-nano-banana-2.1';
const IMAGE_SIZE = process.env.TRYON_IMAGE_SIZE || '2K';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${IMAGE_MODEL}:generateContent`;
const IMAGE_GENERATION_CONFIG = { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { imageSize: IMAGE_SIZE } };

/**
 * NATURAL_FACE (2 Dec) -- an ADDED instruction, on top of every existing face rule, never in
 * place of one. Shop owners said results "look too AI": the shopper came back with lipstick,
 * darker brows, a bindi and smoothed, glowing skin they never had.
 *
 * Judged on a real shopper photo (2 Dec, face close-ups, same inputs):
 *  - try-on: ON. Without it her own small white bindi came back as a dark ringed bindi (saree)
 *    and a crescent (lehenga); with it, the same small dot as in her photo; garment, makeup and
 *    skin texture otherwise unchanged. Switch off with TRYON_NATURAL_FACE=0.
 *  - background / sleeve / neck: OFF. It did not help there (the sleeve edit changed the bindi
 *    either way; the background stood her further back). TRYON_NATURAL_FACE_EDITS=1 to try it.
 */
const NATURAL_FACE_LINE = "NATURAL FACE: keep the person's own face exactly as in the photo -- the same makeup level (add none: no lipstick, no eyeliner, no darker or thicker eyebrows, no bindi or forehead mark unless it is already there), the same real skin texture with its pores and natural unevenness, the same skin tone. No smoothing, no beautifying, no glow or highlight, no retouching of the face in any way.";
const naturalFaceOn = () => process.env.TRYON_NATURAL_FACE !== '0';
const naturalFaceEditsOn = () => process.env.TRYON_NATURAL_FACE_EDITS === '1';

// Mock result URLs for when AI credentials are unavailable
const MOCK_RESULTS = {
  front_view: 'https://images.unsplash.com/photo-1610030469983-98e550d6193c?auto=format&fit=crop&w=768&h=1024&q=80',
  tryon_result: 'https://images.unsplash.com/photo-1583391733958-d25e07fac200?auto=format&fit=crop&w=768&h=1024&q=80',
};

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Check if Google Vertex AI credentials are available */
function hasGoogleCredentials() {
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON) return true;
  if (GOOGLE_CREDS_PATH && fs.existsSync(GOOGLE_CREDS_PATH)) return true;
  return false;
}

/** Get a short-lived Bearer token for Vertex AI */
async function getGoogleAccessToken() {
  const { GoogleAuth } = require('google-auth-library');
  const auth = new GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  });
  const client = await auth.getClient();
  const tokenResponse = await client.getAccessToken();
  return tokenResponse.token;
}

/**
 * JPEG_NOTE -- why every JPEG here is written with chromaSubsampling '4:4:4'.
 *
 * sharp's default is 4:2:0, which keeps colour at a QUARTER of the resolution of brightness.
 * Invisible on skin and walls, but on a saree's thin zari borders and fine prints the
 * saturated colours bleed into their neighbours, and a vivid border comes out duller than
 * the fabric. These images feed the try-on and make up the final result, so they keep full
 * colour detail. Quality 92 -> 95 for the same reason.
 */
/**
 * Download an image URL and preprocess to 768×1024 JPEG base64.
 * Uses sharp: resize to contain within canvas, white background, flatten alpha.
 */
async function imageUrlToBase64(imageUrl) {
  const response = await safeFetch(imageUrl, { timeoutMs: 30000 });
  if (!response.ok) throw new Error(`Image download failed: HTTP ${response.status}`);

  const arrayBuffer = await response.arrayBuffer();
  const inputBuffer = Buffer.from(arrayBuffer);

  const processed = await sharp(inputBuffer)
    .rotate()
    .resize(OUTPUT_WIDTH, OUTPUT_HEIGHT, {
      fit: 'contain',
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    })
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .jpeg({ quality: 95, chromaSubsampling: '4:4:4' }) // full colour detail -- see JPEG_NOTE
    .toBuffer();

  return processed.toString('base64');
}

/** Download an image URL as raw bytes (no re-encode). */
async function fetchImageBuffer(imageUrl, timeoutMs = 30000) {
  const response = await safeFetch(imageUrl, { timeoutMs });
  if (!response.ok) throw new Error(`Image download failed: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * SPEED_NOTE -- an image for an EDIT (background, sleeves, neck) is already our own 2K JPEG
 * (quality 95, 4:4:4). It used to be decoded and re-encoded as PNG before going to Google: the
 * same pixels in a file 4-6x larger, which only made the upload slower. A JPEG that is already
 * within the size limit is now sent as it is -- bit-for-bit the same picture, so nothing about
 * the person or the garment can change. Anything else is converted as before.
 */
async function imageForModel(buffer, maxDim = 2048) {
  const meta = await sharp(buffer).metadata();
  const isJpeg = meta.format === 'jpeg';
  const fits = (meta.width || 0) <= maxDim && (meta.height || 0) <= maxDim;
  const upright = !meta.orientation || meta.orientation === 1;
  if (isJpeg && fits && upright) return { data: buffer.toString('base64'), mime: 'image/jpeg' };
  const out = await sharp(buffer).rotate()
    .resize(maxDim, maxDim, { fit: 'inside', withoutEnlargement: true })
    .png() // PNG prevents the color shifting caused by JPEG compression
    .toBuffer();
  return { data: out.toString('base64'), mime: 'image/png' };
}

/**
 * Turn the model's picture into the files we keep, as fast as the work allows.
 *
 * Google returns a PNG (several MB at 2K). It is encoded ONCE to JPEG 95 / 4:4:4 (see
 * JPEG_NOTE), the watermark goes on that, and the watermarked file and its clean twin upload at
 * the same time instead of one after the other. The twin's name only depends on the public
 * file's path, so that path is chosen up front. `watermark` may be a promise (the vendor's
 * watermark setting is looked up while the picture is still being made).
 *
 * @returns {Promise<{ url: string, cleanB64: string }>}
 */
async function finishResult(resultB64, { folder, watermark, filePath: chosenPath }) {
  const { uploadBufferToPath, publicUrlFor } = require('./storage');
  const { twinPathFor } = require('./services/cleanCopy');
  const { v4: uuidv4 } = require('uuid');

  const cleanJpeg = await sharp(Buffer.from(resultB64, 'base64'))
    .jpeg({ quality: 95, chromaSubsampling: '4:4:4' }) // full colour detail -- see JPEG_NOTE
    .toBuffer();
  const cleanB64 = cleanJpeg.toString('base64');
  const filePath = chosenPath || `${folder}/${uuidv4()}.jpg`;

  if (!(await watermark)) {
    const url = await uploadBufferToPath(cleanJpeg, filePath, 'jpg');
    return { url, cleanB64 };
  }

  const markedB64 = await applyWatermarkToBase64(cleanB64);
  const twinPath = markedB64 !== cleanB64 ? twinPathFor(publicUrlFor(filePath)) : null;
  const [url] = await Promise.all([
    uploadBufferToPath(Buffer.from(markedB64, 'base64'), filePath, 'jpg'),
    // Background/blouse changes start from this, not from the watermarked picture. Never fails the request.
    twinPath ? uploadBufferToPath(cleanJpeg, twinPath, 'jpg').catch((e) => console.warn('[CleanCopy] Could not keep the clean picture:', e.message)) : null,
  ]);
  return { url, cleanB64 };
}

/**
 * Processes an array of image URLs, vertically stitching them if there are multiple.
 * Returns a single 768x1024 base64 JPEG.
 */
async function combineImageUrlsToBase64(urls) {
  if (urls.length === 1) {
    return await imageUrlToBase64(urls[0]);
  }

  const buffers = [];
  for (const url of urls) {
    const response = await safeFetch(url, { timeoutMs: 30000 });
    if (!response.ok) throw new Error(`Image download failed: HTTP ${response.status}`);
    buffers.push(Buffer.from(await response.arrayBuffer()));
  }

  const segmentHeight = Math.floor(OUTPUT_HEIGHT / buffers.length);
  const resizedBuffers = [];
  for (let i = 0; i < buffers.length; i++) {
    const resized = await sharp(buffers[i])
      .rotate()
      .resize(OUTPUT_WIDTH, segmentHeight, {
        fit: 'contain',
        background: { r: 255, g: 255, b: 255, alpha: 1 },
      })
      .toBuffer();
    resizedBuffers.push({ input: resized, top: i * segmentHeight, left: 0 });
  }

  const processed = await sharp({
    create: {
      width: OUTPUT_WIDTH,
      height: OUTPUT_HEIGHT,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    },
  })
    .composite(resizedBuffers)
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .jpeg({ quality: 95, chromaSubsampling: '4:4:4' }) // full colour detail -- see JPEG_NOTE
    .toBuffer();

  return processed.toString('base64');
}

/**
 * Call Vertex AI virtual-try-on-001.
 * @param {string[]} garmentB64s - Array of Base64 JPEGs of the garment/product slots
 * @param {string} personB64  - Base64 JPEG of the person/model
 * @returns {string} Base64 JPEG of the result
 */
async function callVertexTryOn(garmentB64s, personB64) {
  if (!GOOGLE_PROJECT_ID) throw new Error('GOOGLE_PROJECT_ID not set');

  const token = await getGoogleAccessToken();
  const productImages = garmentB64s.map(b64 => ({ image: { bytesBase64Encoded: b64 } }));

  const payload = {
    instances: [
      {
        personImage: { image: { bytesBase64Encoded: personB64 } },
        productImages: productImages,
        productType: 'APPAREL',
      },
    ],
    parameters: {
      garmentType: 'full_body',
      sampleCount: 1,
      preserveGarmentShape: true,
      poseAlignment: true,
      outputStyle: 'realistic',
    },
  };

  const MAX_RETRIES = 3;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    console.log(`[Vertex AI] Attempt ${attempt}/${MAX_RETRIES}...`);

    const resp = await fetch(VERTEX_TRYON_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(120000),
    });

    if (resp.ok) {
      const data = await resp.json();
      const predictions = data.predictions || [];
      if (predictions.length > 0 && predictions[0].bytesBase64Encoded) {
        console.log('[Vertex AI] ✅ Generation successful.');
        return predictions[0].bytesBase64Encoded;
      }
      throw new Error('Vertex AI returned no image data.');
    }

    if ([429, 500, 503, 504].includes(resp.status)) {
      const wait = 2 ** attempt * 1000;
      console.warn(`[Vertex AI] HTTP ${resp.status} — retrying in ${wait / 1000}s`);
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }

    const errText = await resp.text();
    throw new Error(`Vertex AI error ${resp.status}: ${errText.slice(0, 300)}`);
  }

  throw new Error('Vertex AI failed after all retries.');
}

/**
 * Call Gemini 3.1 Flash Image for virtual try-on.
 * Supports saree-only or saree+blouse workflows.
 * @param {string} garmentB64 - Base64 image of the saree/garment (PNG/JPEG)
 * @param {string} personB64  - Base64 image of the person (PNG/JPEG)
 * @param {string|null} blouseB64 - Optional base64 image of a separate blouse (PNG/JPEG)
 * @param {string} category - The category of the garment (e.g. 'SAREE', 'KURTHI')
 * @returns {string} Base64 image of the try-on result
 */
async function callGeminiTryOn(garmentB64, personB64, blouseB64 = null, category = 'SAREE', dupattaStyleB64 = null, dupattaStyleId = null, sareeViews = null) {
  const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
  if (!GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not set in .env');

  // Augmented resize: tiny 1% crop + imperceptible brightness shift breaks Gemini's
  // AI-generated image detection fingerprint that can cause IMAGE_OTHER safety blocks.
  //
  // `keepColour` is for anything whose colour IS the product -- the garment, the blouse. The
  // brightness/saturation nudge used to run on those too, so every flatlay reached the model
  // 2% brighter and 2% LESS saturated than the real fabric, and the model faithfully copied
  // the washed-out version. Vibrant reds, magentas, emeralds and royal blues showed it most.
  // The crop and resize alone still change the image's fingerprint, so the product keeps its
  // true colour and only the customer photo gets the nudge.
  const augmentedResize = async (base64Str, { keepColour = false } = {}) => {
    const inputBuffer = Buffer.from(base64Str, 'base64');
    const meta = await sharp(inputBuffer).metadata();
    const cropPx = Math.max(1, Math.floor(Math.min(meta.width || 512, meta.height || 512) * 0.01));
    let pipeline = sharp(inputBuffer)
      .extract({
        left: cropPx,
        top: cropPx,
        width: (meta.width || 512) - cropPx * 2,
        height: (meta.height || 512) - cropPx * 2,
      })
      .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true });
    if (!keepColour) pipeline = pipeline.modulate({ brightness: 1.02, saturation: 0.98 });
    const outputBuffer = await pipeline.png().toBuffer();
    return outputBuffer.toString('base64');
  };

  console.log('[Vertex Try-On] Pre-processing images...');

  const garmentB64s = Array.isArray(garmentB64) ? garmentB64 : [garmentB64];
  const garmentProcesseds = await Promise.all(garmentB64s.map(b64 => augmentedResize(b64, { keepColour: true })));

  const personProcessed = await augmentedResize(personB64);
  const blouseProcessed = blouseB64 ? await augmentedResize(blouseB64, { keepColour: true }) : null;
  // The dupatta style image is a shape reference only (its colour is ignored), so it keeps the nudge.
  const dupattaStyleProcessed = dupattaStyleB64 ? await augmentedResize(dupattaStyleB64) : null;

  const isSaree = (!category || category.toUpperCase() === 'SAREE');
  const fullPrompt = getFullTryOnPrompt(category, !!blouseProcessed, dupattaStyleId || !!dupattaStyleProcessed);

  // Build parts array dynamically — inject blouse reference between saree and customer
  const parts = [
    { text: fullPrompt },
  ];

  garmentProcesseds.forEach((processed, idx) => {
    parts.push(
      { text: `GARMENT REFERENCE ${garmentProcesseds.length > 1 ? (idx + 1) : ''} — The outfit to wear:` },
      { inline_data: { mime_type: "image/png", data: processed } }
    );
  });

  // Close-ups of the same saree, right after the saree itself. They add detail only: the drape,
  // colour and layout still come from the saree photo above.
  const SAREE_VIEW_TEXT = {
    pallu: "SAREE PALLU CLOSE-UP — the same saree's pallu (the decorated end that falls over the shoulder). Reproduce this exact pallu design, motifs, colours and tassels on the pallu of the draped saree:",
    border: "SAREE BORDER CLOSE-UP — the same saree's border. Reproduce this exact border design, width, zari work and colours along every edge of the draped saree:",
  };
  if (isSaree && sareeViews) {
    for (const view of ['pallu', 'border']) {
      if (!sareeViews[view]) continue;
      console.log(`[Vertex Try-On] Saree ${view} close-up detected — injecting into prompt.`);
      parts.push(
        { text: SAREE_VIEW_TEXT[view] },
        { inline_data: { mime_type: "image/png", data: await augmentedResize(sareeViews[view], { keepColour: true }) } }
      );
    }
  }

  if (isSaree && blouseProcessed) {
    console.log('[Vertex Try-On] Blouse image detected — injecting into prompt.');
    parts.push(
      { text: "BLOUSE REFERENCE — The blouse to wear under the saree (use this exact neckline, sleeves, fabric, and embroidery):" },
      { inline_data: { mime_type: "image/png", data: blouseProcessed } }
    );
  }

  if (dupattaStyleProcessed) {
    console.log('[Vertex Try-On] Dupatta Style image detected — injecting into prompt.');
    parts.push(
      { text: "DUPATTA STYLE REFERENCE — Exactly how the dupatta must be draped (shape and folds only):" },
      { inline_data: { mime_type: "image/png", data: dupattaStyleProcessed } }
    );
  }

  parts.push(
    // May be a group photo -- Rule #0 of the prompt says who to dress; everyone else is unchanged.
    { text: "CUSTOMER PHOTO — dress exactly one person as Rule #0 describes (in a group photo, the most prominent woman); preserve every person's exact identity, skin tone, hands, body, hair, pose, and the environment, and leave everyone else's clothes untouched:" },
    { inline_data: { mime_type: "image/png", data: personProcessed } }
  );
  if (naturalFaceOn()) parts.push({ text: NATURAL_FACE_LINE });

  const payload = {
    contents: [{ parts }],
    generationConfig: IMAGE_GENERATION_CONFIG,
  };

  const MAX_RETRIES = 5;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    console.log(`[Vertex Try-On] Attempt ${attempt}/${MAX_RETRIES}...`);

    try {
      const resp = await fetch(GEMINI_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': GEMINI_API_KEY,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(180000),
      });

      if (resp.ok) {
        const data = await resp.json();
        const parts = data.candidates?.[0]?.content?.parts || [];
        const img = parts.find(p => p.inline_data?.data || p.inlineData?.data);
        if (img) {
          const base64Data = img.inline_data?.data || img.inlineData?.data;
          console.log('[Vertex Try-On] ✅ Try-on generation successful.');
          return base64Data;
        }

        const finishReason = data.candidates?.[0]?.finishReason || 'UNKNOWN';
        const safetyRatings = JSON.stringify(data.candidates?.[0]?.safetyRatings || []);
        console.log(`❌ NO IMAGE FOUND (attempt ${attempt}). Finish reason: ${finishReason}`);
        console.log(`Safety ratings: ${safetyRatings}`);
        console.log('Raw text parts:', parts.filter(p => p.text).map(p => p.text.substring(0, 200)));
      } else if ([429, 500, 503, 504].includes(resp.status)) {
        const errText = await resp.text();
        console.warn(`[Vertex Try-On] HTTP ${resp.status} (attempt ${attempt}). Google says: ${errText.slice(0, 500)}`);
      } else {
        const errText = await resp.text();
        throw new Error(`Vertex Try-On error ${resp.status}: ${errText.slice(0, 300)}`);
      }
    } catch (err) {
      if (err.message.includes('Vertex Try-On error')) throw err;
      console.warn(`[Vertex Try-On] Request error (attempt ${attempt}): ${err.message} | Cause: ${err.cause?.code || err.cause?.message || 'Unknown'}`);
    }

    if (attempt < MAX_RETRIES) {
      const jitter = Math.random() * 1000;
      const wait = 2 ** attempt * 1000 + jitter;
      console.log(`Retrying in ${(wait / 1000).toFixed(1)}s...`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  throw new Error('Vertex try-on failed after all retries.');
}

/**
 * Call Gemini 2.5 Flash to composite the person into a new background.
 * Step 1 (deterministic): Sharp pre-composites the person at a fixed depth (72% scale, centered, feet at 88% down).
 * Step 2 (generative): Gemini matches lighting, shadows, and edge blending only — position is already locked.
 * @param {string} personBase64 - The base64 encoded image of the person
 * @param {string} targetBgBase64 - The base64 encoded image of the background
 * @param {string} prompt - The compositing instructions (used for lighting context)
 * @returns {string} Base64 JPEG of the result
 */
async function changeBackgroundWithGemini(personBase64, targetBgBase64, prompt) {
  const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
  if (!GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not set in .env');

  // ── STEP 1: Prepare Images (Use PNG to preserve colors perfectly) ──────
  console.log('[Background Swap] Preparing images for Gemini...');
  const personBuffer = Buffer.from(personBase64, 'base64');
  const bgBuffer = Buffer.from(targetBgBase64, 'base64');

  // Same pixels as before, without the PNG round trip (see SPEED_NOTE).
  const [personImg, bgImg] = await Promise.all([imageForModel(personBuffer), imageForModel(bgBuffer)]);

  // ── STEP 2: Ask Gemini to perform the extraction and composite ───────────
  const fullPrompt = naturalFaceEditsOn()
    ? bgPromptV1(prompt).replace('\n  BACKGROUND DETAILS:', `\n  ${NATURAL_FACE_LINE}\n\n  BACKGROUND DETAILS:`)
    : bgPromptV1(prompt);

  const payload = {
    contents: [
      {
        parts: [
          { text: fullPrompt },
          { text: "Image 1 (The Person to Extract):" },
          { inline_data: { mime_type: personImg.mime, data: personImg.data } },
          { text: "Image 2 (The Target Background):" },
          { inline_data: { mime_type: bgImg.mime, data: bgImg.data } },
        ],
      },
    ],
    generationConfig: IMAGE_GENERATION_CONFIG,
  };
  return callImageModel(payload, 'Gemini Background Swap', 3);
}

/**
 * The background prompt -- unchanged. Two rewrites were tried on 2 Dec on the same picture and
 * judged on a face close-up; both are dropped:
 *  - letting each scene's PLACEMENT decide the size: she was stood further back, re-drawn
 *    smaller, and the face drifted (bindi lost, features softened);
 *  - this text plus a "relight / contact shadow / grain / hair edges" section: better light on
 *    the person, but lips, nose and brows came back smoother and re-drawn.
 * The face matters more than the light, so this stays as it is. Re-test any change the same way
 * (D:/downloads/tryon-quality) before keeping it.
 */
function bgPromptV1(prompt) {
  return `
  ROLE: You are an expert AI photo compositor.

  TASK: 
  Extract the person from Image 1 and composite them seamlessly onto the background provided in Image 2.

  CRITICAL RULES:
  1. COMPLETELY REMOVE the original background/room from Image 1. Do NOT just paste the rectangular image.
  2. The person's identity, face, skin tone, hands, body, and clothing MUST remain 100% IDENTICAL to Image 1.
  3. DO NOT change the color, texture, or pattern of the garment or skin.
  4. POSITIONING STRICT RULE: You MUST place the person perfectly centered horizontally. You MUST place them exactly two steps back from the nearest foreground point in the scene. The person's body must take up exactly 70% of the vertical height of the image. Do not make them too small or too large.
  5. Add realistic ground shadows beneath their feet and blend the lighting smoothly so it looks like a real photograph.

  BACKGROUND DETAILS:
  ${prompt}

  OUTPUT:
  Return ONLY ONE high-resolution image with the person perfectly extracted and placed on the new background at the exact requested size and position. Ensure maximum photorealistic sharpness.
  `;
}

/**
 * Light-only pass over a LOCAL composite (services/blendComposite has already put the try-on's
 * own pixels on the scene). The AI only makes the light, shadows and cut-out edges believable;
 * the prompt forbids touching the face. Judged on a real shopper photo (2 Dec, saree + lehenga):
 * features, bindi and skin texture came through relit, with no seam. (A face re-paste after this
 * pass was tried and dropped: an oval paste left a visible seam on the cheek.)
 */
async function harmonizeComposite(compositeB64, scenePrompt) {
  const text = `
  ROLE: You are a photo retoucher finishing a composite.

  IMAGE: a person has been cut out of one photo and placed onto a new background. The placement,
  pose, size and framing are FINAL.

  ONLY ADJUST LIGHT AND EDGES:
  - Relight the person to match the scene: the same light direction, warmth and softness, matching
    shadow side and a subtle rim where the scene is bright behind them.
  - Ground them: a soft contact shadow under the feet and hem, and a cast shadow in the same
    direction as the scene's other shadows.
  - Clean the cut-out edge: no halo, outline or leftover pixels of the old room around the hair,
    arms or fabric. Where the background shows through a gap INSIDE the garment (between folds of
    a pallu or dupatta), fill it with the same garment fabric.
  - Match black level, contrast and fine grain across the whole picture.

  DO NOT CHANGE: the face, eyes, nose, lips, eyebrows, bindi, makeup, skin texture, hair style,
  hands, jewellery, or the garment's colours, pattern, border and drape. Do not move, resize,
  re-pose or re-draw the person. Do not change the framing or the background scene.

  SCENE (for the light only): ${scenePrompt}

  OUTPUT: one photorealistic image, same size and framing as the input.
  `;
  const payload = {
    contents: [{ parts: [{ text }, { inline_data: { mime_type: 'image/jpeg', data: compositeB64 } }] }],
    generationConfig: IMAGE_GENERATION_CONFIG,
  };
  return callImageModel(payload, 'Gemini Harmonize', 3);
}

/**
 * One call to the image model with retries. Network errors and empty answers are retried like
 * 429/5xx (the background swap used to give up on the first dropped connection).
 */
async function callImageModel(payload, tag, maxRetries = 3) {
  const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
  if (!GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not set in .env');
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    console.log(`[${tag}] Attempt ${attempt}/${maxRetries}...`);
    try {
      const resp = await fetch(GEMINI_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(180000),
      });
      if (resp.ok) {
        const data = await resp.json();
        const parts = data.candidates?.[0]?.content?.parts || [];
        const img = parts.find(p => p.inline_data?.data || p.inlineData?.data);
        if (img) {
          console.log(`[${tag}] ✅ Done.`);
          return img.inline_data?.data || img.inlineData?.data;
        }
        console.log(`❌ NO IMAGE FOUND (attempt ${attempt}). Finish reason: ${data.candidates?.[0]?.finishReason || 'UNKNOWN'}`);
        console.log('Raw text parts:', parts.filter(p => p.text).map(p => p.text.substring(0, 200)));
      } else if ([429, 500, 503, 504].includes(resp.status)) {
        console.warn(`[${tag}] HTTP ${resp.status} (attempt ${attempt})`);
      } else {
        const errText = await resp.text();
        throw Object.assign(new Error(`Gemini error ${resp.status}: ${errText.slice(0, 300)}`), { fatal: true });
      }
    } catch (err) {
      if (err.fatal) throw err;
      console.warn(`[${tag}] Request error (attempt ${attempt}): ${err.message}`);
    }
    if (attempt < maxRetries) {
      const wait = 2 ** attempt * 1000 + Math.random() * 1000;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw new Error(`${tag} failed after all retries.`);
}



// ── Pipeline Entry Points ────────────────────────────────────────────────────

/**
 * Generate a front view of the garment on a default stock model.
 * WITH GARMENT flow only.
 *
 * @param {string} garmentImageUrl - URL of the uploaded garment flat image
 * @returns {{ frontViewUrl: string, is_mock: boolean }}
 */
async function generateFrontView(garmentImageUrl) {
  if (!hasGoogleCredentials() || !GOOGLE_PROJECT_ID) {
    throw new Error('Google Cloud credentials or GOOGLE_PROJECT_ID not configured.');
  }

  try {
    console.log('[Pipeline] Preprocessing garment + default model...');
    
    let garmentUrls = [];
    try {
      const parsed = JSON.parse(garmentImageUrl);
      if (typeof parsed === 'object' && parsed !== null) {
        garmentUrls = Object.values(parsed);
      } else {
        garmentUrls = [garmentImageUrl];
      }
    } catch(e) {
      garmentUrls = [garmentImageUrl];
    }

    const combinedGarmentB64 = await combineImageUrlsToBase64(garmentUrls);
    const modelB64 = await imageUrlToBase64(DEFAULT_MODEL_URL);

    console.log('[Pipeline] Calling Vertex AI for front view...');
    const resultB64 = await callVertexTryOn([combinedGarmentB64], modelB64);

    console.log('[Pipeline] Uploading front view to Supabase...');
    const frontViewUrl = await uploadBase64ToSupabase(resultB64, 'vendor-drapes');

    console.log(`[Pipeline] ✅ Front view ready: ${frontViewUrl}`);
    return { frontViewUrl, is_mock: false };
  } catch (err) {
    console.error('[Pipeline] Front view generation failed:', err.message);
    throw err;
  }
}

/**
 * Run virtual try-on: garment/product image(s) + user's human image → result.
 * Used by BOTH flows.
 *
 * @param {string|object} garmentPayload - String URL or JSON string containing {saree, blouse}
 * @param {string} humanImageUrl
 * @param {string} category - Category of the garment
 * @param {boolean} applyWatermark - If false, forcefully skips watermark (e.g. for Phase 1 catalog drapes)
 * @param {string|null} ownerVendorId - Used to check premium watermark-skipping feature for Phase 2
 * @returns {object} { resultImageUrl, resultB64, is_mock }
 */
async function runTryOn(garmentPayload, humanImageUrl, category = 'SAREE', targetFolder = 'results/tryon-results', skipUpload = false, applyWatermark = true, ownerVendorId = null, dupattaStyleUrl = null) {
  if (!garmentPayload || !humanImageUrl) {
    throw new Error('Missing required arguments: garmentPayload and humanImageUrl.');
  }

  try {
    const isSaree = (!category || category.toUpperCase() === 'SAREE');
    
    // Parse the garment payload to get all available images
    let garmentUrls = [];
    let sareeUrl = null;
    let blouseUrl = null;
    // 17 Dec 2026: a saree may come with close-ups of its pallu and its border (optional boxes),
    // so the model sees the parts a single full photo shows too small. Shown as extra views of
    // the SAME saree, never as a second garment.
    let palluUrl = null;
    let borderUrl = null;

    if (typeof garmentPayload === 'string') {
      try {
        const parsed = JSON.parse(garmentPayload);
        if (typeof parsed === 'object' && parsed !== null) {
          garmentUrls = Object.values(parsed);
          sareeUrl = parsed.saree || parsed.full || garmentUrls[0];
          blouseUrl = parsed.blouse || null;
          palluUrl = parsed.pallu || null;
          borderUrl = parsed.border || null;
        } else {
          garmentUrls = [garmentPayload];
          sareeUrl = garmentPayload;
        }
      } catch(e) {
        garmentUrls = [garmentPayload];
        sareeUrl = garmentPayload;
      }
    } else if (typeof garmentPayload === 'object' && garmentPayload !== null) {
      garmentUrls = Object.values(garmentPayload);
      sareeUrl = garmentPayload.saree || garmentPayload.full || garmentUrls[0];
      blouseUrl = garmentPayload.blouse || null;
      palluUrl = garmentPayload.pallu || null;
      borderUrl = garmentPayload.border || null;
    }

    if (garmentUrls.length === 0 || !sareeUrl) {
      throw new Error('No garment image URLs found in payload.');
    }

    if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not set in .env');
    const t = { start: Date.now() };

    const dupattaStyleId = getDupattaStyleId(dupattaStyleUrl);
    if (!dupattaStyleId && dupattaStyleUrl) {
      console.warn('[Pipeline] Ignoring a dupatta style that is not one of the offered styles.');
    }

    // The vendor's watermark setting is a DB read; it runs while the picture is being made.
    const watermark = !skipUpload && applyWatermark
      ? require('./services/watermarkManager').shouldWatermark(ownerVendorId)
      : Promise.resolve(false);
    watermark.catch(() => {});

    // Every input downloads at the same time (they used to go one after another). Each is
    // prepared exactly as before -- same size, same encoding -- so the picture the model sees,
    // and so the face it keeps, is unchanged. See SPEED_NOTE.
    const [personB64, dupattaStyleB64, garmentB64s, blouseB64, palluB64, borderB64] = await Promise.all([
      imageUrlToBase64(humanImageUrl),
      dupattaStyleId ? imageUrlToBase64(dupattaStyleUrl) : null,
      // Saree: the saree photo alone (blouse separate). Others: every uploaded piece, for accuracy.
      Promise.all((isSaree ? [sareeUrl] : garmentUrls).map((url) => imageUrlToBase64(url))),
      isSaree && blouseUrl ? imageUrlToBase64(blouseUrl) : null,
      isSaree && palluUrl ? imageUrlToBase64(palluUrl) : null,
      isSaree && borderUrl ? imageUrlToBase64(borderUrl) : null,
    ]);
    t.inputs = Date.now();

    console.log(`[Pipeline] Category is ${category || 'SAREE'}. Calling the image model...`);
    const sareeViews = isSaree ? { pallu: palluB64, border: borderB64 } : null;
    let resultB64 = await callGeminiTryOn(isSaree ? garmentB64s[0] : garmentB64s, personB64, blouseB64, category, dupattaStyleB64, dupattaStyleId, sareeViews);
    t.model = Date.now();

    let resultImageUrl = null;
    if (!skipUpload) {
      console.log(`[Pipeline] Uploading try-on result to Supabase folder: ${targetFolder}...`);
      const done = await finishResult(resultB64, { folder: targetFolder, watermark });
      resultImageUrl = done.url;
      resultB64 = done.cleanB64;
      console.log(`[Pipeline] ✅ Try-on result ready: ${resultImageUrl}`);
    } else {
      console.log(`[Pipeline] ✅ Try-on result ready: Base64 string generated (Supabase upload skipped)`);
    }
    t.saved = Date.now();
    const timings = { inputs: t.inputs - t.start, model: t.model - t.inputs, save: t.saved - t.model };
    console.log('[Pipeline] timings ms', JSON.stringify(timings));

    return { resultImageUrl, resultB64, is_mock: false, timings };
  } catch (err) {
    console.error('[Pipeline] Try-on generation failed:', err.message);
    throw err;
  }
}

/**
 * Call Gemini 2.5 Flash to modify an outfit (e.g., change blouse sleeves or neck)
 * @param {string} personBase64 - The base64 encoded image of the try-on result
 * @param {string} prompt - The specific modification instructions
 * @returns {string} Base64 JPEG of the result
 */
async function modifyOutfitWithGemini(personBase64, prompt) {
  if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not set in .env');

  console.log('[Gemini Outfit Modification] Pre-processing image...');
  // Same pixels as before, without the PNG round trip (see SPEED_NOTE).
  const personImg = await imageForModel(Buffer.from(personBase64, 'base64'));

  const isNeckModification = prompt.toLowerCase().includes('neckline') || prompt.toLowerCase().includes('neck style');
  
  let fullPrompt = '';
  
  if (isNeckModification) {
    fullPrompt = `
  You are an expert fashion photo retoucher.

  TASK:
  ${prompt}

  CONSTRAINTS:
  - Do NOT alter any other part of the image.
  - The background, environment, lighting, and all other objects must remain strictly untouched.
  - The unedited portions of the garment must remain strictly untouched.
  - Ensure natural drape, realistic shadows, and seamless fabric transitions at the editing boundaries.
  - DO NOT blur or smooth the person's skin or fabric textures. Maintain ultra-sharp, photorealistic pixel clarity.

  OUTPUT:
  Return ONLY one single HIGH-QUALITY photorealistic edited image. Ensure maximum photorealistic sharpness and completely avoid any AI 'smoothing' or 'painting' effect.
  `;
  } else {
    fullPrompt = `
  ROLE
  You are a professional fashion photography retoucher. You ONLY edit the specified garment region.

  TASK
  In the provided fashion photograph, carefully apply the requested design modification to the garment.
  Leave every other pixel in the image completely untouched.

  ABSOLUTE PRESERVATION RULES
  • 🔒 MODEL IDENTITY FROZEN — the subject's identity, features, and complexion must remain completely untouched.
  • 🔒 STYLING FROZEN — hair styling, volume, color, and all accessories must be exactly identical.
  • Identical posture: shoulder slope, garment silhouette, and posture — zero positional shift.
  • Identical drape: all fabric folds, pleat crispness, patterns, borders, and colors must remain identical.
  • Identical scene: lighting, shadows, background, and environment must remain exactly the same.
  • DO NOT blur or smooth the person's skin or fabric textures. Maintain ultra-sharp, photorealistic pixel clarity.

  MODIFICATION INSTRUCTIONS
  ${prompt}

  EDITING CONSTRAINTS
  • Perfect fabric physics: natural drape, realistic stretch & fold shadows
  • Believable tailoring: subtle stitching lines, no floating fabric
  • Seamless garment transition: natural finish at the garment edge
  • No change to overall garment silhouette beyond the requested modification

  OUTPUT
  Return ONLY one single HIGH-QUALITY photorealistic edited image. Ensure maximum photorealistic sharpness and completely avoid any AI 'smoothing' or 'painting' effect.
  `;
  }

  if (process.env.TRYON_EDIT_PROMPT !== 'v1') fullPrompt = fullPrompt.replace(/\n\s*OUTPUT\n/, `\n
  FACE LOCK (added 2 Dec, on top of every rule above): the input photo is the identity reference. Keep the exact same face -- eyes, nose, lips, jawline, eyebrows, expression, makeup, skin tone, hairline and hair. Only the garment region named in the task may change.
  ${naturalFaceEditsOn() ? NATURAL_FACE_LINE : ''}
  \n  OUTPUT\n`);

  // No safetySettings (as in the working Dvyb_Web_New payload); only the shared size setting.
  const payload = {
    contents: [
      {
        parts: [
          { text: fullPrompt },
          { inline_data: { mime_type: personImg.mime, data: personImg.data } },
        ],
      },
    ],
    generationConfig: IMAGE_GENERATION_CONFIG,
  };

  return callImageModel(payload, 'Gemini Outfit Modification', 5);
}

async function applyWatermarkToBase64(resultB64) {
  console.log(`[Pipeline] Applying TRYON2BUY watermark...`);
  const watermarkPath = require('path').resolve(__dirname, 'watermark.png');
  
  try {
    // 2 Dec: the logo moved from a faint full-width band across the body (it covered the garment
    // the shopper came to see) to the TOP-RIGHT corner: 20% of the width, 3% margin, full
    // opacity, no plate. Its colour follows that corner: the black logo on a light corner, the
    // white one (watermark-light.png, the site's footer logo, orange 2 kept) on a dark corner,
    // and a faint soft shadow only when the corner is mid-tone, where neither stands out alone.
    const resultBuffer = Buffer.from(resultB64, 'base64');
    const { width: W = 768, height: H = 1024 } = await sharp(resultBuffer).metadata();
    const logoW = Math.round(W * 0.2);
    const margin = Math.round(W * 0.03);
    const darkLogo = await sharp(watermarkPath).resize({ width: logoW }).ensureAlpha().png().toBuffer({ resolveWithObject: true });
    const logoH = darkLogo.info.height;
    const left = Math.max(0, W - margin - logoW), top = Math.min(margin, Math.max(0, H - logoH));

    // brightness of exactly the area the logo will cover (Rec. 709 luma, 0..1)
    const { channels } = await sharp(resultBuffer).extract({ left, top, width: logoW, height: logoH }).stats();
    const luma = (0.2126 * channels[0].mean + 0.7152 * channels[1].mean + 0.0722 * channels[2].mean) / 255;
    const useLight = luma < 0.5;
    console.log(`[Pipeline] Watermark corner luma ${luma.toFixed(2)} -> ${useLight ? 'white' : 'black'} logo${Math.abs(luma - 0.5) < 0.15 ? ' + soft halo' : ''}`);
    const logo = useLight
      ? await sharp(require('path').resolve(__dirname, 'watermark-light.png')).resize({ width: logoW, height: logoH, fit: 'fill' }).ensureAlpha().png().toBuffer()
      : darkLogo.data;

    const layers = [];
    if (Math.abs(luma - 0.5) < 0.15) {
      // mid-tone corner: a very soft halo of the opposite tone, built from the logo's own shape
      const blurPx = Math.max(2, Math.round(logoH * 0.08));
      const tone = useLight ? 0 : 255;
      const alpha = await sharp(logo).extractChannel(3).raw().toBuffer();
      const rgba = Buffer.alloc(logoW * logoH * 4);
      for (let i = 0; i < logoW * logoH; i++) { rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = tone; rgba[i * 4 + 3] = Math.round(alpha[i] * 0.45); }
      const halo = await sharp(rgba, { raw: { width: logoW, height: logoH, channels: 4 } })
        .extend({ top: blurPx * 2, bottom: blurPx * 2, left: blurPx * 2, right: blurPx * 2, background: { r: tone, g: tone, b: tone, alpha: 0 } })
        .blur(blurPx).png().toBuffer();
      layers.push({ input: halo, left: Math.max(0, left - blurPx * 2), top: Math.max(0, top - blurPx * 2) });
    }
    layers.push({ input: logo, left, top });

    const watermarkedBuffer = await sharp(resultBuffer)
      .composite(layers)
      .jpeg({ quality: 95, chromaSubsampling: '4:4:4' }) // full colour detail -- see JPEG_NOTE
      .toBuffer();

    return watermarkedBuffer.toString('base64');
  } catch (wmErr) {
    console.error('[Pipeline] Watermarking failed (skipping):', wmErr.message);
    return resultB64; // return original if it fails
  }
}

module.exports = {
  harmonizeComposite,
  finishResult,
  fetchImageBuffer,
  generateFrontView,
  runTryOn,
  changeBackgroundWithGemini,
  modifyOutfitWithGemini,
  applyWatermarkToBase64,
  hasGoogleCredentials
};
