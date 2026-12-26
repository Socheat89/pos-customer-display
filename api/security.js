/**
 * api/security.js
 * ---------------
 * Centralized security utilities for SK COSMETIC Customer Display System:
 * - Store ID & register ID validation / canonicalization
 * - Timing-safe API key & per-store device token authorization
 * - Strict CORS allowlist (env-driven via CORS_ALLOWED_ORIGINS)
 * - In-memory sliding-window rate limiting
 * - Security response headers & CSRF origin guard
 * - Secret redaction for logs and API responses
 */

import crypto from 'crypto';

/**
 * Valid store/register identifier pattern (prevents Redis key injection / path traversal).
 */
const STORE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Normalize & validate a store identifier.
 * Returns null if the supplied value is syntactically invalid.
 */
export function sanitizeStoreId(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (!STORE_ID_PATTERN.test(s)) return null;
  return s;
}

/**
 * Resolve canonical store ID for known SK Cosmetic outlets.
 * Keeps SK KS2 (pos_18), SK NR3 (pos_1), and configurable SK CKD isolated.
 */
export function resolveCanonicalStoreId(raw) {
  const sanitized = sanitizeStoreId(raw);
  if (!sanitized) return null;

  const lower = sanitized.toLowerCase();
  if (lower === 'pos_18' || lower === '18' || lower === 'ks2' || lower === 'sk_ks2') {
    return 'pos_18';
  }
  if (lower === 'pos_1' || lower === '1' || lower === 'nr3' || lower === 'sk_nr3') {
    return 'pos_1';
  }
  if (lower === 'ckd' || lower === 'sk_ckd') {
    const ckdId = sanitizeStoreId(process.env.STORE_ID_SK_CKD);
    return ckdId || 'sk_ckd';
  }
  return sanitized;
}

/**
 * Build a namespaced Redis session key. Never falls back to a shared cross-store key.
 */
export function buildSessionKey(storeId, registerId = null) {
  const safeStore = resolveCanonicalStoreId(storeId);
  if (!safeStore) return null;
  if (registerId) {
    const safeReg = sanitizeStoreId(registerId);
    if (safeReg) {
      return `pos_session_${safeStore}__reg_${safeReg}`;
    }
  }
  return `pos_session_${safeStore}`;
}

/**
 * Build an in-memory session map key matching Redis isolation.
 */
export function buildMemoryKey(storeId, registerId = null) {
  const safeStore = resolveCanonicalStoreId(storeId);
  if (!safeStore) return null;
  if (registerId) {
    const safeReg = sanitizeStoreId(registerId);
    if (safeReg) {
      return `${safeStore}__reg_${safeReg}`;
    }
  }
  return safeStore;
}

/**
 * Timing-safe string equality check.
 */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Extract bearer / API key / device token from request headers.
 * Never reads permanent credentials from URL query strings to prevent log leakage.
 */
export function extractToken(req) {
  const authHeader = req.headers?.authorization || req.headers?.Authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const apiKeyHeader = req.headers?.['x-api-key'];
  if (typeof apiKeyHeader === 'string' && apiKeyHeader.trim()) {
    return apiKeyHeader.trim();
  }
  const deviceHeader = req.headers?.['x-device-token'];
  if (typeof deviceHeader === 'string' && deviceHeader.trim()) {
    return deviceHeader.trim();
  }
  const adminHeader = req.headers?.['x-admin-key'];
  if (typeof adminHeader === 'string' && adminHeader.trim()) {
    return adminHeader.trim();
  }
  return '';
}

/**
 * Resolve the configured per-store device token from environment variables.
 */
function getStoreDeviceToken(storeId) {
  const canonical = resolveCanonicalStoreId(storeId);
  if (!canonical) return '';
  const upper = canonical.toUpperCase().replace(/[^A-Z0-9]/g, '_');

  const candidates = [`DEVICE_TOKEN_${upper}`];
  if (canonical === 'pos_18') candidates.push('DEVICE_TOKEN_POS_18', 'DEVICE_TOKEN_KS2');
  if (canonical === 'pos_1') candidates.push('DEVICE_TOKEN_POS_1', 'DEVICE_TOKEN_NR3');
  const ckdId = sanitizeStoreId(process.env.STORE_ID_SK_CKD);
  if (canonical === 'sk_ckd' || (ckdId && canonical === ckdId)) {
    candidates.push('DEVICE_TOKEN_SK_CKD', 'DEVICE_TOKEN_CKD');
  }

  for (const key of candidates) {
    const val = process.env[key];
    if (val && String(val).trim()) return String(val).trim();
  }
  return '';
}

/**
 * Check whether any API authentication secrets are configured on this instance.
 */
export function isAnyAuthConfigured() {
  if (process.env.API_SECRET_KEY?.trim()) return true;
  if (process.env.ADMIN_API_KEY?.trim()) return true;
  if (process.env.PROMO_ADMIN_KEY?.trim()) return true;
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('DEVICE_TOKEN_') && v && String(v).trim()) return true;
  }
  return false;
}

/**
 * Authorize admin-level access (e.g. transaction audit logs, CSV export, global reset).
 */
export function isAdminAuthorized(req) {
  const masterKey = (process.env.ADMIN_API_KEY || process.env.API_SECRET_KEY || '').trim();
  const requireAuth = process.env.REQUIRE_AUTH !== 'false';

  if (!masterKey) {
    // Refuse unauthenticated admin actions in production if explicitly hardened
    if (process.env.NODE_ENV === 'production' && requireAuth && process.env.ALLOW_UNAUTHENTICATED_API !== 'true') {
      return { ok: false, status: 503, error: 'Server authentication key is not configured (set ADMIN_API_KEY or API_SECRET_KEY).' };
    }
    return { ok: true, role: 'dev-open' };
  }

  const provided = extractToken(req);
  if (!provided) {
    return { ok: false, status: 401, error: 'Unauthorized: missing API key header.' };
  }

  const adminKey = (process.env.ADMIN_API_KEY || '').trim();
  const apiKey = (process.env.API_SECRET_KEY || '').trim();

  if (adminKey && safeEqual(provided, adminKey)) {
    return { ok: true, role: 'admin' };
  }
  if (apiKey && safeEqual(provided, apiKey)) {
    return { ok: true, role: 'api' };
  }

  return { ok: false, status: 403, error: 'Forbidden: invalid credentials.' };
}

/**
 * Authorize a write operation (order sync / reset) strictly scoped to a single store.
 * - Admin / API_SECRET_KEY can write to any valid store.
 * - Per-store DEVICE_TOKEN_<STORE> can ONLY write to its own store (prevents KS2 <-> NR3 cross-access).
 */
export function authorizeStoreWrite(req, storeId) {
  const canonical = resolveCanonicalStoreId(storeId);
  if (!canonical) {
    return { ok: false, status: 400, error: 'Invalid or missing store identifier.' };
  }

  const apiKey = (process.env.API_SECRET_KEY || '').trim();
  const adminKey = (process.env.ADMIN_API_KEY || '').trim();
  const storeToken = getStoreDeviceToken(canonical);
  const authConfigured = Boolean(apiKey || adminKey || storeToken || isAnyAuthConfigured());

  if (!authConfigured) {
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_UNAUTHENTICATED_API !== 'true') {
      return { ok: false, status: 503, error: 'Write authentication is not configured. Set API_SECRET_KEY or DEVICE_TOKEN_<STORE> in Coolify.' };
    }
    return { ok: true, role: 'dev-open', storeId: canonical };
  }

  const provided = extractToken(req);
  if (!provided) {
    return { ok: false, status: 401, error: 'Unauthorized: missing Authorization or x-device-token header.' };
  }

  if (adminKey && safeEqual(provided, adminKey)) {
    return { ok: true, role: 'admin', storeId: canonical };
  }
  if (apiKey && safeEqual(provided, apiKey)) {
    return { ok: true, role: 'api', storeId: canonical };
  }
  if (storeToken && safeEqual(provided, storeToken)) {
    return { ok: true, role: 'device', storeId: canonical };
  }

  return { ok: false, status: 403, error: `Forbidden: credential is not authorized for store '${canonical}'.` };
}

/**
 * Parse CORS_ALLOWED_ORIGINS into a normalized Set of origins.
 */
export function getAllowedOrigins() {
  const raw = process.env.CORS_ALLOWED_ORIGINS || '';
  const origins = raw
    .split(',')
    .map((o) => {
      let clean = o.trim().replace(/\/+$/, '');
      if (!clean) return '';
      // Auto-normalize bare hostnames (e.g. "www.skcosmetic.com") to https:// origin
      if (!/^https?:\/\//i.test(clean)) {
        clean = `https://${clean}`;
      }
      return clean;
    })
    .filter(Boolean);

  // Always include APP_URL if set
  const appUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (appUrl && !origins.includes(appUrl)) {
    origins.push(appUrl);
  }

  return origins;
}

/**
 * Determine whether an Origin matches the current request's own Host (same-origin).
 */
function isSameOrigin(origin, req) {
  if (!origin || !req) return false;
  try {
    const oUrl = new URL(origin);
    const forwardedHost = req.headers?.['x-forwarded-host'];
    const rawHost = (typeof forwardedHost === 'string' && forwardedHost.split(',')[0].trim()) || req.headers?.host || '';
    if (!rawHost) return false;
    return oUrl.host.toLowerCase() === rawHost.toLowerCase();
  } catch (_) {
    return false;
  }
}

/**
 * Determine whether an Origin header is permitted.
 */
export function isOriginAllowed(origin, req = null) {
  if (!origin) return true; // Non-browser clients (curl, Tampermonkey GM_xmlhttpRequest, PayWay webhook)
  if (req && isSameOrigin(origin, req)) return true; // Always allow same-origin admin panels (/promotions, /transactions)
  const cleanOrigin = origin.trim().replace(/\/+$/, '');
  const allowed = getAllowedOrigins();

  if (allowed.length === 0) {
    // Allow same-origin / localhost during local dev only
    if (process.env.NODE_ENV !== 'production') {
      return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(cleanOrigin);
    }
    return cleanOrigin === 'https://display.vvc.asia' ||
           cleanOrigin === 'https://staging-display.vvc.asia' ||
           cleanOrigin === 'https://display.skcosmetic.com' ||
           cleanOrigin === 'https://staging-display.skcosmetic.com';
  }

  for (const pattern of allowed) {
    if (pattern === cleanOrigin) return true;
    // Support wildcard subdomain pattern e.g. https://*.odoo.com
    if (pattern.startsWith('https://*.')) {
      const suffix = pattern.slice('https://*'.length);
      if (cleanOrigin.startsWith('https://') && cleanOrigin.endsWith(suffix)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Express middleware: Apply strict security headers.
 */
export function securityHeadersMiddleware(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

/**
 * Express middleware: CORS allowlist & basic CSRF origin validation for state-changing browser requests.
 */
export function corsMiddleware(req, res, next) {
  const origin = req.headers.origin;
  if (origin) {
    if (isOriginAllowed(origin, req)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, X-Device-Token, X-Admin-Key');
    } else if (req.method === 'OPTIONS') {
      return res.status(403).json({ error: 'CORS origin not allowed.' });
    } else if (req.method !== 'GET' && req.method !== 'HEAD' && !req.path.startsWith('/api/callback')) {
      // Block cross-site state-changing browser requests from untrusted origins (CSRF protection)
      return res.status(403).json({ error: 'CSRF check failed: untrusted Origin.' });
    }
  }

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
}

/**
 * Create an in-memory sliding-window rate limiter middleware.
 */
export function createRateLimiter({ windowMs = 60_000, max = 120, name = 'default' } = {}) {
  const hits = new Map();

  // Cleanup stale buckets periodically without keeping event loop alive
  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of hits.entries()) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        hits.delete(key);
      } else {
        hits.set(key, fresh);
      }
    }
  }, Math.max(windowMs, 60_000));
  if (cleanupTimer.unref) cleanupTimer.unref();

  return (req, res, next) => {
    const ip =
      (req.headers['cf-connecting-ip'] && String(req.headers['cf-connecting-ip']).trim()) ||
      req.ip ||
      req.socket?.remoteAddress ||
      'unknown';

    const now = Date.now();
    const cutoff = now - windowMs;
    const prev = hits.get(ip) || [];
    const recent = prev.filter((t) => t > cutoff);

    if (recent.length >= max) {
      const retryAfterSec = Math.ceil((recent[0] + windowMs - now) / 1000);
      res.setHeader('Retry-After', String(Math.max(retryAfterSec, 1)));
      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', '0');
      return res.status(429).json({
        error: 'Too Many Requests',
        limiter: name,
        retry_after_seconds: Math.max(retryAfterSec, 1)
      });
    }

    recent.push(now);
    hits.set(ip, recent);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(max - recent.length, 0)));
    next();
  };
}

/**
 * Redact sensitive fields from objects before logging or writing to disk audit files.
 */
const SENSITIVE_KEYS = /api[_-]?key|secret|token|password|authorization|hash|cookie|private[_-]?key/i;

export function redactSecrets(value, depth = 0) {
  if (depth > 5 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
      .replace(/(token|api_?key|secret|password|hash)=([^&\s]+)/gi, '$1=[REDACTED]');
  }
  if (Array.isArray(value)) {
    return value.map((v) => redactSecrets(v, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEYS.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecrets(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

/**
 * Escape CSV cells safely to prevent CSV formula injection in Excel / Google Sheets.
 */
export function csvEscape(value) {
  let s = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\n\r]/.test(s)) {
    s = `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}
