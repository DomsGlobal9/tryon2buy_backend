/**
 * Download an image from an address someone else gave us (4 Dec 2026).
 *
 * The try-on routes and the external API take image links from callers and download them on the
 * server. Plain fetch() would also fetch http://169.254.169.254/ (cloud metadata), http://localhost:…,
 * or a 10.x office address: a caller could use our server to reach places only it can reach (SSRF).
 *
 * Here: http/https only; the host must resolve to public addresses only (checked again on every
 * redirect, at most 3); and at most 30 MB is read. Anything else is refused with a plain message.
 */
const dns = require('dns').promises;
const net = require('net');

const MAX_BYTES = 30 * 1024 * 1024;

function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivate(v.slice(7));
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb') || v.startsWith('ff');
}

class UnsafeUrlError extends Error {
  constructor(msg) { super(msg); this.name = 'UnsafeUrlError'; this.status = 400; this.expose = true; }
}

async function assertPublic(url) {
  let u;
  try { u = new URL(String(url)); } catch { throw new UnsafeUrlError('That image link is not a valid address.'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    console.warn(`[safeFetch] refused an image link of type "${u.protocol}"`); // the type only, never the link itself
    throw new UnsafeUrlError('Image links must start with http or https, or be a base64 image (data:image/...).');
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host || /^localhost$|\.localhost$|\.internal$|\.local$/i.test(host)) throw new UnsafeUrlError('That image link points to a private address.');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => { throw new UnsafeUrlError('That image link could not be reached.'); });
  if (!addrs.length || addrs.some((a) => isPrivate(a.address))) throw new UnsafeUrlError('That image link points to a private address.');
  return u;
}

/**
 * 17 Dec 2026: an image can also come inside the request itself as a data link
 * (data:image/jpeg;base64,...), which apps send for a phone photo. Plain fetch() read these before
 * the 4 Dec guard; the guard refused them and every such try-on failed. A data link never touches
 * the network, so it cannot reach a private address: it is decoded here, images only, same 30 MB cap.
 */
const DATA_IMAGE = /^data:(image\/[a-z0-9.+-]+)(;[a-z0-9-]+=[^;,]*)*;base64,/i;
function decodeDataImage(url) {
  const m = DATA_IMAGE.exec(url);
  if (!m) throw new UnsafeUrlError('Image data must be a base64 image (data:image/...;base64,...).');
  const b64 = url.slice(m[0].length);
  if (b64.length > Math.ceil(MAX_BYTES / 3) * 4 + 4) throw new UnsafeUrlError('That image is too large.');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw new UnsafeUrlError('That image data is empty.');
  const headers = new Headers({ 'content-type': m[1].toLowerCase(), 'content-length': String(buf.length) });
  return { ok: true, status: 200, headers, arrayBuffer: async () => buf, buffer: buf };
}

/** fetch() for caller-given image links. Resolves to a Response-like { ok, status, arrayBuffer() }. */
async function safeFetch(url, { timeoutMs = 30000, headers = { 'User-Agent': 'Mozilla/5.0' } } = {}) {
  let current = String(url);
  if (/^data:/i.test(current.trimStart())) return decodeDataImage(current.trimStart());
  for (let hop = 0; hop <= 3; hop++) {
    await assertPublic(current);
    const res = await fetch(current, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location'), current).toString();
      continue;
    }
    if (Number(res.headers.get('content-length') || 0) > MAX_BYTES) throw new UnsafeUrlError('That image is too large.');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new UnsafeUrlError('That image is too large.');
    return { ok: res.ok, status: res.status, headers: res.headers, arrayBuffer: async () => buf, buffer: buf };
  }
  throw new UnsafeUrlError('That image link redirects too many times.');
}

module.exports = { safeFetch, assertPublic, isPrivate, UnsafeUrlError };
