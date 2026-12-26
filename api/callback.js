/**
 * api/callback.js
 * ---------------
 * Receives payment pushback notifications from ABA PayWay.
 *
 * Security Guarantees:
 * - NEVER marks an order as paid purely from untrusted query parameters or QR scan events.
 * - REMOVED legacy `force=true`, `test=true`, `set_success=true` bypass flags.
 * - Always verifies payment confirmation server-side via ABA PayWay `check-transaction-2`
 *   before transitioning a session to SUCCESS.
 * - Strict store isolation: never guesses a store by scanning all sessions and never writes
 *   to a shared cross-store `pos_default` key.
 * - Idempotency guard works in both Redis and RAM.
 */

import { Redis } from '@upstash/redis';
import { checkPaywayTransaction, stopPaywayPoller } from './paywayPoller.js';
import { recordTransactionEvent } from './transactionLogger.js';
import {
  buildMemoryKey,
  buildSessionKey,
  redactSecrets,
  resolveCanonicalStoreId,
  sanitizeStoreId
} from './security.js';

let _redis = null;
const _memoryCallbackLocks = new Set();

function getRedis() {
  if (!_redis && process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    try {
      _redis = Redis.fromEnv();
    } catch (e) {
      console.warn('[callback] Upstash init error:', e.message);
    }
  }
  return _redis;
}

/** Parse request body safely (JSON or form-urlencoded). */
function parseBody(req) {
  if (typeof req.body === 'object' && req.body !== null) {
    return req.body;
  }
  if (typeof req.body === 'string' && req.body.length > 0) {
    try {
      return JSON.parse(req.body);
    } catch (_) {
      try {
        return Object.fromEntries(new URLSearchParams(req.body));
      } catch (_) {}
    }
  }
  return {};
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST' && req.method !== 'GET') {
    res.setHeader('Allow', 'GET, POST, OPTIONS');
    return res.status(405).json({ error: 'Method Not Allowed. Use GET or POST.' });
  }

  try {
    const redis = getRedis();
    const body = parseBody(req);
    const query = req.query || {};

    const tranId = String(query.tran_id || body.tran_id || query.tranId || body.tranId || '').trim() || null;
    const reference = String(query.reference || body.reference || query.ref || body.ref || '').trim() || null;
    const rawRegister = query.register || query.register_id || body.register_id || null;
    const registerId = rawRegister ? sanitizeStoreId(rawRegister) : null;

    // Resolve store strictly from explicit store param or trusted Redis mapping
    let storeId = resolveCanonicalStoreId(query.store || query.store_id || body.store_id || body.store || null);

    // Lookup in-memory pollers & sessions by tranId (works in RAM mode without Redis!)
    if (!storeId && tranId) {
      const poller = global._activePaywayPollers?.get(tranId);
      if (poller?.storeId) {
        storeId = poller.storeId;
      } else if (global._posMemorySessions) {
        for (const [, sess] of global._posMemorySessions.entries()) {
          if (sess && sess.tran_id === tranId && sess.store_id) {
            storeId = resolveCanonicalStoreId(sess.store_id);
            break;
          }
        }
      }
    }

    if (!storeId && tranId && redis) {
      try {
        const mapped = await redis.get(`payway_tran_${tranId}`);
        if (mapped) storeId = resolveCanonicalStoreId(String(mapped));
      } catch (_) {}
    }

    if (!storeId && reference && redis) {
      try {
        const mapped = await redis.get(`payway_ref_${reference}`);
        if (mapped) storeId = resolveCanonicalStoreId(String(mapped));
      } catch (_) {}
    }

    // Minimal health response for bare GET ping (without leaking any state)
    if (req.method === 'GET' && !tranId && !storeId) {
      return res.status(200).json({
        success: true,
        message: 'ABA PayWay callback endpoint is online.'
      });
    }

    if (!tranId) {
      return res.status(400).json({
        success: false,
        error: 'Missing tran_id. Payment confirmation requires a verifiable transaction identifier.'
      });
    }

    if (!storeId) {
      console.warn(`[callback] Could not map tran_id=${tranId} to a store; refusing cross-store guess.`);
      return res.status(404).json({
        success: false,
        error: 'Unknown store for transaction identifier.'
      });
    }

    // Idempotency guard: prevent duplicate processing for the same tran_id
    if (_memoryCallbackLocks.has(tranId)) {
      return res.status(200).json({
        success: true,
        status: 'SUCCESS',
        message: 'Duplicate callback ignored (already processed).',
        store_id: storeId,
        _duplicate: true
      });
    }
    if (redis) {
      try {
        const existingCb = await redis.get(`callback_lock_${tranId}`);
        if (existingCb) {
          return res.status(200).json({
            success: true,
            status: 'SUCCESS',
            message: 'Duplicate callback ignored (already processed).',
            store_id: storeId,
            _duplicate: true
          });
        }
      } catch (_) {}
    }

    // TRUSTED SERVER-SIDE VERIFICATION against ABA PayWay check-transaction-2
    const verifiedPaid = await checkPaywayTransaction(tranId, storeId);

    if (!verifiedPaid) {
      console.warn(`[callback] Rejected unverified callback for tran_id=${tranId} (store=${storeId}).`);
      recordTransactionEvent({
        tranId,
        event: 'CALLBACK_UNVERIFIED',
        status: null,
        message: 'Callback received but ABA PayWay check-transaction-2 did not confirm APPROVED/PAID.',
        details: redactSecrets({ storeId, method: req.method })
      }).catch(() => {});

      return res.status(202).json({
        success: false,
        message: 'Payment not yet confirmed by ABA PayWay. Session unchanged.',
        store_id: storeId
      });
    }

    // Lock tran_id once confirmed
    _memoryCallbackLocks.add(tranId);
    const unlockTimer = setTimeout(() => _memoryCallbackLocks.delete(tranId), 60_000);
    if (unlockTimer.unref) unlockTimer.unref();

    if (redis) {
      try {
        await redis.set(`callback_lock_${tranId}`, '1', { ex: 60 });
      } catch (_) {}
    }

    const memKey = buildMemoryKey(storeId, registerId);
    const redisKey = buildSessionKey(storeId, registerId);
    const successTtlSec = Math.max(10, Number(process.env.SUCCESS_DISPLAY_TTL_SECONDS || 15));

    if (!global._posMemorySessions) global._posMemorySessions = new Map();
    let session = global._posMemorySessions.get(memKey) || null;

    if (!session && redis) {
      try {
        const raw = await redis.get(redisKey);
        if (raw) session = typeof raw === 'string' ? JSON.parse(raw) : raw;
      } catch (_) {}
    }

    // Prevent stale callback for an older order from overwriting a newer active order
    if (session && session.tran_id && session.tran_id !== tranId && (session.status === 'ACTIVE' || session.status === 'PENDING')) {
      console.warn(`[callback] Tran ID mismatch for ${memKey}: active=${session.tran_id}, callback=${tranId}. Audit updated without overwriting newer order.`);
      recordTransactionEvent({
        tranId,
        event: 'CALLBACK_CONFIRMED_LATE',
        status: 'SUCCESS',
        message: `Late ABA PayWay callback verified PAID for ${tranId}; active screen belongs to ${session.tran_id}.`,
        details: { storeId }
      }).catch(() => {});
      return res.status(200).json({
        success: true,
        status: 'SUCCESS',
        message: 'Late payment verified and logged; newer order preserved on screen.',
        store_id: storeId
      });
    }

    const updatedSession = {
      ...(session || { store_id: storeId, register_id: registerId || null }),
      status: 'SUCCESS',
      show_qr: false,
      qr_string: null,
      qr_image: null,
      abapay_deeplink: null,
      paid_at: new Date().toISOString(),
      updated_at: Date.now(),
      paid_tran_id: tranId
    };

    global._posMemorySessions.set(memKey, updatedSession);

    // Auto-reset in-memory slot back to IDLE after SUCCESS confirmation display window
    const resetTimer = setTimeout(() => {
      const cur = global._posMemorySessions?.get(memKey);
      if (cur && cur.status === 'SUCCESS' && cur.paid_tran_id === tranId) {
        global._posMemorySessions.set(memKey, {
          status: 'IDLE',
          store_id: storeId,
          register_id: registerId || null,
          outlet: cur.outlet || null,
          updated_at: Date.now()
        });
        console.log(`[callback] Auto-reset slot=${memKey} to IDLE after SUCCESS display window.`);
      }
    }, successTtlSec * 1000);
    if (resetTimer.unref) resetTimer.unref();

    if (redis) {
      try {
        await redis.set(redisKey, JSON.stringify(updatedSession), { ex: successTtlSec });
      } catch (redisErr) {
        console.warn('[callback] Redis save skipped:', redisErr.message);
      }
    }

    stopPaywayPoller(tranId);
    stopPaywayPoller(registerId ? memKey : storeId);

    recordTransactionEvent({
      tranId,
      event: 'CALLBACK_CONFIRMED',
      status: 'SUCCESS',
      message: 'Payment verified PAID via ABA PayWay check-transaction-2 following pushback callback.',
      details: redactSecrets({ storeId, method: req.method })
    }).catch(err => console.warn('[callback] Audit log error:', err.message));

    console.log(`[callback] Verified payment SUCCESS! slot=${memKey}, tran_id=${tranId}`);

    return res.status(200).json({
      success: true,
      status: 'SUCCESS',
      message: 'Payment verified and confirmed. Customer display updated to SUCCESS.',
      store_id: storeId,
      reference: updatedSession.reference || tranId
    });
  } catch (err) {
    console.error('[callback] Error:', err.message);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
}
