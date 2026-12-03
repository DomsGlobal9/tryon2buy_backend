const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const supabase = require('../supabaseClient');
const prisma = require('../lib/prisma');
const { BUCKET } = require('../storage');
const { authenticateVendor, JWT_SECRET } = require('../middleware/auth');
const door = require('../services/inventoryDoor');
const { runTryOn } = require('../pipeline');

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
const LINK_AUDIENCE = 'tryon2buy-kiosk-link';
const LINK_MINUTES = 15;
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

/** Inventory's answer, whether it wraps it in { data } or not. */
const unwrap = (b) => (b && typeof b === 'object' && b.data && typeof b.data === 'object' ? b.data : b) || {};

/**
 * The owner came from Inventory's "Shop-floor kiosk" button with ?link=<one-time token>. Inventory says
 * which shop it is (and burns the token). We hand back a short proof, bound to THIS TryOn2Buy account,
 * that the settings save below requires: a shop code is never taken from what someone typed.
 */
router.post('/api/kiosk/link', authenticateVendor, b2bOnly, async (req, res) => {
  const token = String(req.body?.link ?? '').trim();
  if (!token || token.length > 512) return res.status(400).json({ error: 'That kiosk link is not complete. Open it again from Scaleezy Inventory.' });
  const r = await door.call('/tryon/kiosk-link/verify', { method: 'POST', body: { token } });
  if (r.status === 0) return res.status(503).json({ error: 'Scaleezy Inventory could not be reached. Please try again in a minute.' });
  if (r.status === 410) return res.status(410).json({ error: 'This link was already used. Open a fresh one from Scaleezy Inventory.' });
  if (r.status === 404) return res.status(404).json({ error: 'This link has expired. Open a fresh one from Scaleezy Inventory (it lasts 10 minutes).' });
  if (r.status === 403) return res.status(403).json({ error: 'The shop-floor kiosk is not switched on for this shop yet. Ask Scaleezy to switch it on.' });
  if (r.status !== 200) return res.status(502).json({ error: 'Scaleezy Inventory could not check the link. Please try again.' });
  const d = unwrap(r.body);
  const clientId = String(d.clientId || '');
  if (!SHOP_CODE.test(clientId)) return res.status(502).json({ error: 'Scaleezy Inventory gave an answer we could not read. Please try again.' });
  const shop = { code: clientId, slug: d.slug && SHOP_CODE.test(String(d.slug)) ? String(d.slug) : null, name: d.shopName || null, linkedBy: d.linkedBy?.name || null };
  const taken = await prisma.kioskAccess.findUnique({ where: { shopCode: clientId } });
  if (taken && taken.vendorId !== req.vendorId) return res.status(409).json({ error: 'This shop is already linked to another TryOn2Buy account. Contact TryOn2Buy support.' });
  const linkProof = jwt.sign({ k: 'kiosk-link', vendorId: req.vendorId, shop, t: token }, KIOSK_SECRET, { audience: LINK_AUDIENCE, expiresIn: `${LINK_MINUTES}m` });
  res.json({ linkProof, shop });
});

router.get('/api/kiosk/settings', authenticateVendor, b2bOnly, async (req, res) => {
  const row = await prisma.kioskAccess.findUnique({ where: { vendorId: req.vendorId } });
  if (!row) return res.json({ configured: false });
  res.json({ configured: true, shopCode: row.shopCode, shopSlug: row.shopSlug, updatedAt: row.updatedAt, locked: !!(row.lockedUntil && row.lockedUntil > new Date()) });
});

router.put('/api/kiosk/settings', authenticateVendor, b2bOnly, async (req, res) => {
  try {
    const pin = req.body?.pin === undefined || req.body?.pin === null || req.body?.pin === '' ? null : String(req.body.pin);
    if (pin !== null && !PIN.test(pin)) return res.status(400).json({ error: 'The PIN must be 6 digits.' });

    let linked = null;
    if (req.body?.linkProof) {
      try {
        const c = jwt.verify(String(req.body.linkProof), KIOSK_SECRET, { audience: LINK_AUDIENCE });
        if (c.k !== 'kiosk-link' || c.vendorId !== req.vendorId || !SHOP_CODE.test(c.shop?.code || '')) throw new Error('bad');
        linked = { ...c.shop, token: c.t };
      } catch {
        return res.status(400).json({ error: 'The link from Scaleezy Inventory has run out. Open the kiosk button there again.' });
      }
    }

    const mine = await prisma.kioskAccess.findUnique({ where: { vendorId: req.vendorId } });
    if (!mine && !linked) return res.status(400).json({ error: 'Open this page from Scaleezy Inventory first: Settings, APIs & Services, Try-On, Shop-floor kiosk.' });
    if (!mine && pin === null) return res.status(400).json({ error: 'Choose a 6-digit PIN for your kiosk.' });
    if (linked) {
      const taken = await prisma.kioskAccess.findUnique({ where: { shopCode: linked.code } });
      if (taken && taken.vendorId !== req.vendorId) return res.status(409).json({ error: 'This shop is already linked to another TryOn2Buy account. Contact TryOn2Buy support.' });
    }

    // Every check has passed: only now tell Inventory the link took (sets its linkedAt/linkedBy and opens
    // the door for this shop). Retry-safe there; if it fails, nothing is saved here either.
    if (linked) {
      const ok = await door.call('/tryon/kiosk-link/confirm', { method: 'POST', body: { token: linked.token } });
      if (ok.status === 410) return res.status(410).json({ error: 'The link from Scaleezy Inventory has run out. Open the kiosk button there again.' });
      if (ok.status === 403) return res.status(403).json({ error: 'The shop-floor kiosk is not switched on for this shop yet. Ask Scaleezy to switch it on.' });
      if (ok.status !== 200 || unwrap(ok.body).clientId !== linked.code) return res.status(502).json({ error: 'Scaleezy Inventory could not confirm the link. Please try again.' });
    }

    const data = {};
    if (linked) Object.assign(data, { shopCode: linked.code, shopSlug: linked.slug && linked.slug !== linked.code ? linked.slug : null });
    // A new PIN or a different shop signs every open kiosk out; a new PIN also clears any lock.
    const bump = !mine || pin !== null || (linked && mine.shopCode !== linked.code);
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

/**
 * Has the shop's list changed? Inventory answers cheaply with a version string that changes at once
 * for any new or changed piece, colour, stock, price, photo or filter value. The screen asks every
 * few seconds while idle and reloads its list only when the version moves.
 */
router.get('/api/kiosk/catalogue/version', requireKiosk, async (req, res) => {
  const r = await door.call('/tryon/catalogue/version', { clientId: req.kiosk.shopCode });
  if (r.status !== 200) return res.status(r.status === 0 ? 503 : 502).json({ error: 'UPSTREAM' });
  res.set('Cache-Control', 'no-store').json({ version: unwrap(r.body).version || null });
});

/** The shop's try-on-able pieces, from Inventory's door, for the signed-in kiosk's shop only. */
router.get('/api/kiosk/catalogue', requireKiosk, async (req, res) => {
  const q = req.query || {};
  // Every filter Inventory offers (its facets) passes through by name, so a filter added in
  // Inventory works here without a change. Plain short keys and values only.
  const query = { page: q.page, pageSize: Math.min(Number(q.pageSize) || 24, 48) };
  for (const [k, v] of Object.entries(q)) {
    if (k === 'page' || k === 'pageSize' || !/^[a-zA-Z]{2,24}$/.test(k)) continue;
    if (typeof v === 'string' && v.length <= 200) query[k] = v;
  }
  const r = await door.call('/tryon/catalogue', { clientId: req.kiosk.shopCode, query });
  if (r.status === 400) return res.status(400).json({ error: 'BAD_FILTER', message: 'That filter did not work. Please choose again.' });
  if (r.status === 0) return res.status(503).json({ error: 'OFFLINE', message: 'The shop list could not be reached. Trying again shortly.' });
  if (r.status === 403) return res.status(403).json({ error: 'KIOSK_OFF', message: 'The kiosk is switched off for this shop. Please ask the staff.' });
  if (r.status !== 200) return res.status(502).json({ error: 'UPSTREAM', message: 'The shop list could not be loaded. Please ask the staff.' });
  res.json(unwrap(r.body));
});

/* ── Try-ons: made by OUR pipeline; Inventory only checks and counts the shop's monthly allowance ── */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CATEGORIES = new Set(['SAREE', 'LEHANGA', 'ANARKALI', 'SHARARA', 'KURTHI']);
const RESULT_HOURS = 24;
// requestId -> { shop, status: 'working'|'done'|'failed', url?, message?, at }. Lets a kiosk that dropped
// offline collect a finished look, and makes a repeated request (same requestId) never run twice.
const jobs = new Map();
setInterval(() => {
  const cutoff = Date.now() - RESULT_HOURS * 3600_000;
  for (const [k, v] of jobs) if (v.at < cutoff) jobs.delete(k);
}, 30 * 60_000).unref();

const perShop = rateLimit({
  windowMs: 10 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `kiosk:${req.kiosk?.shopCode}`,
  message: { error: 'BUSY', message: 'This screen is very busy. Please wait a minute and try again.' },
});

/** One look from the shop's catalogue entry (taken from Inventory again, never from the screen). */
async function findGarment(shopCode, productCode, variant) {
  for (let page = 1; page <= 10; page++) {
    const r = await door.call('/tryon/catalogue', { clientId: shopCode, query: { page, pageSize: 48 } });
    if (r.status !== 200) return { status: r.status };
    const d = unwrap(r.body);
    const item = (d.items || []).find(i => i.productCode === productCode);
    if (item) {
      const colour = (item.colours || []).find(c => !variant || c.variantCode === variant) || null;
      return { item, colour };
    }
    if ((d.page || page) * (d.pageSize || 48) >= (d.total || 0)) break;
  }
  return { item: null };
}

/**
 * "Try your own garment" (Dec 2026): the shopper holds up a garment that is not on the rail. Its photo
 * is uploaded exactly like the shopper's selfie (human-images/<uuid>.jpg), so it is deleted with it
 * ("Delete my photos now", walk-away, the 24-hour clean-up) and never reaches the shop's catalogue.
 * Inventory switches it on per shop and counts it once per requestId as kind "own".
 */
async function ownGarment(req, res, { shop, requestId, humanImageUrl }) {
  const garmentUrl = String(req.body?.garmentImageUrl || '');
  const asked = String(req.body?.category || 'SAREE').toUpperCase();
  const category = CATEGORIES.has(asked) ? asked : 'SAREE';
  if (!selfiePath(humanImageUrl)) return res.status(400).json({ error: 'BAD_PHOTO', message: 'Please take the photo again.' });
  if (!selfiePath(garmentUrl) || garmentUrl === humanImageUrl) return res.status(400).json({ error: 'BAD_GARMENT', message: 'Please photograph the garment again.' });

  const seen = jobs.get(requestId);
  if (seen) {
    if (seen.shop !== shop) return res.status(404).json({ error: 'NOT_FOUND' });
    if (seen.status === 'done') return res.json({ requestId, resultImageUrl: seen.url });
    if (seen.status === 'working') return res.status(202).json({ requestId, working: true });
  }

  const check = await door.call('/tryon/usage/check', { method: 'POST', clientId: shop, body: { kind: 'own' } });
  if (check.status === 0) return res.status(503).json({ error: 'OFFLINE', message: 'The shop could not be reached. Trying again shortly.' });
  if (check.status === 403 && check.body?.error === 'LIMIT') return res.status(429).json({ error: 'RESTING', message: 'Try-ons are resting for now. Please ask the staff.' });
  if (check.status === 403 && check.body?.error === 'OWN_OFF') return res.status(403).json({ error: 'OWN_OFF', message: 'Trying your own garment is switched off here. Please ask the staff.' });
  if (check.status === 403) return res.status(403).json({ error: 'KIOSK_OFF', message: 'The kiosk is switched off for this shop. Please ask the staff.' });
  if (check.status !== 200) return res.status(502).json({ error: 'UPSTREAM', message: 'That did not work. Please try again.' });

  jobs.set(requestId, { shop, status: 'working', at: Date.now() });
  try {
    const result = await runTryOn(garmentUrl, humanImageUrl, category, 'results/kiosk', false, true, req.kiosk.vendorId, null);
    if (!result?.resultImageUrl) throw new Error('no result');
    jobs.set(requestId, { shop, status: 'done', url: result.resultImageUrl, at: Date.now() });
    door.call('/tryon/usage', { method: 'POST', clientId: shop, body: { requestId, kind: 'own' } })
      .then(r => { if (r.status !== 200) console.error('[kiosk] own-garment usage not recorded', requestId, r.status); });
    res.json({ requestId, resultImageUrl: result.resultImageUrl });
  } catch (err) {
    console.error('[kiosk] own-garment try-on failed:', err.message);
    jobs.delete(requestId);
    if (/download failed/i.test(err.message) && /HTTP 4\d\d/.test(err.message)) {
      return res.status(400).json({ error: 'BAD_PHOTO', message: 'Please take the photos again.' });
    }
    res.status(500).json({ error: 'FAILED', message: 'That one did not work. Tap to try it again.' });
  }
}

router.post('/api/kiosk/generate', requireKiosk, perShop, async (req, res) => {
  const shop = req.kiosk.shopCode;
  const requestId = String(req.body?.requestId || '');
  const productCode = String(req.body?.productCode || '').trim();
  const variant = req.body?.variant ? String(req.body.variant) : null;
  const humanImageUrl = String(req.body?.humanImageUrl || '');
  if (!UUID.test(requestId)) return res.status(400).json({ error: 'BAD', message: 'Please try that again.' });
  if (req.body?.kind === 'own') return ownGarment(req, res, { shop, requestId, humanImageUrl });
  if (!productCode) return res.status(400).json({ error: 'BAD', message: 'Choose a piece first.' });
  if (!selfiePath(humanImageUrl)) return res.status(400).json({ error: 'BAD_PHOTO', message: 'Please take the photo again.' });

  const seen = jobs.get(requestId);
  if (seen) {
    if (seen.shop !== shop) return res.status(404).json({ error: 'NOT_FOUND' });
    if (seen.status === 'done') return res.json({ requestId, resultImageUrl: seen.url });
    if (seen.status === 'working') return res.status(202).json({ requestId, working: true });
  }

  // 1. The shop's allowance in Inventory, before any AI is spent.
  const check = await door.call('/tryon/usage/check', { method: 'POST', clientId: shop, body: {} });
  if (check.status === 0) return res.status(503).json({ error: 'OFFLINE', message: 'The shop could not be reached. Trying again shortly.' });
  if (check.status === 403 && check.body?.error === 'LIMIT') return res.status(429).json({ error: 'RESTING', message: 'Try-ons are resting for now. Please ask the staff.' });
  if (check.status === 403) return res.status(403).json({ error: 'KIOSK_OFF', message: 'The kiosk is switched off for this shop. Please ask the staff.' });
  if (check.status !== 200) return res.status(502).json({ error: 'UPSTREAM', message: 'That did not work. Please try again.' });

  // 2. The garment, exactly as Inventory's own fitting room would try it on.
  const g = await findGarment(shop, productCode, variant);
  if (g.status === 0) return res.status(503).json({ error: 'OFFLINE', message: 'The shop could not be reached. Trying again shortly.' });
  if (!g.item || !g.colour) return res.status(404).json({ error: 'GONE', message: 'That piece is not available any more.' });
  const garment = g.colour.garment || {};
  const front = garment.front || g.colour.photo;
  const category = CATEGORIES.has(String(garment.category || '').toUpperCase()) ? String(garment.category).toUpperCase() : undefined;
  if (!front) return res.status(404).json({ error: 'GONE', message: 'That piece has no photo to try on yet.' });

  // 3. Our pipeline. Shopper-side looks carry the watermark unless the shop has it switched off.
  jobs.set(requestId, { shop, status: 'working', at: Date.now() });
  try {
    const result = await runTryOn(front, humanImageUrl, category, 'results/kiosk', false, true, req.kiosk.vendorId, null);
    if (!result?.resultImageUrl) throw new Error('no result');
    jobs.set(requestId, { shop, status: 'done', url: result.resultImageUrl, at: Date.now() });
    // 4. Count it in Inventory. Idempotent on requestId there; a failure here never hides the look.
    door.call('/tryon/usage', { method: 'POST', clientId: shop, body: { requestId, productCode, ...(g.colour.variantCode ? { variant: g.colour.variantCode } : {}) } })
      .then(r => { if (r.status !== 200) console.error('[kiosk] usage not recorded', requestId, r.status); });
    res.json({ requestId, resultImageUrl: result.resultImageUrl });
  } catch (err) {
    console.error('[kiosk] try-on failed:', err.message);
    jobs.delete(requestId);
    // The shopper's own photo is gone (deleted, or never finished uploading): no AI was spent.
    if (/download failed/i.test(err.message) && /HTTP 4\d\d/.test(err.message)) {
      return res.status(400).json({ error: 'BAD_PHOTO', message: 'Please take the photo again.' });
    }
    res.status(500).json({ error: 'FAILED', message: 'That one did not work. Tap to try it again.' });
  }
});

/** A look that finished while the screen was offline (or still working). */
router.get('/api/kiosk/result/:requestId', requireKiosk, (req, res) => {
  const j = jobs.get(String(req.params.requestId || ''));
  if (!j || j.shop !== req.kiosk.shopCode) return res.status(404).json({ error: 'NOT_FOUND' });
  if (j.status === 'done') return res.json({ resultImageUrl: j.url });
  return res.status(202).json({ working: true });
});

router.post('/api/kiosk/liked', requireKiosk, async (req, res) => {
  const productCode = String(req.body?.productCode || '').trim();
  if (!productCode) return res.status(400).json({ error: 'BAD' });
  const r = await door.call('/tryon/liked', { method: 'POST', clientId: req.kiosk.shopCode, body: { productCode, ...(req.body?.variant ? { variant: String(req.body.variant) } : {}), liked: req.body?.liked !== false } });
  res.status(r.status === 200 ? 200 : 202).json({ saved: r.status === 200 });
});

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
module.exports.ownGarment = ownGarment; // for the route tests
