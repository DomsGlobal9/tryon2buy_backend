const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const supabase = require('../supabaseClient');
const prisma = require('../lib/prisma');
const { BUCKET } = require('../storage');
const { authenticateVendor, JWT_SECRET } = require('../middleware/auth');

/**
 * The shop-floor kiosk (Dec 2026).
 *
 * 1. Access. A B2B client sets, in their signed-in portal, which Inventory shop their kiosk shows and
 *    a 6-digit staff PIN (bcrypt here, never stored plain). Staff open /kiosk on the big screen and
 *    type the shop code and PIN; this checks it and hands back a kiosk token.
 *
 *    The kiosk token is signed with its OWN key, derived from JWT_SECRET, so no vendor, customer or
 *    guest route can ever accept it (their jwt.verify fails on the signature), and it can only open
 *    the routes below that ask for it. It names the shop and carries the row's token version:
 *    changing the PIN, changing the shop or "Sign out all kiosks" bumps the version, and every kiosk
 *    holding an older token is out at its next check.
 *
 *    Five wrong PINs lock that shop's kiosk sign-in for 10 minutes.
 *
 * 2. "Delete my photos now": removes a shopper's own uploaded selfie (human-images/<uuid>.jpg only).
 */
const router = express.Router();

const KIOSK_SECRET = crypto.createHmac('sha256', String(JWT_SECRET)).update('tryon2buy-kiosk-token-v1').digest('hex');
const KIOSK_AUDIENCE = 'tryon2buy-kiosk';
const TOKEN_HOURS = 12;
const MAX_TRIES = 5;
const LOCK_MINUTES = 10;
const SHOP_CODE = /^[a-z0-9][a-z0-9_-]{1,63}$/i;
const PIN = /^\d{6}$/;

const tooMany = (message) => ({ windowMs: 10 * 60 * 1000, standardHeaders: true, legacyHeaders: false, message: { error: 'RATE', message } });
const signInLimiter = rateLimit({ ...tooMany('Too many tries from this screen. Wait a few minutes.'), max: 30 });
const lookupLimiter = rateLimit({ ...tooMany('Too many requests. Please wait a moment.'), max: 60 });
const forgetLimiter = rateLimit({ ...tooMany('Too many requests. Please wait a moment.'), max: 60 });

const shopView = (row) => ({ code: row.shopCode, slug: row.shopSlug || row.shopCode });

function issue(row) {
  const token = jwt.sign({ k: 'kiosk', a: row.id, shop: row.shopCode, v: row.tokenVersion }, KIOSK_SECRET, { audience: KIOSK_AUDIENCE, expiresIn: `${TOKEN_HOURS}h` });
  return { token, expiresAt: new Date(Date.now() + TOKEN_HOURS * 3600 * 1000).toISOString(), shop: shopView(row) };
}

/** A kiosk token from the Authorization header, still current, or a 401 the screen understands. */
async function requireKiosk(req, res, next) {
  const raw = (req.headers.authorization || '').replace(/^Bearer /, '');
  let claims;
  try { claims = jwt.verify(raw, KIOSK_SECRET, { audience: KIOSK_AUDIENCE }); } catch (e) {
    return res.status(401).json({ error: e && e.name === 'TokenExpiredError' ? 'KIOSK_EXPIRED' : 'KIOSK_SIGNED_OUT' });
  }
  if (claims.k !== 'kiosk') return res.status(401).json({ error: 'KIOSK_SIGNED_OUT' });
  const row = await prisma.kioskAccess.findUnique({ where: { id: claims.a } }).catch(() => null);
  if (!row || row.tokenVersion !== claims.v || row.shopCode !== claims.shop) return res.status(401).json({ error: 'KIOSK_SIGNED_OUT' });
  req.kiosk = row;
  next();
}

/**
 * The one place a PIN is checked: the lock first, then bcrypt, counting failures on the row.
 * Resolves to { ok } or { status, body } to send.
 */
async function checkPin(row, pin) {
  const now = new Date();
  if (row.lockedUntil && row.lockedUntil > now) {
    const mins = Math.ceil((row.lockedUntil - now) / 60000);
    return { status: 423, body: { error: 'LOCKED', message: `Too many wrong PINs. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`, retryAfter: row.lockedUntil.toISOString() } };
  }
  const good = typeof pin === 'string' && PIN.test(pin) && await bcrypt.compare(pin, row.pinHash);
  if (good) {
    if (row.failedCount || row.lockedUntil) await prisma.kioskAccess.update({ where: { id: row.id }, data: { failedCount: 0, lockedUntil: null } });
    return { ok: true };
  }
  const failed = row.failedCount + 1;
  if (failed >= MAX_TRIES) {
    const until = new Date(now.getTime() + LOCK_MINUTES * 60000);
    await prisma.kioskAccess.update({ where: { id: row.id }, data: { failedCount: 0, lockedUntil: until } });
    return { status: 423, body: { error: 'LOCKED', message: `Too many wrong PINs. Try again in ${LOCK_MINUTES} minutes.`, retryAfter: until.toISOString() } };
  }
  await prisma.kioskAccess.update({ where: { id: row.id }, data: { failedCount: failed, lockedUntil: null } });
  const left = MAX_TRIES - failed;
  return { status: 401, body: { error: 'WRONG_PIN', message: `That PIN is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.`, triesLeft: left } };
}

/* ───────────── The client's portal (signed in) ───────────── */

async function b2bOnly(req, res, next) {
  const v = await prisma.vendor.findUnique({ where: { id: req.vendorId }, select: { role: true } }).catch(() => null);
  if (!v || v.role !== 'b2b_client') return res.status(403).json({ error: 'The shop kiosk is part of the B2B client portal.' });
  next();
}

router.get('/api/kiosk/settings', authenticateVendor, b2bOnly, async (req, res) => {
  const row = await prisma.kioskAccess.findUnique({ where: { vendorId: req.vendorId } });
  if (!row) return res.json({ configured: false });
  res.json({ configured: true, shopCode: row.shopCode, shopSlug: row.shopSlug, updatedAt: row.updatedAt, locked: !!(row.lockedUntil && row.lockedUntil > new Date()) });
});

router.put('/api/kiosk/settings', authenticateVendor, b2bOnly, async (req, res) => {
  try {
    const shopCode = String(req.body?.shopCode ?? '').trim();
    const shopSlugIn = String(req.body?.shopSlug ?? '').trim();
    const pin = req.body?.pin === undefined || req.body?.pin === null || req.body?.pin === '' ? null : String(req.body.pin);
    if (!SHOP_CODE.test(shopCode)) return res.status(400).json({ error: 'Enter your shop code from Scaleezy Inventory (letters, numbers, - or _).' });
    if (shopSlugIn && !SHOP_CODE.test(shopSlugIn)) return res.status(400).json({ error: 'The online shop name can only have letters, numbers, - or _.' });
    if (pin !== null && !PIN.test(pin)) return res.status(400).json({ error: 'The PIN must be 6 digits.' });

    const mine = await prisma.kioskAccess.findUnique({ where: { vendorId: req.vendorId } });
    const taken = await prisma.kioskAccess.findUnique({ where: { shopCode } });
    if (taken && taken.vendorId !== req.vendorId) return res.status(409).json({ error: 'That shop code is already linked to another account. Contact TryOn2Buy support.' });
    if (!mine && pin === null) return res.status(400).json({ error: 'Choose a 6-digit PIN for your kiosk.' });

    const shopSlug = shopSlugIn && shopSlugIn !== shopCode ? shopSlugIn : null;
    const data = { shopCode, shopSlug };
    // A new PIN or a different shop signs every open kiosk out; a new PIN also clears any lock.
    const bump = !mine || pin !== null || mine.shopCode !== shopCode;
    if (pin !== null) Object.assign(data, { pinHash: await bcrypt.hash(pin, 10), failedCount: 0, lockedUntil: null });
    const row = mine
      ? await prisma.kioskAccess.update({ where: { id: mine.id }, data: { ...data, ...(bump ? { tokenVersion: { increment: 1 } } : {}) } })
      : await prisma.kioskAccess.create({ data: { vendorId: req.vendorId, ...data } });
    res.json({ configured: true, shopCode: row.shopCode, shopSlug: row.shopSlug, updatedAt: row.updatedAt, signedOutKiosks: !!mine && bump });
  } catch (err) {
    console.error('[kiosk] settings failed:', err.message);
    res.status(500).json({ error: 'Could not save the kiosk settings. Please try again.' });
  }
});

router.post('/api/kiosk/signout-all', authenticateVendor, b2bOnly, async (req, res) => {
  const row = await prisma.kioskAccess.findUnique({ where: { vendorId: req.vendorId } });
  if (!row) return res.status(404).json({ error: 'No kiosk is set up yet.' });
  await prisma.kioskAccess.update({ where: { id: row.id }, data: { tokenVersion: { increment: 1 } } });
  res.json({ ok: true });
});

/* ───────────── The kiosk screen ───────────── */

/** Is there a kiosk for this shop code? Only that, so the screen can say "check the code" early. */
router.get('/api/kiosk/shop/:code', lookupLimiter, async (req, res) => {
  const code = String(req.params.code || '').trim();
  const row = SHOP_CODE.test(code) ? await prisma.kioskAccess.findUnique({ where: { shopCode: code } }).catch(() => null) : null;
  if (!row) return res.status(404).json({ error: 'NO_KIOSK', message: 'No kiosk is set up for that shop code. Check the code in your TryOn2Buy portal.' });
  res.json({ shop: shopView(row) });
});

router.post('/api/kiosk/session', signInLimiter, async (req, res) => {
  try {
    const code = String(req.body?.shopCode ?? '').trim();
    const row = SHOP_CODE.test(code) ? await prisma.kioskAccess.findUnique({ where: { shopCode: code } }) : null;
    if (!row) return res.status(404).json({ error: 'NO_KIOSK', message: 'No kiosk is set up for that shop code. Check the code in your TryOn2Buy portal.' });
    const verdict = await checkPin(row, req.body?.pin);
    if (!verdict.ok) return res.status(verdict.status).json(verdict.body);
    res.json(issue(row));
  } catch (err) {
    console.error('[kiosk] sign-in failed:', err.message);
    res.status(500).json({ error: 'SERVER', message: 'Could not check the PIN just now. Please try again.' });
  }
});

/** Still signed in? Asked every few minutes and on wake, so a sign-out from the portal lands quickly. */
router.get('/api/kiosk/me', requireKiosk, (req, res) => res.json({ shop: shopView(req.kiosk) }));

/** A fresh 12-hour token while the kiosk is in use. */
router.post('/api/kiosk/renew', requireKiosk, (req, res) => res.json(issue(req.kiosk)));

/** The staff menu: the PIN again, counted toward the same lock. */
router.post('/api/kiosk/check-pin', signInLimiter, requireKiosk, async (req, res) => {
  const fresh = await prisma.kioskAccess.findUnique({ where: { id: req.kiosk.id } });
  const verdict = await checkPin(fresh, req.body?.pin);
  if (!verdict.ok) return res.status(verdict.status).json(verdict.body);
  res.json({ ok: true });
});

/* ───────────── Delete my photos now ───────────── */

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
