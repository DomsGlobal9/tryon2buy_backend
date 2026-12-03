/**
 * storage.js — Supabase Storage upload utilities
 * 
 * Single bucket "tryon-fits" with hyper-organized folder structure:
 *   garments/                       — uploaded garment flat images
 *   vendor-drapes/{uuid}.jpg        — generated front views (garment on default model)
 *   user-uploads/{uuid}.jpg         — user-uploaded human/portrait images
 *   results/tryon-results/          — final try-on output images
 *   results/background-swaps/       — background replacement images
 *   results/outfit-edits/           — blouse/neck modification images
 */
const { v4: uuidv4 } = require('uuid');
const supabase = require('./supabaseClient');

const BUCKET = process.env.SUPABASE_STORAGE_BUCKET || 'tryon-fits';

/**
 * Upload a raw Buffer to Supabase Storage.
 * @param {Buffer} buffer - Image buffer
 * @param {string} folder - Folder path (garments, front-views, human-images, results)
 * @param {string} [ext='jpg'] - File extension
 * @returns {Promise<string>} Public URL of the uploaded file
 */
async function uploadBufferToSupabase(buffer, folder, ext = 'jpg') {
  return uploadBufferToPath(buffer, `${folder}/${uuidv4()}.${ext}`, ext);
}

/**
 * People's own photos (human-images: selfies, the kiosk shopper, a garment held up to the kiosk) are
 * never kept by the Cloudflare cache in front of storage. With the default (max-age=3600) a photo
 * removed by "Delete my photos" stayed reachable from the cache for up to an hour (seen live 3 Dec).
 * Everything else keeps the default hour, which is what makes catalogues and results fast.
 */
const cacheFor = (filePath) => (/^human-images\//.test(filePath) ? '0' : '3600');

/** Upload to an exact path (overwriting), for files whose name must be predictable. */
async function uploadBufferToPath(buffer, filePath, ext = 'jpg') {
  const { data, error } = await supabase.storage
    .from(BUCKET)
    .upload(filePath, buffer, {
      contentType: ext === 'png' ? 'image/png' : 'image/jpeg',
      upsert: true,
      cacheControl: cacheFor(filePath),
    });

  if (error) {
    throw new Error(`Supabase upload failed (${filePath}): ${error.message}`);
  }

  const { data: publicData } = supabase.storage
    .from(BUCKET)
    .getPublicUrl(filePath);

  return publicData.publicUrl;
}

/**
 * Decode a base64 JPEG string and upload to Supabase Storage.
 * @param {string} base64Str - Base64-encoded JPEG (with or without data: prefix)
 * @param {string} folder - Folder path
 * @returns {Promise<string>} Public URL
 */
async function uploadBase64ToSupabase(base64Str, folder) {
  const raw = base64Str.includes(',') ? base64Str.split(',')[1] : base64Str;
  const buffer = Buffer.from(raw, 'base64');
  return uploadBufferToSupabase(buffer, folder, 'jpg');
}

/** The public URL a file at this path will have (no network call). */
function publicUrlFor(filePath) {
  return supabase.storage.from(BUCKET).getPublicUrl(filePath).data.publicUrl;
}

/**
 * True only for a public file in OUR storage: https, our Supabase host, the public-object path.
 *
 * Background change and outfit edit download the picture they are given. They used to accept
 * any URL, so anyone could make the server fetch an address of their choosing (an internal
 * service, a cloud metadata endpoint) and then pay to send whatever came back to the AI.
 * Every picture the app edits is one we stored, so nothing legitimate is turned away.
 */
function isOwnStorageUrl(url) {
  try {
    const u = new URL(String(url));
    const own = new URL(process.env.SUPABASE_URL);
    return u.protocol === 'https:' && u.hostname === own.hostname && !u.username && !u.password
      && (!u.port || u.port === '443') && u.pathname.startsWith('/storage/v1/object/public/');
  } catch {
    return false;
  }
}

module.exports = { uploadBufferToSupabase, uploadBufferToPath, uploadBase64ToSupabase, publicUrlFor, isOwnStorageUrl, BUCKET };
