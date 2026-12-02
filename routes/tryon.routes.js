const express = require('express');
const { uploadBufferToSupabase, uploadBufferToPath, BUCKET } = require('../storage');
const { 
  generateFrontView, 
  runTryOn, 
  changeBackgroundWithGemini, 
  modifyOutfitWithGemini 
} = require('../pipeline');
const { getDupattaStyleId } = require('../prompts');
const { authenticateVendor, authenticateCustomer, authenticateUser, optionalAuthenticateUser, JWT_SECRET } = require('../middleware/auth');
const jwt = require('jsonwebtoken');
const prisma = require('../lib/prisma');
const upload = require('../lib/upload');
const sharp = require('sharp');
const rateLimit = require('express-rate-limit');
const { reportUsageToGateway } = require('../services/gatewayTracker');
const { chargeCredit } = require('../services/credits');

const router = express.Router();
const DEFAULT_VENDOR_ID = 'feb21067-a3ee-4020-b388-16d3a37a29ce';

// ─────────────────────────────────────────────────────────────────────────────
// 2. Upload Image to Supabase Storage
//    POST /api/tryon/upload
//    Body: multipart/form-data with field "image"
//    Query: ?folder=garments|human-images (default: garments)
// ─────────────────────────────────────────────────────────────────────────────
// Uploads stay open to shoppers and guests (they have no login), so a signed-out caller is
// capped per IP instead. A verified vendor is not counted: bulk catalogue uploads are theirs.
const anonymousUploadLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 40,
  // Only decides whether to count the request; never refuses it, so a stale login uploads as before.
  skip: (req) => {
    try {
      const token = (req.headers.authorization || '').replace(/^Bearer /, '');
      return ['vendor', 'merchant', 'b2b_client'].includes(jwt.verify(token, JWT_SECRET).role);
    } catch {
      return false;
    }
  },
  message: { error: 'Too many photos in a short time. Please wait a few minutes and try again.' },
  standardHeaders: true,
  legacyHeaders: false,
});

router.post('/api/tryon/upload', anonymousUploadLimiter, upload.single('image'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No image file provided. Use field name "image".' });
    }

    const folder = req.query.folder || 'garments';
    // Only the folders the app uploads into. front-views, vendor-drapes and results are written
    // by the server itself; letting anyone drop files there made them look like our output.
    const allowedFolders = ['garments', 'user-uploads', 'human-images'];
    if (!allowedFolders.includes(folder)) {
      return res.status(400).json({ error: `Invalid folder. Use: ${allowedFolders.join(', ')}` });
    }

    // Process image: Auto-rotate based on EXIF to fix 90-deg rotation bugs from mobile cameras,
    // and convert to a standard JPEG to ensure maximum compatibility with the AI pipeline.
    /**
     * sharp is the real arbiter of whether this is an image.
     *
     * The filter above deliberately lets an unlabelled body through, because iOS sends
     * perfectly good photographs as application/octet-stream. That bargain only holds if the
     * decode failing is handled properly -- and it was not: every failure here became a 500
     * carrying sharp's own words. So a shopper who picked a PDF, or whose upload was truncated
     * on a bad signal, was told the server had broken, in a sentence written for whoever
     * maintains the decoder.
     *
     * It is also a 5xx, which is what gets watched as a crash. Routine "that is not a picture"
     * traffic sitting in with real faults is how real faults get missed.
     */
    let processedBuffer;
    try {
      processedBuffer = await sharp(req.file.buffer)
        .rotate()
        .jpeg({ quality: 90 })
        .toBuffer();
    } catch (decodeErr) {
      // Logged in full, reported in one sentence a person can act on.
      console.warn('[Upload] Could not decode the upload:', decodeErr.message);
      return res.status(400).json({
        error: 'That file is not a picture we can read. Try taking the photo again, or pick a JPEG or PNG.'
      });
    }

    const url = await uploadBufferToSupabase(processedBuffer, folder, 'jpg');

    res.json({ url, folder, size: processedBuffer.length });
  } catch (err) {
    // Anything left here is ours -- storage refused, credentials wrong. Never echoed back.
    console.error('[Upload] Error:', err.message);
    res.status(500).json({ error: 'Could not save that image. Please try again.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Thumbnail: GET /api/tryon/thumb?src=<public url in our bucket>&w=320|480|800
//
// Shop and gallery cards were loading 1792px originals (~500-700 KB) into 350px boxes.
// Supabase's on-the-fly resizing needs a paid plan (it answers 403 here), so the first request
// makes the small copy with sharp and stores it at thumbs/w<w>/<original path>; every request
// after that is a redirect to that stored file. Only files already in our own bucket, at three
// fixed widths, so nobody can make this fetch or store anything else.
// ─────────────────────────────────────────────────────────────────────────────
const THUMB_WIDTHS = [320, 480, 800];
router.get('/api/tryon/thumb', async (req, res) => {
  const src = String(req.query.src || '');
  const w = Number(req.query.w);
  const publicBase = `${process.env.SUPABASE_URL}/storage/v1/object/public/${BUCKET}/`;
  if (!process.env.SUPABASE_URL || !src.startsWith(publicBase) || !THUMB_WIDTHS.includes(w)) {
    return res.status(400).json({ error: 'Not an image we can resize.' });
  }
  const path = decodeURIComponent(src.slice(publicBase.length).split('?')[0]);
  if (!path || path.includes('..') || path.startsWith('thumbs/')) {
    return res.status(400).json({ error: 'Not an image we can resize.' });
  }
  const thumbPath = `thumbs/w${w}/${path.replace(/\.[a-z]+$/i, '')}.jpg`;
  const thumbUrl = publicBase + thumbPath.split('/').map(encodeURIComponent).join('/');
  const redirect = () => {
    res.set('Cache-Control', 'public, max-age=86400');
    return res.redirect(302, thumbUrl);
  };
  try {
    const existing = await fetch(thumbUrl, { method: 'HEAD' });
    if (existing.ok) return redirect();

    const original = await fetch(src);
    if (!original.ok) return res.redirect(302, src);
    const buf = Buffer.from(await original.arrayBuffer());
    const small = await sharp(buf).rotate().resize({ width: w, withoutEnlargement: true }).jpeg({ quality: 78 }).toBuffer();
    await uploadBufferToPath(small, thumbPath, 'jpg');
    return redirect();
  } catch (err) {
    // A thumbnail is an optimisation: on any failure, the original still shows.
    console.warn('[Thumb] falling back to original:', err.message);
    return res.redirect(302, src);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Generate Front View (With Garment flow ONLY)
//    POST /api/tryon/generate-front-view
//    Body: { garment_image_url, category? }
//    Returns: { garment_id, front_view_url, is_mock }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/api/tryon/generate-front-view', authenticateVendor, async (req, res) => {
  // Runs the image model, so it costs a drape credit like every other generation (it used to be
  // free and unlimited for any signed-in account). Given back if the model fails.
  let charge = null;
  try {
    const { garment_image_url, category } = req.body;

    if (!garment_image_url) {
      return res.status(400).json({ error: 'garment_image_url is required.' });
    }

    const charged = await chargeCredit(req, { bucket: 'drapeCredits', outOfCreditsMessage: 'You have used your 10 free drapes. Please Contact Us.' });
    if (!charged.ok) return res.status(charged.status).json(charged.body);
    charge = charged;

    // Create Garment record with status PROCESSING
    const garment = await prisma.garment.create({
      data: {
        vendorId: req.vendorId,
        label: garment_image_url,
        category: category || null,
        status: 'PROCESSING',
        metadata: { original_image_url: garment_image_url },
      },
    });

    // Run AI pipeline
    let result;
    try {
      result = await generateFrontView(garment_image_url);
    } catch (pipelineErr) {
      // Update Garment record to FAILED
      await prisma.garment.update({
        where: { id: garment.id },
        data: {
          status: 'FAILED',
        },
      });
      throw pipelineErr;
    }

    // Update Garment record with result
    await prisma.garment.update({
      where: { id: garment.id },
      data: {
        metadata: { original_image_url: garment_image_url, front_view_url: result.frontViewUrl },
        status: 'READY',
      },
    });

    res.json({
      garment_id: garment.id,
      original_image_url: garment_image_url,
      front_view_url: result.frontViewUrl,
      is_mock: false,
    });
  } catch (err) {
    if (charge) await charge.refund();
    console.error('[GenerateFrontView] Error:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Generate Try-On (Both flows)
//    POST /api/tryon/generate
//    Body: {
//      mode: "with_garment" | "without_garment",
//      garment_image_url,   — original garment (with_garment) or catalog product image (without_garment)
//      human_image_url,     — user's uploaded portrait
//      category?,
//      garment_id?,         — from generate-front-view step (with_garment)
//      catalog_product_id?, — from catalog selection (without_garment)
//      front_view_url?      — for reference/metadata
//    }
//    Returns: { generation_id, result_image_url, is_mock }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/api/tryon/generate', optionalAuthenticateUser, async (req, res) => {
  let ownerVendorId = req.userRole === 'vendor' ? req.vendorId : null;
  const startTime = Date.now();
  // Outside the try so the catch can give it back. See services/credits.
  let charge = null;
  try {
    const {
      mode = 'with_garment',
      garment_image_url,
      human_image_url,
      garment_id,
      catalog_product_id,
      front_view_url,
      target_folder,
      dupatta_style_url,
      client_request_id,
      dock_photo_id,
    } = req.body;

    if (!garment_image_url || !human_image_url) {
      return res.status(400).json({ error: 'garment_image_url and human_image_url are required.' });
    }

    if (!['with_garment', 'without_garment'].includes(mode)) {
      return res.status(400).json({ error: 'mode must be "with_garment" or "without_garment".' });
    }

    // The credit and the look being tried on are looked up at the same time (both are DB round
    // trips). The credit is settled first so a failed lookup still gives it back (see catch).
    const isCustomerTryon = !!req.body.parent_generation_id;
    const [parentLookup, chargeResult] = await Promise.allSettled([
      req.body.parent_generation_id ? prisma.asset.findUnique({ where: { id: req.body.parent_generation_id } }) : null,
      // --- CREDIT LIMIT LOGIC --- (shared with change-background and modify-outfit)
      chargeCredit(req, isCustomerTryon
        ? { bucket: 'userTryonCredits', outOfCreditsMessage: 'You have used your 10 free user-side try-ons. Please Contact Us.' }
        : { bucket: 'drapeCredits', outOfCreditsMessage: 'You have used your 10 free drapes. Please Contact Us.' }),
    ]);
    if (chargeResult.status === 'rejected') throw chargeResult.reason;
    if (!chargeResult.value.ok) {
      const refused = chargeResult.value;
      return res.status(refused.status).json(refused.body);
    }
    charge = chargeResult.value;
    // --- END CREDIT LIMIT LOGIC ---
    if (parentLookup.status === 'rejected') throw parentLookup.reason;
    const parentAsset = parentLookup.value;
    // The shop a result belongs to comes from the signed-in vendor or the look being tried on,
    // never from the request body: a body vendorId let anyone post a picture into any shop's
    // public gallery, or skip the watermark by naming a shop that has it switched off.
    if (!ownerVendorId && parentAsset && parentAsset.vendorId) {
       ownerVendorId = parentAsset.vendorId;
    }

    // A shopper's try-on of an existing look sends no category, and a missing category means saree
    // rules -- so a lehenga was dressed with saree rules. The category comes from the look being
    // tried on unless the caller sends one. The dupatta style picture is NOT inherited: the look's
    // picture already shows the dupatta in that drape, and in a test (26 Nov) the style picture's
    // own short-sleeved blouse leaked into a sleeveless look.
    // B2B looks made before 26 Nov keep their category only on the product record.
    const category = req.body.category || parentAsset?.metadata?.category
      || (parentAsset && (await prisma.product.findFirst({ where: { primaryAssetId: parentAsset.id }, select: { category: true } }))?.category)
      || undefined;
    const dupattaStyleUrl = getDupattaStyleId(dupatta_style_url) ? dupatta_style_url : null;


    let primaryGarmentUrl = garment_image_url;
    let garmentUrlsObj = null;

    if (mode === 'with_garment') {
      try {
        const parsed = JSON.parse(garment_image_url);
        if (typeof parsed === 'object' && parsed !== null) {
          garmentUrlsObj = parsed;
          primaryGarmentUrl = parsed.saree || parsed.full || Object.values(parsed)[0] || garment_image_url;
        }
      } catch (e) {
        // It's a plain string, keep as is
      }
    }

    // Determine phase based on parent_generation_id
    const parentGenId = req.body.parent_generation_id || null;
    const phase = parentGenId ? 2 : 1;

    // Run virtual try-on pipeline -- started NOW, so the model is already working while the
    // rows below are written (two DB round trips to Singapore used to come first).
    const tryOnPayload = garmentUrlsObj || primaryGarmentUrl;
    // Apply watermark ONLY if this is a Customer Try-On flow (Phase 2)
    const isCustomerFlow = !!req.body.parent_generation_id || (target_folder && target_folder.includes('tryon-results'));
    const applyWatermark = isCustomerFlow;
    const pipelineRun = runTryOn(tryOnPayload, human_image_url, category, target_folder || 'results/tryon-results', false, applyWatermark, ownerVendorId, dupattaStyleUrl);
    pipelineRun.catch(() => {}); // awaited below; this only stops an early DB failure leaving it unhandled

    // Create Asset record with status PROCESSING
    const asset = await prisma.asset.create({
      data: {
        vendorId: null, // set by save-to-library when a vendor keeps the look; never taken from the body
        customerId: null,
        garmentId: garment_id || null,
        imageUrl: human_image_url, // Temporary until result is ready
        assetType: mode === 'with_garment' ? 'TRYON_RESULT' : mode.toUpperCase(),
        status: 'PROCESSING',
        metadata: {
          mode,
          phase,
          parentGenerationId: parentGenId,
          // Who made it, so only that vendor can save it to their library (save-to-library).
          ...(req.userRole === 'vendor' && req.vendorId ? { createdByVendorId: req.vendorId } : {}),
          catalogProductId: catalog_product_id || null,
          category: category || null,
          garmentImageUrl: primaryGarmentUrl,
          humanImageUrl: human_image_url,
          // Stamped BEFORE the AI is called, which is the whole point of it.
          //
          // A generation takes 20s-2min and the caller's connection frequently does not
          // survive that: a proxy gives up, a phone changes network, a tab is backgrounded.
          // The server carries on regardless and finishes the image, but the id of the row
          // holding it only ever travelled in the response that was lost -- so the caller
          // had no way to ask for it, and showed the garment instead.
          //
          // This key comes FROM the caller, so the caller already knows it before it sends
          // the request. When the response is lost it polls /api/tryon/generation-status
          // with the same key and collects the result it already paid for.
          ...(client_request_id ? { clientRequestId: String(client_request_id) } : {}),
          // Which photograph in the shop's dock this was generated from, so the dock can
          // show a shop its try-ons grouped under the person they were made for -- on every
          // device the account is signed in on, not just the one that made them.
          //
          // Kept in metadata rather than resolved from vendorId, because vendorId is
          // deliberately left null here for signed-in vendors and the public shop gallery
          // lists phase-1 assets by it. See services/dock/dock.service.js for the full note.
          ...(dock_photo_id ? { dockPhotoId: String(dock_photo_id) } : {}),
          ...(garmentUrlsObj ? { garment_urls: garmentUrlsObj } : {}),
          ...(front_view_url ? { front_view_url } : {}),
          ...(dupattaStyleUrl ? { dupattaStyleUrl } : {})
        },
      },
    });

    if (parentGenId) {
      await prisma.assetRelation.create({
        data: {
          parentAssetId: parentGenId,
          childAssetId: asset.id,
          action: mode.toUpperCase(),
        }
      });
    }

    let result;
    try {
      result = await pipelineRun;
    } catch (pipelineErr) {
      // If AI fails, update record to FAILED.
      // MERGED, not replaced. This used to assign a fresh object containing only the error,
      // which threw away mode, phase, category and both image URLs -- and, now, the key a
      // disconnected caller uses to find this row. A failure the caller cannot be told about
      // is indistinguishable to them from one that is still running.
      await prisma.asset.update({
        where: { id: asset.id },
        data: {
          status: 'FAILED',
          metadata: { ...(asset.metadata || {}), errorMessage: pipelineErr.message },
        },
      });
      throw pipelineErr;
    }

    // Update generation with result
    await prisma.asset.update({
      where: { id: asset.id },
      data: {
        imageUrl: result.resultImageUrl,
        status: 'COMPLETED',
      },
    });

    res.json({
      generation_id: asset.id,
      mode,
      garment_image_url,
      human_image_url,
      front_view_url: front_view_url || null,
      result_image_url: result.resultImageUrl,
      is_mock: false,
      timings_ms: { ...result.timings, total: Date.now() - startTime },
    });

    const latencyMs = Date.now() - startTime;
    reportUsageToGateway(ownerVendorId, 'POST', '/api/tryon/generate', 200, latencyMs);

  } catch (err) {
    console.error('[Generate] Error:', err.message);
    // Give the credit back -- but only if the caller never got a result. headersSent guards
    // against something throwing AFTER res.json(), which would otherwise refund a try-on that
    // was delivered, and then try to send a second response.
    if (res.headersSent) return;
    if (charge) await charge.refund();
    const latencyMs = typeof startTime !== 'undefined' ? Date.now() - startTime : 0;
    reportUsageToGateway(ownerVendorId || null, 'POST', '/api/tryon/generate', 500, latencyMs);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});



// ─── Vendor specific generation library ───
router.get('/api/tryon/vendor/generations', authenticateVendor, async (req, res) => {
  try {
    const masterVendor = await prisma.vendor.findUnique({ where: { email: 'vendor@store.com' } });
    const vendorIds = [req.vendorId];
    if (masterVendor && masterVendor.id !== req.vendorId) {
      vendorIds.push(masterVendor.id);
    }

    const assets = await prisma.asset.findMany({
      where: { vendorId: { in: vendorIds }, assetType: 'TRYON_RESULT' },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        garment: { select: { id: true, label: true, category: true, metadata: true } },
      },
    });

    const generations = assets.map(a => ({
      id: a.id,
      vendorId: a.vendorId,
      customerId: a.customerId,
      garmentId: a.garmentId,
      mode: a.metadata?.mode || 'with_garment',
      phase: a.metadata?.phase || 1,
      category: a.metadata?.category || null,
      garmentImageUrl: a.metadata?.garmentImageUrl || '',
      humanImageUrl: a.metadata?.humanImageUrl || '',
      resultImageUrl: a.imageUrl,
      status: a.status,
      createdAt: a.createdAt,
      garment: a.garment
    }));

    res.json(generations);
  } catch (err) {
    console.error('[ListVendorGenerations] Error:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 5b. Recover a generation whose response was lost
//    GET /api/tryon/generation-status/:clientRequestId
//
//    Answers one question: what happened to the generation I asked for under this key?
//
//    Exists because generation is synchronous and slow, so the connection carrying the
//    result is the least reliable part of the whole flow. The work is already done and paid
//    for by the time it is lost; this hands it over instead of letting it rot as an orphan
//    row nobody can reach.
//
//    The key is supplied by the caller and is a UUID, so it is not enumerable. Nothing is
//    disclosed here that GET /api/tryon/generations/:id does not already return without auth.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/api/tryon/generation-status/:clientRequestId', async (req, res) => {
  try {
    const { clientRequestId } = req.params;
    if (!clientRequestId) {
      return res.status(400).json({ error: 'clientRequestId is required.' });
    }

    /**
     * A key that cannot name a row we wrote is a miss, not a fault.
     *
     * Postgres refuses a null byte in a text comparison and raises, so the key went in raw and
     * came back as a 500 -- the server reporting itself broken for a request that should
     * simply not have matched anything. The dock service learned this already and has
     * isPlausibleId for it; this endpoint was written without the same guard.
     *
     * Length is bounded for the same reason the window is: this key is compared against an
     * unindexed JSON field, so an absurd one is work with no possible answer.
     */
    const key = String(clientRequestId);
    // eslint-disable-next-line no-control-regex
    if (key.length > 200 || /[\u0000-\u001f]/.test(key)) {
      return res.status(404).json({ status: 'UNKNOWN', error: 'No generation found for that request id.' });
    }

    // Bounded to a recent window. metadata is JSON with no index on it, so an unbounded
    // lookup would scan the whole asset table on every poll; and a key older than this is
    // not something anybody is still waiting on.
    const since = new Date(Date.now() - 2 * 60 * 60 * 1000);

    const asset = await prisma.asset.findFirst({
      where: {
        createdAt: { gte: since },
        metadata: { path: ['clientRequestId'], equals: key },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!asset) {
      // The row is written before the AI is called, so if it is missing a moment after the
      // request, the request never arrived. The caller uses that to stop polling early
      // rather than waiting out the full window for something that was never started.
      return res.status(404).json({ status: 'UNKNOWN', error: 'No generation found for that request id.' });
    }

    if (asset.status === 'COMPLETED') {
      return res.json({
        status: 'COMPLETED',
        generation_id: asset.id,
        result_image_url: asset.imageUrl,
      });
    }

    if (asset.status === 'FAILED') {
      // The real reason is logged and kept on the row, never returned. "Image download
      // failed: HTTP 400" or a raw Gemini refusal means nothing to a shopper and describes
      // our internals to anyone who asks -- and this endpoint takes no auth.
      console.error(
        `[GenerationStatus] Reporting FAILED for asset ${asset.id}: ${asset.metadata?.errorMessage || 'unknown'}`
      );
      return res.json({
        status: 'FAILED',
        generation_id: asset.id,
        error: 'Try-on failed.',
      });
    }

    // Still running. imageUrl is deliberately NOT returned here -- until the result is
    // uploaded it still holds the placeholder the row was created with, which is the
    // customer's own photograph. Handing that back as a result is the bug this fixes.
    return res.json({ status: 'PROCESSING', generation_id: asset.id });
  } catch (err) {
    // Logged in full, returned as nothing. This endpoint takes no auth, and err.message here
    // is whatever Prisma or the driver said -- table names, column names, connection
    // details. The caller is told only that the answer is not available.
    console.error('[GenerationStatus] Error:', err);
    res.status(500).json({ status: 'UNKNOWN', error: 'Status unavailable.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Get Single Generation
//    GET /api/tryon/generations/:id
// ─────────────────────────────────────────────────────────────────────────────
router.get('/api/tryon/generations/:id', async (req, res) => {
  try {
    const asset = await prisma.asset.findUnique({
      where: { id: req.params.id },
      include: {
        garment: true,
      },
    });

    if (!asset) {
      return res.status(404).json({ error: 'Generation not found.' });
    }

    const product = await prisma.product.findFirst({ where: { primaryAssetId: asset.id }, select: { title: true, category: true } });

    // Public and unauthenticated (it backs the shareable /tryon/:id link), so it returns only
    // what that page needs. humanImageUrl and customerId used to be here: the person's own
    // photo and who they are, to anyone holding the id.
    const generation = {
      id: asset.id,
      title: product?.title || null,
      vendorId: asset.vendorId,
      garmentId: asset.garmentId,
      mode: asset.metadata?.mode || 'with_garment',
      phase: asset.metadata?.phase || 1,
      // Older B2B looks have no category on the picture, only on their product.
      category: asset.metadata?.category || product?.category || null,
      garmentImageUrl: asset.metadata?.garmentImageUrl || '',
      // Until COMPLETED, imageUrl still holds the placeholder the row was created with -- the
      // customer's own photo (see generation-status above).
      resultImageUrl: asset.status === 'COMPLETED' ? asset.imageUrl : null,
      status: asset.status,
      createdAt: asset.createdAt,
      garment: asset.garment
    };

    res.json(generation);
  } catch (err) {
    console.error('[GetGeneration] Error:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ─── Vendor specific delete generation ───
router.delete('/api/tryon/vendor/generations/:id', authenticateVendor, async (req, res) => {
  try {
    const asset = await prisma.asset.findUnique({
      where: { id: req.params.id },
    });

    if (!asset || asset.vendorId !== req.vendorId) {
      return res.status(404).json({ error: 'Generation not found or unauthorized.' });
    }

    // Resolve foreign key constraint: delete any products that use this asset as their primary image
    await prisma.product.deleteMany({
      where: { primaryAssetId: req.params.id }
    });

    await prisma.asset.delete({
      where: { id: req.params.id },
    });

    res.json({ success: true, message: 'Generation deleted successfully' });
  } catch (err) {
    console.error('[DeleteVendorGeneration] Error:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 6c. Public: Get Vendor Gallery (for customer share link)
//    GET /api/tryon/vendor/:vendorId/gallery
//    Public — no auth needed. Returns all completed Phase 1 drapings.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/api/tryon/vendor/:vendorId/gallery', async (req, res) => {
  try {
    const { vendorId } = req.params;
    
    const masterVendor = await prisma.vendor.findUnique({ where: { email: 'vendor@store.com' } });
    const vendorIds = [];
    if (vendorId === 'demo') {
      if (masterVendor) vendorIds.push(masterVendor.id);
    } else {
      // A shop that does not exist is "not found", not an empty collection -- a mistyped or
      // dead link otherwise looked like a real shop with nothing in it.
      const vendor = await prisma.vendor.findUnique({ where: { id: String(vendorId) }, select: { id: true } });
      if (!vendor) return res.status(404).json({ error: 'Collection not found.' });
      vendorIds.push(vendorId);
    }
    const assets = await prisma.asset.findMany({
      where: {
        vendorId: { in: vendorIds },
        assetType: 'TRYON_RESULT',
        status: { not: 'FAILED' },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    // Filter to ONLY show Phase 1 (Vendor Catalog Drapes)
    // Do not show Phase 2 (Customer Try-on selfies) in the public gallery
    const drapes = assets.filter(a => a.metadata?.phase === 1 || !a.metadata?.phase);
    // Catalogue products name their drape; without this every shop card just said "SAREE".
    const products = await prisma.product.findMany({
      where: { primaryAssetId: { in: drapes.map(a => a.id) } },
      select: { primaryAssetId: true, title: true },
    });
    const titleOf = new Map(products.map(p => [p.primaryAssetId, p.title]));
    const generations = drapes
      .map(a => ({
        id: a.id,
        title: titleOf.get(a.id) || null,
        category: a.metadata?.category || null,
        resultImageUrl: a.imageUrl,
        garmentImageUrl: a.metadata?.garmentImageUrl || '',
        createdAt: a.createdAt,
      }));

    res.json({ vendorId, generations });
  } catch (err) {
    console.error('[VendorPublicGallery] Error:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 6d. Change Background (Gemini Compositing)
//    POST /api/tryon/change-background
// ─────────────────────────────────────────────────────────────────────────────
router.post('/api/tryon/change-background', optionalAuthenticateUser, async (req, res) => {
  const { imageUrl, backgroundId, generationId } = req.body;
  if (!imageUrl || !backgroundId) {
    return res.status(400).json({ error: 'Missing imageUrl or backgroundId' });
  }
  // Only pictures in our own storage (see isOwnStorageUrl).
  if (!require('../storage').isOwnStorageUrl(imageUrl)) {
    return res.status(400).json({ error: 'That picture cannot be edited here.' });
  }

  const { getBackground } = require('../prompts');
  const bg = getBackground(backgroundId);
  if (!bg) {
    return res.status(400).json({ error: `Unknown backgroundId: ${backgroundId}` });
  }

  const startTime = Date.now();
  let ownerVendorId = req.userRole === 'vendor' ? req.vendorId : null;
  let charge = null;
  try {
    const parentAsset = generationId ? await prisma.asset.findUnique({ where: { id: generationId } }) : null;
    if (!ownerVendorId && parentAsset && parentAsset.vendorId) {
      ownerVendorId = parentAsset.vendorId;
    }

    // --- CREDIT LIMIT LOGIC --- (shared; see services/credits)
    charge = await chargeCredit(req, {
      bucket: 'bgChangeCredits',
      outOfCreditsMessage: 'You have used your 10 free background changes. Please Contact Us.'
    });
    if (!charge.ok) {
      const refused = charge;
      charge = null;
      return res.status(refused.status).json(refused.body);
    }
    // --- END CREDIT LIMIT LOGIC ---

    console.log(`[ChangeBackground] Starting for ${generationId || 'unknown'} → ${bg.name}`);
    const t0 = Date.now();
    const { fetchEditSource } = require('../services/cleanCopy');
    const { changeBackgroundWithGemini, finishResult, fetchImageBuffer } = require('../pipeline');
    const { shouldWatermark } = require('../services/watermarkManager');
    // The watermark setting is read while the picture is being made.
    const watermark = shouldWatermark(ownerVendorId);
    watermark.catch(() => {});

    // 1. Source picture -- its clean twin when there is one (services/cleanCopy) -- and the background, at the same time
    const [personBuffer, bgBuffer] = await Promise.all([fetchEditSource(imageUrl), fetchImageBuffer(bg.imageUrl)]);
    const t1 = Date.now();

    // 2. Call pipeline (prompt resolved from prompts.js)
    // Default (2 Dec): the try-on's OWN person is cut out and placed on the scene locally
    // (services/blendComposite), then the AI does a light-only pass (relight, shadows, edges).
    // On a real shopper photo this kept her face -- features, bindi, skin texture -- where the old
    // "AI repaints everything" change re-drew it, and it looked as natural. TRYON_BG_MODE=ai
    // brings back the old single AI call.
    const resultB64 = process.env.TRYON_BG_MODE === 'ai'
      ? await changeBackgroundWithGemini(personBuffer.toString('base64'), bgBuffer.toString('base64'), bg.prompt)
      : await require('../pipeline').harmonizeComposite(
        (await require('../services/blendComposite').compositeOntoScene(personBuffer, bgBuffer, { tone: 0.25 })).toString('base64'),
        bg.prompt);
    const t2 = Date.now();

    // 3. Watermark + upload, and the records written at the same time: the file's name is chosen
    //    first, so its URL is known before the upload ends. If the upload fails the records go.
    const { publicUrlFor } = require('../storage');
    const filePath = `results/background-swaps/${require('uuid').v4()}.jpg`;
    const newImageUrl = publicUrlFor(filePath);
    const writeRecords = async () => {
      if (!parentAsset) return null;
      const created = await prisma.asset.create({
        data: {
          vendorId: parentAsset.vendorId,
          customerId: parentAsset.customerId,
          garmentId: parentAsset.garmentId,
          imageUrl: newImageUrl,
          assetType: 'BG_SWAP_RESULT',
          status: 'COMPLETED',
          metadata: { backgroundId, originalSessionId: parentAsset.metadata?.originalSessionId || generationId }
        }
      });
      await prisma.assetRelation.create({
        data: {
          parentAssetId: generationId,
          childAssetId: created.id,
          action: 'BG_SWAP',
          promptUsed: bg.prompt
        }
      });
      return created;
    };
    const [saved, recorded] = await Promise.allSettled([
      finishResult(resultB64, { folder: 'results/background-swaps', watermark, filePath }),
      writeRecords(),
    ]);
    if (saved.status === 'rejected') {
      if (recorded.status === 'fulfilled' && recorded.value) {
        await prisma.assetRelation.deleteMany({ where: { childAssetId: recorded.value.id } }).catch(() => {});
        await prisma.asset.delete({ where: { id: recorded.value.id } }).catch(() => {});
      }
      throw saved.reason;
    }
    if (recorded.status === 'rejected') throw recorded.reason;
    const newAsset = recorded.value;
    const t3 = Date.now();
    const timings = { inputs: t1 - t0, model: t2 - t1, saveAndRecords: t3 - t2, total: Date.now() - startTime };
    console.log('[ChangeBackground] timings ms', JSON.stringify(timings));

    const latencyMs = Date.now() - startTime;
    reportUsageToGateway(ownerVendorId, 'POST', '/api/tryon/change-background', 200, latencyMs);

    res.json({ success: true, url: newImageUrl, asset_id: newAsset?.id, generation_id: newAsset?.id, timings_ms: timings });
  } catch (err) {
    console.error('[ChangeBackground] Error:', err.message);
    // Refund only if the caller got nothing; see the note in /generate.
    if (res.headersSent) return;
    if (charge) await charge.refund();
    const latencyMs = typeof startTime !== 'undefined' ? Date.now() - startTime : 0;
    reportUsageToGateway(ownerVendorId || null, 'POST', '/api/tryon/change-background', 500, latencyMs);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 6.5 Modify Outfit (Blouse/Neck with Gemini) - INTERNAL UI
//    POST /api/tryon/modify-outfit
// ─────────────────────────────────────────────────────────────────────────────
router.post('/api/tryon/modify-outfit', optionalAuthenticateUser, async (req, res) => {
  const { imageUrl, modificationType, generationId } = req.body;

  if (!imageUrl || !modificationType) {
    return res.status(400).json({ error: 'Missing imageUrl or modificationType' });
  }
  // Only pictures in our own storage (see isOwnStorageUrl).
  if (!require('../storage').isOwnStorageUrl(imageUrl)) {
    return res.status(400).json({ error: 'That picture cannot be edited here.' });
  }

  const { getOutfitModification } = require('../prompts');
  const mod = getOutfitModification(modificationType);
  if (!mod) {
    return res.status(400).json({ error: `Unknown modificationType: ${modificationType}` });
  }

  const startTime = Date.now();
  let ownerVendorId = req.userRole === 'vendor' ? req.vendorId : null;
  let charge = null;
  try {
    const parentAsset = generationId ? await prisma.asset.findUnique({ where: { id: generationId } }) : null;
    if (!ownerVendorId && parentAsset && parentAsset.vendorId) {
      ownerVendorId = parentAsset.vendorId;
    }

    // --- CREDIT LIMIT LOGIC --- (shared; see services/credits)
    charge = await chargeCredit(req, {
      bucket: 'blouseChangeCredits',
      outOfCreditsMessage: 'You have used your 10 free blouse/neck changes. Please Contact Us.'
    });
    if (!charge.ok) {
      const refused = charge;
      charge = null;
      return res.status(refused.status).json(refused.body);
    }
    // --- END CREDIT LIMIT LOGIC ---

    console.log(`[ModifyOutfit] Starting for ${generationId || 'unknown'} → ${mod.name}`);
    const t0 = Date.now();
    const { fetchEditSource } = require('../services/cleanCopy');
    const { modifyOutfitWithGemini, finishResult } = require('../pipeline');
    const { shouldWatermark } = require('../services/watermarkManager');
    // The watermark setting is read while the picture is being made.
    const watermark = shouldWatermark(ownerVendorId);
    watermark.catch(() => {});

    // 1. Source picture -- its clean twin when there is one (services/cleanCopy)
    const personBuffer = await fetchEditSource(imageUrl);
    const t1 = Date.now();

    // 2. Call pipeline (prompt resolved from prompts.js)
    const resultB64 = await modifyOutfitWithGemini(personBuffer.toString('base64'), mod.prompt);
    const t2 = Date.now();

    // 3. Watermark + upload, and the records written at the same time: the file's name is chosen
    //    first, so its URL is known before the upload ends. If the upload fails the records go.
    const { publicUrlFor } = require('../storage');
    const filePath = `results/outfit-edits/${require('uuid').v4()}.jpg`;
    const newImageUrl = publicUrlFor(filePath);
    const writeRecords = async () => {
      if (!parentAsset) return null;
      const created = await prisma.asset.create({
        data: {
          vendorId: parentAsset.vendorId,
          customerId: parentAsset.customerId,
          garmentId: parentAsset.garmentId,
          imageUrl: newImageUrl,
          assetType: 'OUTFIT_MOD_RESULT',
          status: 'COMPLETED',
          metadata: { modificationType, originalSessionId: parentAsset.metadata?.originalSessionId || generationId }
        }
      });
      await prisma.assetRelation.create({
        data: {
          parentAssetId: generationId,
          childAssetId: created.id,
          action: 'OUTFIT_MOD',
          promptUsed: mod.prompt
        }
      });
      return created;
    };
    const [saved, recorded] = await Promise.allSettled([
      finishResult(resultB64, { folder: 'results/outfit-edits', watermark, filePath }),
      writeRecords(),
    ]);
    if (saved.status === 'rejected') {
      if (recorded.status === 'fulfilled' && recorded.value) {
        await prisma.assetRelation.deleteMany({ where: { childAssetId: recorded.value.id } }).catch(() => {});
        await prisma.asset.delete({ where: { id: recorded.value.id } }).catch(() => {});
      }
      throw saved.reason;
    }
    if (recorded.status === 'rejected') throw recorded.reason;
    const newAsset = recorded.value;
    const t3 = Date.now();
    const timings = { inputs: t1 - t0, model: t2 - t1, saveAndRecords: t3 - t2, total: Date.now() - startTime };
    console.log('[ModifyOutfit] timings ms', JSON.stringify(timings));

    const latencyMs = Date.now() - startTime;
    reportUsageToGateway(ownerVendorId, 'POST', '/api/tryon/modify-outfit', 200, latencyMs);

    res.json({ success: true, resultImageUrl: newImageUrl, asset_id: newAsset?.id, generation_id: newAsset?.id, timings_ms: timings });
  } catch (err) {
    console.error('[ModifyOutfit] Error:', err.message);
    // Refund only if the caller got nothing; see the note in /generate.
    if (res.headersSent) return;
    if (charge) await charge.refund();
    const latencyMs = typeof startTime !== 'undefined' ? Date.now() - startTime : 0;
    reportUsageToGateway(ownerVendorId || null, 'POST', '/api/tryon/modify-outfit', 500, latencyMs);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. Proxy Catalog Dresses (Without Garment flow)
//    GET /api/tryon/catalog-dresses
//    Fetches published products from Django catalog service
// ─────────────────────────────────────────────────────────────────────────────
router.get('/api/tryon/catalog-dresses', async (req, res) => {
  const mockDresses = [
    {
      id: 'mock-1',
      name: 'Blue Summer Dress',
      category: 'Dresses',
      fabric: 'Cotton',
      front_view_url: 'https://images.unsplash.com/photo-1572804013309-8c98c41f1484?q=80&w=600&auto=format&fit=crop',
      thumbnail: 'https://images.unsplash.com/photo-1572804013309-8c98c41f1484?q=80&w=200&auto=format&fit=crop',
    },
    {
      id: 'mock-2',
      name: 'Red Evening Gown',
      category: 'Gowns',
      fabric: 'Silk',
      front_view_url: 'https://images.unsplash.com/photo-1566150905458-1bf1fc113f0d?q=80&w=600&auto=format&fit=crop',
      thumbnail: 'https://images.unsplash.com/photo-1566150905458-1bf1fc113f0d?q=80&w=200&auto=format&fit=crop',
    },
    {
      id: 'mock-3',
      name: 'White Casual Shirt',
      category: 'Shirts',
      fabric: 'Linen',
      front_view_url: 'https://images.unsplash.com/photo-1596755094514-f87e32f6b717?q=80&w=600&auto=format&fit=crop',
      thumbnail: 'https://images.unsplash.com/photo-1596755094514-f87e32f6b717?q=80&w=200&auto=format&fit=crop',
    },
  ];

  try {
    const catalogUrl = 'http://localhost:8000/api/catalog/products/';
    const response = await fetch(catalogUrl, { signal: AbortSignal.timeout(3000) });

    if (!response.ok) {
      console.warn(`[Catalog] Django returned ${response.status}. Using mock catalog.`);
      return res.json(mockDresses);
    }

    const products = await response.json();
    if (!products || products.length === 0) {
      console.log('[Catalog] Django returned empty list. Using mock catalog.');
      return res.json(mockDresses);
    }

    // Transform to a simpler format for the frontend SELECT DRESS grid
    const dresses = products.map((p) => ({
      id: p.id,
      name: p.name,
      category: p.category?.name || p.category || 'Uncategorized',
      fabric: p.fabric || '',
      front_view_url:
        p.garment_media?.[0]?.file_url ||
        p.product_media?.[0]?.image_url ||
        p.garmentmedia_set?.[0]?.file_url ||
        p.productmedia_set?.[0]?.image_url ||
        null,
      thumbnail:
        p.garment_media?.[0]?.file_url ||
        p.product_media?.[0]?.image_url ||
        p.garmentmedia_set?.[0]?.file_url ||
        p.productmedia_set?.[0]?.image_url ||
        null,
    }));

    res.json(dresses);
  } catch (err) {
    console.warn('[CatalogDresses] Django unreachable or timeout. Using mock catalog.');
    res.json(mockDresses);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. Default Models
//    GET /api/tryon/default-models
//    Returns the stock human models for the "With Garment" flow
// ─────────────────────────────────────────────────────────────────────────────
router.get('/api/tryon/default-models', (req, res) => {
  res.json([
    {
      name: "Model 1",
      img: "https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/41.jpeg"
    },
    {
      name: "Model 2",
      img: "https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/42.jpeg"
    },
    {
      name: "Model 3",
      img: "https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/43.jpeg"
    },
    {
      name: "Model 4",
      img: "https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/44.jpeg"
    }
  ]);
});

// ═══════════════════════════════════════════════════════════════════════════════
// EXTERNAL API ENDPOINTS (require x-api-key header)
// These are designed for 3rd-party catalogs and external integrations.
// ═══════════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════════
// NEW: SAVE TO LIBRARY ENDPOINT
// ═══════════════════════════════════════════════════════════════════════════════
router.post('/api/tryon/save-to-library', authenticateVendor, async (req, res) => {
  try {
    const { generationId } = req.body;
    if (!generationId) {
      return res.status(400).json({ error: 'generationId is required' });
    }
    
    const asset = await prisma.asset.findUnique({ where: { id: generationId } });
    if (!asset) {
      return res.status(404).json({ error: 'Asset not found' });
    }
    // Any signed-in account could move ANY look into its library by id -- including another
    // shop's published looks (their ids are on the public shop page) and shoppers' try-ons,
    // which carry the shopper's own photo. Only an unclaimed look this vendor made can be saved.
    const madeBy = asset.metadata?.createdByVendorId;
    const takenByOther = asset.vendorId && asset.vendorId !== req.vendorId;
    const shopperTryon = asset.metadata?.phase === 2 || !!asset.metadata?.parentGenerationId;
    if (takenByOther || shopperTryon || (madeBy && madeBy !== req.vendorId)) {
      return res.status(404).json({ error: 'Asset not found' });
    }

    // Save to the vendor's library
    const updated = await prisma.asset.update({
      where: { id: generationId },
      data: { vendorId: req.vendorId }
    });

    res.json({ success: true, message: 'Saved to library', asset: updated });
  } catch (err) {
    console.error('[TryOn] Save to library error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// B2B VENDOR CATALOG ENDPOINTS
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/api/tryon/vendor/profile', authenticateVendor, async (req, res) => {
  try {
    const config = await prisma.clientConfig.findUnique({ where: { vendorId: req.vendorId } });
    if (!config || !config.allowedCategories || config.allowedCategories.length === 0) {
      return res.json({ allowedCategories: ['SAREE', 'LEHANGA', 'ANARKALI', 'SHARARA', 'KURTHI'] });
    }
    res.json({ allowedCategories: config.allowedCategories });
  } catch (err) {
    console.error('[tryon] request failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

router.post('/api/tryon/catalog/generate', authenticateVendor, async (req, res) => {
  const startTime = Date.now();
  try {
    const { garment_image_url, category, dupatta_style_url } = req.body;
    if (!garment_image_url || !category) {
      return res.status(400).json({ error: 'garment_image_url and category are required' });
    }

    const categoryModels = {
      SAREE: [
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/41.jpeg',
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/42.jpeg',
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/43.jpeg',
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/44.jpeg'
      ],
      LEHANGA: [
        {
          default: 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/lehanga/lehanga1_default.png',
          style_1: 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/lehanga/lehanga1_duppat.png',
          style_2: 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/lehanga/lehanga1_default.png'
        },
        {
          default: 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/lehanga/lehanga2_default.png',
          style_1: 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/lehanga/lehanga2_duppat.png',
          style_2: 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/lehanga/lehanga2_default.png'
        },
        {
          default: 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/lehanga/lehanga3_default.png',
          style_1: 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/lehanga/lehanga3_duppa.png',
          style_2: 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/lehanga/lehanga3_default.png'
        },
        {
          default: 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/lehanga/lehanga4_default.png',
          style_1: 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/lehanga/lehanga4_duppata.png',
          style_2: 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/lehanga/lehanga4_default.png'
        }
      ],
      // KURTHI, not KURTIS: the key must match the category the app sends, or the lookup below
      // misses and every kurti is dressed on a saree model.
      KURTHI: [
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/kurti/kurti1.jpg',
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/kurti/kurti2.jpg',
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/kurti/kurti3.jpg',
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/kurti/kurti4.jpg'
      ],
      ANARKALI: [
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/anarkali/ChatGPT%20Image%20Aug%2020,%202026,%2005_55_11%20PM.png',
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/anarkali/ChatGPT%20Image%20Aug%2020,%202026,%2005_55_23%20PM.png',
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/anarkali/ChatGPT%20Image%20Aug%2020,%202026,%2005_55_52%20PM.png',
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/anarkali/ChatGPT%20Image%20Aug%2020,%202026,%2005_56_15%20PM.png'
      ],
      SHARARA: [
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/sharara/shrara1.jpg',
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/sharara/shrara2.jpg',
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/sharara/shrara3.jpg',
        'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/default%20models/sharara/sharara4.jpg'
      ]
    };

    const modelsForCategory = categoryModels[category.toUpperCase()] || categoryModels.SAREE;
    const selectedBaseModelObj = modelsForCategory[Math.floor(Math.random() * modelsForCategory.length)];
    
    let human_image_url = selectedBaseModelObj;
    // Smart Model Switch Logic for Lehenga Dupatta Styles
    if (typeof selectedBaseModelObj === 'object' && selectedBaseModelObj !== null) {
      if (dupatta_style_url === 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/lehanga_duppatta1.jpg') {
        human_image_url = selectedBaseModelObj.style_1;
      } else if (dupatta_style_url === 'https://gsriztjnocjwgqkaxhhz.supabase.co/storage/v1/object/public/tryon-fits/lehangaduppatta2.jpg') {
        human_image_url = selectedBaseModelObj.style_2;
      } else {
        human_image_url = selectedBaseModelObj.default;
      }
    }

    let parsedGarmentUrl = garment_image_url;
    try {
      if (garment_image_url.startsWith('{')) parsedGarmentUrl = JSON.parse(garment_image_url);
    } catch (e) {}

    // Category and dupatta style are kept so a shopper's later try-on of this look can inherit them.
    const asset = await prisma.asset.create({
      data: {
        vendorId: req.vendorId, assetType: 'TRYON_RESULT', status: 'PROCESSING', imageUrl: '',
        metadata: { category, ...(getDupattaStyleId(dupatta_style_url) ? { dupattaStyleUrl: dupatta_style_url } : {}) },
      }
    });

    // Charged like a workspace drape (unlimited accounts pass free). It used to be free to any
    // signed-in account -- including a merchant account anyone can register -- so unlimited AI.
    const charge = await chargeCredit(req, { bucket: 'drapeCredits', outOfCreditsMessage: 'You have used your 10 free drapes. Please Contact Us.' });
    if (!charge.ok) {
      await prisma.asset.delete({ where: { id: asset.id } }).catch(() => {});
      return res.status(charge.status).json(charge.body);
    }

    try {
      const result = await runTryOn(parsedGarmentUrl, human_image_url, category, 'results/catalog-preview', false, false, req.vendorId, dupatta_style_url);
      await prisma.asset.update({
        where: { id: asset.id },
        data: { imageUrl: result.resultImageUrl, status: 'COMPLETED' }
      });
      
      const latencyMs = Date.now() - startTime;
      reportUsageToGateway(req.vendorId, 'POST', '/api/tryon/catalog/generate', 200, latencyMs);
      
      res.json({ success: true, result_image_url: result.resultImageUrl, generation_id: asset.id });
    } catch (pipelineErr) {
      await prisma.asset.update({ where: { id: asset.id }, data: { status: 'FAILED' } });
      await charge.refund();
      throw pipelineErr;
    }
  } catch (err) {
    const latencyMs = Date.now() - startTime;
    reportUsageToGateway(req.vendorId, 'POST', '/api/tryon/catalog/generate', 500, latencyMs);
    console.error('[tryon] request failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

router.post('/api/tryon/catalog/save', authenticateVendor, async (req, res) => {
  try {
    const { generation_id, title, description, sku, category } = req.body;
    if (!generation_id || !title || !category) {
      return res.status(400).json({ error: 'generation_id, title, and category are required' });
    }

    const asset = await prisma.asset.findUnique({ where: { id: generation_id } });
    // Only a look this account made (catalog/generate stamps vendorId). Without this, saving
    // another shop's look and then deleting the product deleted THEIR look and its try-ons.
    if (!asset || asset.status !== 'COMPLETED' || asset.vendorId !== req.vendorId) {
      return res.status(400).json({ error: 'Invalid or incomplete generation asset' });
    }

    const product = await prisma.product.create({
      data: {
        vendorId: req.vendorId,
        title,
        description,
        sku,
        category,
        primaryAssetId: asset.id
      }
    });

    res.json({ success: true, product });
  } catch (err) {
    console.error('[tryon] request failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

router.post('/api/tryon/catalog/discard', authenticateVendor, async (req, res) => {
  try {
    const { generation_id } = req.body;
    if (!generation_id) {
      return res.status(400).json({ error: 'generation_id is required' });
    }

    const asset = await prisma.asset.findUnique({ where: { id: generation_id } });
    if (!asset || asset.vendorId !== req.vendorId) {
      return res.status(403).json({ error: 'Unauthorized or asset not found' });
    }

    // Delete from database (storage cleanup script handles orphaned files later)
    await prisma.asset.delete({ where: { id: generation_id } });

    res.json({ success: true, message: 'Asset discarded successfully' });
  } catch (err) {
    console.error('[tryon] request failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

router.get('/api/tryon/catalog/products', authenticateVendor, async (req, res) => {
  try {
    const products = await prisma.product.findMany({
      where: { vendorId: req.vendorId },
      include: { primaryAsset: true },
      orderBy: { createdAt: 'desc' }
    });
    res.json(products);
  } catch (err) {
    console.error('[tryon] request failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

router.delete('/api/tryon/catalog/products/:id', authenticateVendor, async (req, res) => {
  try {
    const productId = req.params.id;
    
    // 1. Verify ownership
    const product = await prisma.product.findUnique({
      where: { id: productId }
    });

    if (!product || product.vendorId !== req.vendorId) {
      return res.status(403).json({ error: 'Unauthorized or product not found' });
    }

    const primaryAssetId = product.primaryAssetId;

    if (primaryAssetId) {
      // Find 1st-level child assets (e.g., Try-On generations)
      const childRelations = await prisma.assetRelation.findMany({
        where: { parentAssetId: primaryAssetId }
      });
      const childAssetIds = childRelations.map(r => r.childAssetId);

      // Find 2nd-level child assets (e.g., Background swaps of Try-Ons)
      let grandChildAssetIds = [];
      if (childAssetIds.length > 0) {
         const grandChildRelations = await prisma.assetRelation.findMany({
           where: { parentAssetId: { in: childAssetIds } }
         });
         grandChildAssetIds = grandChildRelations.map(r => r.childAssetId);
      }

      // 3. Delete Product first because Asset has onDelete: Restrict
      await prisma.product.delete({ where: { id: productId } });

      // 4. Delete all child assets (cascades AssetRelations)
      const allChildIds = [...childAssetIds, ...grandChildAssetIds];
      if (allChildIds.length > 0) {
        await prisma.asset.deleteMany({
          where: { id: { in: allChildIds } }
        });
      }
      
      // 5. Delete Primary Asset
      await prisma.asset.delete({ where: { id: primaryAssetId } });
    } else {
      await prisma.product.delete({ where: { id: productId } });
    }

    res.json({ success: true, message: 'Product and associated assets deleted successfully' });
  } catch (err) {
    console.error('[tryon] request failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

module.exports = router;
