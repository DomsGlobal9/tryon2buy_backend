const express = require('express');
const rateLimit = require('express-rate-limit');
const supabase = require('../supabaseClient');
const { BUCKET } = require('../storage');

/**
 * The shop-floor kiosk's "Delete my photos now" (Dec 2026).
 *
 * A kiosk shopper's photo is uploaded once, anonymously, to human-images/ (POST /api/tryon/upload),
 * then every pick is made from it. When they tap "Delete my photos now" -- or the kiosk resets
 * for the next person -- the page asks for that upload to be removed here.
 *
 * Only the photo they uploaded: human-images/<uuid>.jpg in our own bucket. Try-on RESULTS are
 * not touched; they belong to the shop's records in Inventory. A uuid file name is unguessable,
 * so knowing the URL is the same proof the upload itself handed back.
 */
const router = express.Router();

const forgetLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a moment.' },
});

const UUID_JPG = /^human-images\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/i;

/** The object path inside our bucket, or null for anything that is not one of our selfie uploads. */
function selfiePath(url) {
  try {
    const marker = `/storage/v1/object/public/${BUCKET}/`;
    const u = new URL(String(url));
    const at = u.pathname.indexOf(marker);
    if (at < 0) return null;
    const path = decodeURIComponent(u.pathname.slice(at + marker.length));
    return UUID_JPG.test(path) ? path : null;
  } catch {
    return null;
  }
}

router.post('/api/kiosk/forget', forgetLimiter, async (req, res) => {
  const urls = Array.isArray(req.body?.urls) ? req.body.urls.slice(0, 5) : [];
  const paths = [...new Set(urls.map(selfiePath).filter(Boolean))];
  if (!paths.length) return res.json({ removed: 0 });
  try {
    const { data, error } = await supabase.storage.from(BUCKET).remove(paths);
    if (error) throw error;
    res.json({ removed: Array.isArray(data) ? data.length : 0 });
  } catch (err) {
    console.error('[kiosk] forget failed:', err.message);
    res.status(500).json({ error: 'Could not remove the photo just now.' });
  }
});

module.exports = router;
module.exports.selfiePath = selfiePath;
