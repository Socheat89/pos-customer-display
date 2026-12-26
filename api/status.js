/**
 * api/status.js
 * -------------
 * Read-only Customer Display status endpoint.
 * Strictly isolated per store (and optional register_id):
 *   GET /api/status?store=pos_18
 *   GET /api/status?store=pos_18&register=reg_1
 *
 * Security & Privacy:
 * - Strictly read-only (GET/OPTIONS only).
 * - Never leaks credentials, merchant IDs, or internal PayWay debug payloads.
 * - Automatically expires stale QR codes and old orders so another customer
 *   never sees a previous order or an expired QR code.
 */

import { Redis } from '@upstash/redis';
import { startPaywayPoller } from './paywayPoller.js';
import { getStoreCredentials } from './credentials.js';
import { buildMemoryKey, buildSessionKey, resolveCanonicalStoreId, sanitizeStoreId } from './security.js';

let _redis = null;
function getRedis() {
  if (!_redis && process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    try {
      _redis = Redis.fromEnv();
    } catch (e) {
      console.warn('[status] Upstash init error:', e.message);
    }
  }
  return _redis;
}

/** Return sanitized read-only display payload (no internal debug/secret fields). */
function sanitizeDisplayPayload(data, fallbackStoreId, fallbackOutlet) {
  return {
    status: data.status || 'IDLE',
    store_id: data.store_id || fallbackStoreId,
    register_id: data.register_id || null,
    outlet: data.outlet || fallbackOutlet,
    name: data.name || null,
    reference: data.reference || null,
    tran_id: data.tran_id || null,
    paid_tran_id: data.paid_tran_id || null,
    amount_total: Number(data.amount_total || 0),
    qr_amount: Number(data.qr_amount || 0),
    currency: data.currency || 'USD',
    items: Array.isArray(data.items) ? data.items : [],
    show_qr: Boolean(data.show_qr),
    qr_string: data.show_qr ? (data.qr_string || null) : null,
    qr_image: data.show_qr ? (data.qr_image || null) : null,
    abapay_deeplink: data.show_qr ? (data.abapay_deeplink || null) : null,
    qr_expires_at: data.qr_expires_at || null,
    paid_at: data.paid_at || null,
    updated_at: data.updated_at || Date.now()
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0, s-maxage=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Surrogate-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    return res.status(405).json({ error: 'Method Not Allowed. Status endpoint is read-only (GET).' });
  }

  const rawStore = req.query?.store;
  const rawRegister = req.query?.register || req.query?.register_id || null;
  const storeId = resolveCanonicalStoreId(rawStore);
  const registerId = rawRegister ? sanitizeStoreId(rawRegister) : null;

  if (!storeId) {
    return res.status(400).json({ error: 'Missing or invalid ?store= parameter.' });
  }
  if (rawRegister && !registerId) {
    return res.status(400).json({ error: 'Invalid ?register= parameter.' });
  }

  const memKey = buildMemoryKey(storeId, registerId);
  const redisKey = buildSessionKey(storeId, registerId);
  const creds = getStoreCredentials(storeId);
  const sessionTtlMs = Math.max(60, Number(process.env.SESSION_TTL_SECONDS || 1800)) * 1000;
  const successDisplayMs = Math.max(10, Number(process.env.SUCCESS_DISPLAY_TTL_SECONDS || 120)) * 1000;

  try {
    if (!global._posMemorySessions) global._posMemorySessions = new Map();

    // 1. Check in-memory session strictly scoped to this store+register slot
    let data = global._posMemorySessions.get(memKey);

    // 2. Fallback to Redis only if not yet cached in memory
    if (!data) {
      try {
        const redis = getRedis();
        if (redis) {
          const rawData = await redis.get(redisKey);
          if (rawData) {
            data = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
            global._posMemorySessions.set(memKey, data);
          }
        }
      } catch (redisErr) {
        console.warn(`[status] Redis read skipped for ${memKey}:`, redisErr.message);
      }
    }

    const now = Date.now();

    // 3. Enforce no stale data / IDLE fallback
    if (!data || !data.status || data.status === 'IDLE') {
      const idleData = {
        status: 'IDLE',
        store_id: storeId,
        register_id: registerId || null,
        outlet: creds.outlet,
        updated_at: now
      };
      global._posMemorySessions.set(memKey, idleData);
      return res.status(200).json(idleData);
    }

    // 4. Auto-expire QR codes once their validity window elapses
    if (
      (data.status === 'ACTIVE' || data.status === 'PENDING') &&
      data.show_qr &&
      data.qr_expires_at &&
      now > Number(data.qr_expires_at)
    ) {
      data = {
        ...data,
        status: 'EXPIRED',
        show_qr: false,
        qr_string: null,
        qr_image: null,
        abapay_deeplink: null,
        updated_at: now
      };
      global._posMemorySessions.set(memKey, data);
      const redis = getRedis();
      if (redis) {
        redis.set(redisKey, JSON.stringify(data), { ex: 300 }).catch(() => {});
      }
      return res.status(200).json(sanitizeDisplayPayload(data, storeId, creds.outlet));
    }

    // 5. Auto-clear old orders / completed SUCCESS screens after TTL so next customer starts clean
    const ageMs = now - Number(data.updated_at || 0);
    if (data.status === 'SUCCESS' && ageMs > successDisplayMs) {
      const idleData = { status: 'IDLE', store_id: storeId, register_id: registerId || null, outlet: creds.outlet, updated_at: now };
      global._posMemorySessions.set(memKey, idleData);
      return res.status(200).json(idleData);
    }
    if ((data.status === 'ACTIVE' || data.status === 'PENDING' || data.status === 'EXPIRED') && ageMs > sessionTtlMs) {
      const idleData = { status: 'IDLE', store_id: storeId, register_id: registerId || null, outlet: creds.outlet, updated_at: now };
      global._posMemorySessions.set(memKey, idleData);
      return res.status(200).json(idleData);
    }

    // 6. Ensure server-side 3000ms poller is active for pending QR payments
    if (data.show_qr && (data.status === 'ACTIVE' || data.status === 'PENDING') && (data.tran_id || data.reference)) {
      startPaywayPoller({
        storeId,
        registerId,
        tranId: data.tran_id || data.reference
      });
    }

    return res.status(200).json(sanitizeDisplayPayload(data, storeId, creds.outlet));
  } catch (err) {
    console.error(`[status] Error for ${memKey}:`, err.message);
    return res.status(200).json({
      status: 'IDLE',
      store_id: storeId,
      register_id: registerId || null,
      outlet: creds.outlet,
      updated_at: Date.now()
    });
  }
}
