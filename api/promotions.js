/**
 * api/promotions.js
 * -----------------
 * Promotion Poster management API for SK COSMETIC Customer Display.
 *
 * Storage:
 *   Persisted inside PROMOTIONS_DIR (default: <project>/logs/promotions) so it
 *   reuses the already-mounted persistent Docker volume (/app/logs) and is
 *   automatically captured by the daily backup script.
 *
 * Security:
 *   - Public read-only: GET /api/promotions?store=<id> (active posters only)
 *   - Public image serving: GET /api/promotions/file/:filename (strict safe regex)
 *   - Admin-only mutations (GET /admin, POST, PATCH, DELETE): protected by
 *     PROMO_ADMIN_KEY / ADMIN_API_KEY / API_SECRET_KEY (timing-safe).
 *   - Image magic-byte verification (PNG / JPEG / WebP / GIF only).
 *   - Max 5 MB per poster, max 30 posters total.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import {
  extractToken,
  isAdminAuthorized,
  resolveCanonicalStoreId,
  safeEqual,
  sanitizeStoreId
} from './security.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_PROMO_DIR = path.resolve(__dirname, '..', 'logs', 'promotions');
const MAX_POSTER_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_POSTERS = 30;
const SAFE_FILENAME_RE = /^promo_[a-f0-9]{16}\.(png|jpg|webp|gif)$/;
const SAFE_ID_RE = /^[a-f0-9]{16}$/;
const VALID_PLACEMENTS = new Set(['both', 'idle', 'pending']);

function getPromoDir() {
  return process.env.PROMOTIONS_DIR
    ? path.resolve(process.env.PROMOTIONS_DIR)
    : DEFAULT_PROMO_DIR;
}

function getIndexPath() {
  return path.join(getPromoDir(), 'index.json');
}

function ensurePromoDir() {
  const dir = getPromoDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Check authorization for Promotions management panel.
 * Accepts PROMO_ADMIN_KEY (if configured) OR ADMIN_API_KEY / API_SECRET_KEY.
 */
function checkPromoAdminAuth(req) {
  const promoKey = (process.env.PROMO_ADMIN_KEY || '').trim();
  if (promoKey) {
    const provided = extractToken(req);
    if (provided && safeEqual(provided, promoKey)) {
      return { ok: true, role: 'promo-admin' };
    }
    const fallback = isAdminAuthorized(req);
    if (fallback.ok && fallback.role !== 'dev-open') {
      return fallback;
    }
    if (!provided) {
      return { ok: false, status: 401, error: 'Unauthorized: missing Promotions Admin key.' };
    }
    return { ok: false, status: 403, error: 'Forbidden: invalid Promotions Admin key.' };
  }
  return isAdminAuthorized(req);
}

/** Read poster index safely from disk. */
function readIndex() {
  try {
    const indexPath = getIndexPath();
    if (!fs.existsSync(indexPath)) return [];
    const raw = fs.readFileSync(indexPath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn('[promotions] Failed to read index.json:', err.message);
    return [];
  }
}

/** Atomic write to index.json to avoid partial/corrupted state. */
function writeIndex(list) {
  ensurePromoDir();
  const indexPath = getIndexPath();
  const tmpPath = `${indexPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(list, null, 2), 'utf8');
  fs.renameSync(tmpPath, indexPath);
}

/** Compute a short deterministic version token for efficient client polling. */
function computeVersion(list) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(list.map(p => [p.id, p.sort_order, p.active, p.placement, p.duration_sec, p.stores, p.updated_at])))
    .digest('hex')
    .slice(0, 12);
}

/** Verify image format by magic bytes (prevents spoofed MIME / HTML / SVG XSS uploads). */
function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }

  // GIF: GIF87a / GIF89a
  if (
    buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61
  ) {
    return { ext: 'gif', mime: 'image/gif' };
  }

  // WebP: RIFF....WEBP
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }

  return null;
}

/** Normalize store list (defaults to ['all']). */
function normalizeStores(raw) {
  if (!raw) return ['all'];
  const arr = Array.isArray(raw) ? raw : String(raw).split(',');
  const cleaned = [];
  for (const item of arr) {
    const s = String(item || '').trim().toLowerCase();
    if (!s) continue;
    if (s === 'all' || s === '*') return ['all'];
    const canonical = resolveCanonicalStoreId(s) || sanitizeStoreId(s);
    if (canonical && !cleaned.includes(canonical)) {
      cleaned.push(canonical);
    }
  }
  return cleaned.length > 0 ? cleaned : ['all'];
}

function normalizePlacement(raw) {
  const s = String(raw || 'both').trim().toLowerCase();
  return VALID_PLACEMENTS.has(s) ? s : 'both';
}

function normalizeDuration(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 6;
  return Math.min(Math.max(Math.round(n), 2), 60);
}

/** Validate external image URL (https:// or http:// public URL only; blocks javascript:/data:/localhost/private IPs). */
function validateExternalImageUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || s.length > 2048) return null;
  let u;
  try {
    u = new URL(s);
  } catch (_) {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    host === '0.0.0.0' ||
    host === '::1'
  ) {
    return null;
  }
  return u.href;
}

function formatPosterPublic(p) {
  return {
    id: p.id,
    title: p.title || '',
    url: p.external_url ? p.external_url : `/api/promotions/file/${p.filename}`,
    source_type: p.external_url ? 'url' : 'upload',
    placement: p.placement || 'both',
    duration_sec: normalizeDuration(p.duration_sec),
    stores: Array.isArray(p.stores) ? p.stores : ['all'],
    sort_order: Number(p.sort_order || 0),
    active: Boolean(p.active),
    mime: p.mime || (p.external_url ? 'external/url' : 'image/jpeg'),
    size: Number(p.size || 0),
    created_at: p.created_at || null,
    updated_at: p.updated_at || null
  };
}

/** Serve an uploaded poster image safely. */
export function servePromotionFile(req, res) {
  const filename = String(req.params?.filename || '').trim();
  if (!SAFE_FILENAME_RE.test(filename)) {
    return res.status(400).json({ error: 'Invalid filename.' });
  }

  const filePath = path.join(getPromoDir(), filename);
  if (!filePath.startsWith(getPromoDir() + path.sep) || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Poster not found.' });
  }

  const ext = path.extname(filename).slice(1).toLowerCase();
  const mimeMap = {
    png: 'image/png',
    jpg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif'
  };

  res.setHeader('Content-Type', mimeMap[ext] || 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
  return res.sendFile(filePath);
}

/** Public read-only list of active posters filtered by store ID. */
export function getPublicPromotions(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');

  const rawStore = req.query?.store || '';
  const storeId = rawStore ? resolveCanonicalStoreId(rawStore) : null;

  const all = readIndex()
    .filter(p => Boolean(p.active))
    .filter(p => {
      const stores = Array.isArray(p.stores) ? p.stores : ['all'];
      if (stores.includes('all')) return true;
      if (!storeId) return false;
      return stores.includes(storeId);
    })
    .sort((a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0));

  return res.status(200).json({
    success: true,
    store_id: storeId || 'all',
    version: computeVersion(all),
    promotions: all.map(formatPosterPublic)
  });
}

/** Admin: list ALL posters (including inactive). */
export function listAdminPromotions(req, res) {
  const auth = checkPromoAdminAuth(req);
  if (!auth.ok) {
    return res.status(auth.status).json({ success: false, error: auth.error });
  }

  const all = readIndex().sort((a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0));
  return res.status(200).json({
    success: true,
    count: all.length,
    max_posters: MAX_POSTERS,
    max_size_mb: MAX_POSTER_BYTES / (1024 * 1024),
    promotions: all.map(formatPosterPublic)
  });
}

/** Admin: upload a new promotional poster via Base64 data URL OR external HTTPS image URL. */
export function createPromotion(req, res) {
  const auth = checkPromoAdminAuth(req);
  if (!auth.ok) {
    return res.status(auth.status).json({ success: false, error: auth.error });
  }

  try {
    const body = typeof req.body === 'object' && req.body !== null ? req.body : {};
    const list = readIndex();
    if (list.length >= MAX_POSTERS) {
      return res.status(400).json({
        success: false,
        error: `Maximum poster limit (${MAX_POSTERS}) reached. Delete an old poster first.`
      });
    }

    const rawExternalUrl = String(body.image_url || body.url || '').trim();
    const dataUrl = String(body.image_data_url || body.image || '').trim();
    const maxOrder = list.reduce((m, p) => Math.max(m, Number(p.sort_order || 0)), 0);
    const now = new Date().toISOString();
    const title = String(body.title || '').trim().slice(0, 80);
    const id = crypto.randomBytes(8).toString('hex');

    // Mode A: External Image Link (URL)
    if (rawExternalUrl && !dataUrl) {
      const validUrl = validateExternalImageUrl(rawExternalUrl);
      if (!validUrl) {
        return res.status(400).json({
          success: false,
          error: 'Invalid image URL. Use a valid public https:// or http:// image link.'
        });
      }

      const record = {
        id,
        title,
        external_url: validUrl,
        filename: null,
        mime: 'external/url',
        size: 0,
        stores: normalizeStores(body.stores),
        placement: normalizePlacement(body.placement),
        duration_sec: normalizeDuration(body.duration_sec),
        active: body.active !== undefined ? Boolean(body.active) : true,
        sort_order: maxOrder + 1,
        created_at: now,
        updated_at: now
      };

      list.push(record);
      writeIndex(list);
      console.log(`[promotions] Created URL poster id=${id} (stores=${record.stores.join(',')}, placement=${record.placement})`);
      return res.status(201).json({
        success: true,
        promotion: formatPosterPublic(record)
      });
    }

    // Mode B: Base64 Image Upload
    const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,([A-Za-z0-9+/=\s]+)$/);
    if (!match) {
      return res.status(400).json({
        success: false,
        error: 'Provide an uploaded image (PNG/JPEG/WebP/GIF) or a valid image URL.'
      });
    }

    const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (buffer.length === 0) {
      return res.status(400).json({ success: false, error: 'Empty image file.' });
    }
    if (buffer.length > MAX_POSTER_BYTES) {
      return res.status(413).json({
        success: false,
        error: `Image exceeds ${MAX_POSTER_BYTES / (1024 * 1024)} MB limit.`
      });
    }

    const detected = detectImageType(buffer);
    if (!detected) {
      return res.status(400).json({
        success: false,
        error: 'Unsupported or invalid image format. Only PNG, JPEG, WebP, and GIF are allowed.'
      });
    }

    ensurePromoDir();
    const filename = `promo_${id}.${detected.ext}`;
    const filePath = path.join(getPromoDir(), filename);
    fs.writeFileSync(filePath, buffer);

    const record = {
      id,
      title,
      filename,
      mime: detected.mime,
      size: buffer.length,
      stores: normalizeStores(body.stores),
      placement: normalizePlacement(body.placement),
      duration_sec: normalizeDuration(body.duration_sec),
      active: body.active !== undefined ? Boolean(body.active) : true,
      sort_order: maxOrder + 1,
      created_at: now,
      updated_at: now
    };

    list.push(record);
    writeIndex(list);

    console.log(`[promotions] Created poster id=${id} (${detected.mime}, ${Math.round(buffer.length / 1024)}KB, stores=${record.stores.join(',')}, placement=${record.placement})`);
    return res.status(201).json({
      success: true,
      promotion: formatPosterPublic(record)
    });
  } catch (err) {
    console.error('[promotions] Create error:', err.message);
    return res.status(500).json({ success: false, error: 'Failed to save poster.' });
  }
}

/** Admin: update poster metadata or move sort order. */
export function updatePromotion(req, res) {
  const auth = checkPromoAdminAuth(req);
  if (!auth.ok) {
    return res.status(auth.status).json({ success: false, error: auth.error });
  }

  const id = String(req.params?.id || '').trim();
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ success: false, error: 'Invalid poster ID.' });
  }

  const list = readIndex().sort((a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0));
  const idx = list.findIndex(p => p.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, error: 'Poster not found.' });
  }

  const body = typeof req.body === 'object' && req.body !== null ? req.body : {};
  const item = list[idx];

  if (body.title !== undefined) item.title = String(body.title || '').trim().slice(0, 80);
  if (body.stores !== undefined) item.stores = normalizeStores(body.stores);
  if (body.placement !== undefined) item.placement = normalizePlacement(body.placement);
  if (body.duration_sec !== undefined) item.duration_sec = normalizeDuration(body.duration_sec);
  if (body.active !== undefined) item.active = Boolean(body.active);
  if (body.sort_order !== undefined && Number.isFinite(Number(body.sort_order))) {
    item.sort_order = Number(body.sort_order);
  }

  // Handle simple Up/Down reorder buttons
  if (body.move === 'up' && idx > 0) {
    const tmp = list[idx - 1];
    list[idx - 1] = item;
    list[idx] = tmp;
    list.forEach((p, i) => { p.sort_order = i + 1; });
  } else if (body.move === 'down' && idx < list.length - 1) {
    const tmp = list[idx + 1];
    list[idx + 1] = item;
    list[idx] = tmp;
    list.forEach((p, i) => { p.sort_order = i + 1; });
  }

  item.updated_at = new Date().toISOString();
  writeIndex(list);

  return res.status(200).json({
    success: true,
    promotion: formatPosterPublic(item)
  });
}

/** Admin: delete a poster and its image file from disk. */
export function deletePromotion(req, res) {
  const auth = checkPromoAdminAuth(req);
  if (!auth.ok) {
    return res.status(auth.status).json({ success: false, error: auth.error });
  }

  const id = String(req.params?.id || '').trim();
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ success: false, error: 'Invalid poster ID.' });
  }

  const list = readIndex();
  const idx = list.findIndex(p => p.id === id);
  if (idx === -1) {
    return res.status(404).json({ success: false, error: 'Poster not found.' });
  }

  const [removed] = list.splice(idx, 1);
  list.sort((a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0))
      .forEach((p, i) => { p.sort_order = i + 1; });
  writeIndex(list);

  if (removed?.filename && SAFE_FILENAME_RE.test(removed.filename)) {
    try {
      const filePath = path.join(getPromoDir(), removed.filename);
      if (filePath.startsWith(getPromoDir() + path.sep) && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch (err) {
      console.warn('[promotions] File delete warning:', err.message);
    }
  }

  console.log(`[promotions] Deleted poster id=${id}`);
  return res.status(200).json({ success: true, deleted_id: id });
}
