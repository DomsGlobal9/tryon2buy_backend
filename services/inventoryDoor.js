const crypto = require('crypto');
const jwt = require('jsonwebtoken');

/**
 * TryOn2Buy's calls to Scaleezy Inventory's service door (/api/v1/service), for the shop-floor kiosk.
 *
 * Every call carries a short pass signed with OUR private key (RS256, kid tryon-kiosk-1). Inventory holds
 * only the public key and lets this key ask for the "tryon-kiosk" scope and nothing else. The pass names
 * the shop (clientId) it acts for; the one exception is kiosk-link/verify, which is how we learn the shop.
 * The private key lives in the server's env (INVENTORY_DOOR_PRIVATE_KEY, base64 PEM) and never on a screen.
 */
const ISS = process.env.INVENTORY_DOOR_ISS || 'tryon';
const KID = process.env.INVENTORY_DOOR_KID || 'tryon-kiosk-1';
const PASS_SECONDS = 5 * 60;
const TIMEOUT_MS = 20000;

let privateKey = null;
function key() {
  if (privateKey) return privateKey;
  const raw = process.env.INVENTORY_DOOR_PRIVATE_KEY || '';
  if (!raw) throw Object.assign(new Error('INVENTORY_DOOR_PRIVATE_KEY is not set'), { code: 'NO_DOOR_KEY' });
  privateKey = raw.includes('BEGIN') ? raw.replace(/\\n/g, '\n') : Buffer.from(raw, 'base64').toString('utf8');
  return privateKey;
}

function base() {
  const url = process.env.INVENTORY_DOOR_URL || process.env.INVENTORY_API_URL || '';
  if (!url) throw Object.assign(new Error('INVENTORY_DOOR_URL is not set'), { code: 'NO_DOOR_URL' });
  return url.replace(/\/+$/, '');
}

function pass(clientId) {
  return jwt.sign(
    { sub: 'tryon-kiosk', scope: ['tryon-kiosk'], ...(clientId ? { clientId } : {}), jti: crypto.randomUUID() },
    key(),
    { algorithm: 'RS256', keyid: KID, issuer: ISS, audience: 'inventory', expiresIn: PASS_SECONDS },
  );
}

/**
 * One door call. Resolves to { status, body } and never throws for an HTTP answer;
 * status 0 means Inventory could not be reached (down, timeout, not configured).
 */
async function call(path, { method = 'GET', clientId = null, body, query } = {}) {
  let url;
  try {
    url = new URL(`${base()}/api/v1/service${path}`);
    if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  } catch (e) {
    return { status: 0, body: { message: e.message } };
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method,
      signal: ctrl.signal,
      headers: { Authorization: `Bearer ${pass(clientId)}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, body: json };
  } catch (e) {
    return { status: 0, body: { message: e.name === 'AbortError' ? 'timeout' : e.message } };
  } finally {
    clearTimeout(t);
  }
}

module.exports = { call, pass };
