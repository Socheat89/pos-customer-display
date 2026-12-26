/**
 * api/reset.js
 * ------------
 * Authenticated POST-only reset endpoint.
 * State-changing GET requests are rejected with 405 Method Not Allowed.
 *
 * Usage:
 *   POST /api/reset?store=pos_18           (requires API_SECRET_KEY or DEVICE_TOKEN_POS_18)
 *   POST /api/reset  { "store_id": "pos_18", "register_id": "reg_1" }
 *   POST /api/reset?store=all              (requires ADMIN_API_KEY / API_SECRET_KEY)
 */

import { Redis } from '@upstash/redis';
import { stopPaywayPoller } from './paywayPoller.js';
import {
  authorizeStoreWrite,
  buildMemoryKey,
  buildSessionKey,
  isAdminAuthorized,
  resolveCanonicalStoreId,
  sanitizeStoreId
} from './security.js';

let _redis = null;
function getRedis() {
  if (!_redis && process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    try {
      _redis = Redis.fromEnv();
    } catch (e) {
      console.warn('[reset] Upstash init error:', e.message);
    }
  }
  return _redis;
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();

  // Disable state-changing GET requests (security requirement)
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return res.status(405).json({
      success: false,
      error: 'Method Not Allowed. State-changing reset requires an authenticated POST /api/reset request.'
    });
  }

  const body = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body); } catch { return {}; } })() : (req.body || {});
  const rawStore = req.query?.store ?? body.store_id ?? body.store;
  const rawRegister = req.query?.register ?? req.query?.register_id ?? body.register_id ?? body.register ?? null;

  if (!rawStore || String(rawStore).trim() === '') {
    return res.status(400).json({
      success: false,
      error: 'Missing explicit store identifier. Pass ?store=<store_id> or { "store_id": "<store_id>" }.'
    });
  }

  const isResetAll = String(rawStore).trim().toLowerCase() === 'all';

  if (isResetAll) {
    const auth = isAdminAuthorized(req);
    if (!auth.ok) {
      return res.status(auth.status).json({ success: false, error: auth.error });
    }
  } else {
    const auth = authorizeStoreWrite(req, rawStore);
    if (!auth.ok) {
      return res.status(auth.status).json({ success: false, error: auth.error });
    }
  }

  try {
    if (!global._posMemorySessions) global._posMemorySessions = new Map();
    const redis = getRedis();

    if (isResetAll) {
      // Admin-only full reset across all stores
      for (const key of Array.from(global._posMemorySessions.keys())) {
        stopPaywayPoller(key);
      }
      global._posMemorySessions.clear();

      if (redis) {
        try {
          const keys = await redis.keys('pos_session_*');
          if (Array.isArray(keys) && keys.length > 0) {
            await Promise.all(keys.map((k) => redis.del(k)));
          }
          console.log(`[reset] Admin cleared ${keys?.length || 0} pos_session_* keys in Redis`);
        } catch (redisErr) {
          console.warn('[reset] Redis clear-all error:', redisErr.message);
        }
      }

      return res.status(200).json({
        success: true,
        message: 'All store sessions reset to IDLE.',
        store_id: 'all'
      });
    }

    const storeId = resolveCanonicalStoreId(rawStore);
    const registerId = rawRegister ? sanitizeStoreId(rawRegister) : null;
    if (rawRegister && !registerId) {
      return res.status(400).json({ success: false, error: 'Invalid register_id format.' });
    }

    const memKey = buildMemoryKey(storeId, registerId);
    const redisKey = buildSessionKey(storeId, registerId);

    const idleSession = {
      status: 'IDLE',
      store_id: storeId,
      register_id: registerId || null,
      updated_at: Date.now()
    };

    // Reset ONLY the requested store/register slot (never affects other stores)
    global._posMemorySessions.set(memKey, idleSession);
    stopPaywayPoller(registerId ? memKey : storeId);

    if (redis) {
      try {
        await redis.del(redisKey);
        await redis.set(redisKey, JSON.stringify(idleSession), { ex: 3600 });
        console.log(`[reset] Cleared isolated slot=${memKey} (key=${redisKey})`);
      } catch (redisErr) {
        console.warn(`[reset] Redis sync skipped for ${memKey}:`, redisErr.message);
      }
    }

    return res.status(200).json({
      success: true,
      message: `Session reset for ${memKey}. Display is now IDLE.`,
      store_id: storeId,
      register_id: registerId || null
    });
  } catch (err) {
    console.error('[reset] Error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal Server Error' });
  }
}
