/**
 * api/paywayPoller.js
 * -------------------
 * Server-Side Dedicated Polling Engine for ABA PayWay check-transaction-2.
 *
 * Guarantees a strict 3000ms (3.0s) interval directly on the Node.js server,
 * completely independent of client browser focus, tab throttling, or network latency.
 *
 * Store Isolation:
 *   Updates ONLY the session key belonging to the specific store/register.
 *   Never writes to a shared cross-store `pos_default` bucket.
 */

import { Redis } from '@upstash/redis';
import crypto from 'crypto';
import { getStoreCredentials } from './credentials.js';
import { recordTransactionEvent } from './transactionLogger.js';
import { buildMemoryKey, buildSessionKey, resolveCanonicalStoreId } from './security.js';

let _redis = null;
function getRedis() {
  if (!_redis && process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    try {
      _redis = Redis.fromEnv();
    } catch (e) {
      console.warn('[paywayPoller] Upstash init error:', e.message);
    }
  }
  return _redis;
}

/** Format UTC req_time matching ABA PayWay standard (YYYYMMDDHHmmss) */
function getUtcReqTime() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
         `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

/** Check transaction with ABA PayWay check-transaction-2 API */
export async function checkPaywayTransaction(tranId, storeId = null) {
  let resolvedStore = storeId ? resolveCanonicalStoreId(storeId) : null;
  if (!resolvedStore && global._activePaywayPollers?.has(tranId)) {
    resolvedStore = global._activePaywayPollers.get(tranId).storeId;
  }
  if (!resolvedStore) {
    const redis = getRedis();
    if (redis) {
      try {
        const mapped = await redis.get(`payway_tran_${tranId}`);
        if (mapped) resolvedStore = resolveCanonicalStoreId(String(mapped));
      } catch (_) {}
    }
  }

  const creds = getStoreCredentials(resolvedStore);
  const merchantId = creds.merchantId;
  const apiKey = creds.apiKey;
  const apiUrl = creds.apiUrl;

  if (!merchantId || !apiKey || !tranId) {
    console.warn(`[paywayPoller] Missing credentials for tran_id=${tranId} (store=${resolvedStore || 'unknown'}, outlet=${creds.outlet})`);
    return false;
  }

  const isProd = apiUrl.includes('checkout.payway.com.kh') && !apiUrl.includes('checkout-sandbox');
  const checkUrl = isProd
    ? 'https://checkout.payway.com.kh/api/payment-gateway/v1/payments/check-transaction-2'
    : 'https://checkout-sandbox.payway.com.kh/api/payment-gateway/v1/payments/check-transaction-2';

  const req_time = getUtcReqTime();
  const hash = crypto.createHmac('sha512', apiKey).update(req_time + merchantId + tranId).digest('base64');

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);

    const res = await fetch(checkUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ req_time, merchant_id: merchantId, tran_id: tranId, hash }),
      signal: controller.signal
    });
    clearTimeout(timer);

    if (res.ok) {
      const data = await res.json();
      const pStatus = String(data?.data?.payment_status ?? data?.payment_status ?? '').toUpperCase();
      const pStatusCode = data?.data?.payment_status_code ?? data?.payment_status_code;

      console.log(`[paywayPoller] tran_id=${tranId} (store=${resolvedStore}, outlet=${creds.outlet}) | api_code=${data?.status?.code ?? '-'} | payment_status=${pStatus || '-'} (${pStatusCode ?? '-'})`);

      if (pStatus === 'APPROVED' || pStatus === 'PAID' || pStatus === 'SUCCESS' || pStatus === 'COMPLETED') {
        console.log(`[paywayPoller] Payment confirmed PAID for tran_id=${tranId} (status=${pStatus})`);
        return true;
      }
      if (pStatusCode === 0 && (pStatus === 'APPROVED' || pStatus === 'COMPLETED' || pStatus === 'PAID' || pStatus === 'SUCCESS')) {
        console.log(`[paywayPoller] Payment confirmed PAID for tran_id=${tranId} (code=0 status=${pStatus})`);
        return true;
      }
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      console.warn(`[paywayPoller] Check error for tran_id=${tranId}:`, err.message);
    }
  }
  return false;
}

// Global in-memory registry of active pollers: tranId -> { storeId, registerId, intervalId, startTime }
if (!global._activePaywayPollers) {
  global._activePaywayPollers = new Map();
}

/**
 * Start strict 3000ms background poller on Node.js server
 */
export function startPaywayPoller({ storeId, registerId = null, tranId }) {
  const canonicalStore = resolveCanonicalStoreId(storeId);
  if (!tranId || !canonicalStore) return;

  const memKey = buildMemoryKey(canonicalStore, registerId);
  const redisKey = buildSessionKey(canonicalStore, registerId);
  if (!memKey || !redisKey) return;

  if (global._activePaywayPollers.has(tranId)) {
    return;
  }

  // Stop any prior poller for the exact same store+register slot
  for (const [existingTranId, poller] of global._activePaywayPollers.entries()) {
    if (poller.memKey === memKey && existingTranId !== tranId) {
      console.log(`[paywayPoller] Stopping prior poller for slot=${memKey} (old tran_id=${existingTranId})`);
      stopPaywayPoller(existingTranId);
    }
  }

  const lifetimeMinutes = Math.max(1, Number(process.env.PAYWAY_LIFETIME || 10));
  const maxDurationMs = lifetimeMinutes * 60 * 1000;
  const successTtlSec = Math.max(10, Number(process.env.SUCCESS_DISPLAY_TTL_SECONDS || 15));

  console.log(`[paywayPoller] Starting strict 3000ms server-side polling for tran_id=${tranId} (slot=${memKey}, ttl=${lifetimeMinutes}m)`);

  let isChecking = false;
  const startTime = Date.now();

  const tick = async () => {
    // Timeout guard: mark session EXPIRED and strip QR data so expired QR cannot stay on screen
    if (Date.now() - startTime > maxDurationMs) {
      console.log(`[paywayPoller] Poller timed out after ${lifetimeMinutes}m for tran_id=${tranId}`);
      recordTransactionEvent({
        tranId,
        event: 'EXPIRED',
        status: 'EXPIRED',
        message: `Transaction polling window timed out after ${lifetimeMinutes} minutes`
      }).catch(() => {});

      try {
        let cur = global._posMemorySessions?.get(memKey);
        if (cur && cur.tran_id === tranId && cur.status !== 'SUCCESS') {
          const expiredData = {
            ...cur,
            status: 'EXPIRED',
            show_qr: false,
            qr_string: null,
            qr_image: null,
            abapay_deeplink: null,
            updated_at: Date.now()
          };
          global._posMemorySessions.set(memKey, expiredData);
          const redis = getRedis();
          if (redis) {
            await redis.set(redisKey, JSON.stringify(expiredData), { ex: 300 });
          }
        }
      } catch (expErr) {
        console.warn(`[paywayPoller] Expiration update error for ${tranId}:`, expErr.message);
      }

      stopPaywayPoller(tranId);
      return;
    }

    if (isChecking) return;
    isChecking = true;

    try {
      const isPaid = await checkPaywayTransaction(tranId, canonicalStore);
      if (isPaid) {
        console.log(`[paywayPoller] Payment confirmed SUCCESS for tran_id=${tranId}! Updating slot=${memKey}.`);
        stopPaywayPoller(tranId);

        recordTransactionEvent({
          tranId,
          event: 'POLLER_CONFIRMED',
          status: 'SUCCESS',
          message: 'Payment confirmed paid by ABA PayWay server-side poller'
        }).catch(e => console.warn('[paywayPoller] Tx event record error:', e.message));

        let freshData = global._posMemorySessions?.get(memKey) || null;
        const redis = getRedis();
        if (!freshData && redis) {
          try {
            const freshRaw = await redis.get(redisKey);
            freshData = typeof freshRaw === 'string' ? JSON.parse(freshRaw) : freshRaw;
          } catch (_) {}
        }

        if (!freshData) {
          freshData = { store_id: canonicalStore, register_id: registerId || null, tran_id: tranId };
        }

        freshData.status = 'SUCCESS';
        freshData.show_qr = false;
        freshData.qr_string = null;
        freshData.qr_image = null;
        freshData.abapay_deeplink = null;
        freshData.paid_tran_id = tranId;
        freshData.paid_at = new Date().toISOString();
        freshData.updated_at = Date.now();

        if (global._posMemorySessions) {
          global._posMemorySessions.set(memKey, freshData);
        }

        // Auto-reset in-memory slot back to IDLE after display confirmation window
        const resetTimer = setTimeout(() => {
          const cur = global._posMemorySessions?.get(memKey);
          if (cur && cur.status === 'SUCCESS' && cur.paid_tran_id === tranId) {
            global._posMemorySessions.set(memKey, {
              status: 'IDLE',
              store_id: canonicalStore,
              register_id: registerId || null,
              outlet: cur.outlet || null,
              updated_at: Date.now()
            });
            console.log(`[paywayPoller] Auto-reset slot=${memKey} to IDLE after SUCCESS display window.`);
          }
        }, successTtlSec * 1000);
        if (resetTimer.unref) resetTimer.unref();

        if (redis) {
          try {
            await redis.set(redisKey, JSON.stringify(freshData), { ex: successTtlSec });
          } catch (redisErr) {
            console.warn('[paywayPoller] Redis save skipped or error:', redisErr.message);
          }
        }
      }
    } catch (err) {
      console.error(`[paywayPoller] Tick error for tran_id=${tranId}:`, err.message);
    } finally {
      isChecking = false;
    }
  };

  tick();
  const intervalId = setInterval(tick, 3000);
  if (intervalId.unref) intervalId.unref();

  global._activePaywayPollers.set(tranId, {
    storeId: canonicalStore,
    registerId: registerId || null,
    memKey,
    intervalId,
    startTime
  });
}

/**
 * Stop background poller by tranId, memKey (store__reg), or storeId
 */
export function stopPaywayPoller(identifier) {
  if (!identifier || !global._activePaywayPollers) return;

  if (global._activePaywayPollers.has(identifier)) {
    const poller = global._activePaywayPollers.get(identifier);
    clearInterval(poller.intervalId);
    global._activePaywayPollers.delete(identifier);
    console.log(`[paywayPoller] Stopped poller for tran_id=${identifier}`);
    return;
  }

  const canonical = resolveCanonicalStoreId(identifier);
  for (const [tranId, poller] of global._activePaywayPollers.entries()) {
    if (poller.memKey === identifier || (canonical && poller.storeId === canonical)) {
      clearInterval(poller.intervalId);
      global._activePaywayPollers.delete(tranId);
      console.log(`[paywayPoller] Stopped poller for slot=${poller.memKey} (tran_id=${tranId})`);
    }
  }
}

/**
 * Stop ALL active background pollers (used during graceful container shutdown).
 */
export function stopAllPaywayPollers() {
  if (!global._activePaywayPollers) return;
  const count = global._activePaywayPollers.size;
  for (const [, poller] of global._activePaywayPollers.entries()) {
    clearInterval(poller.intervalId);
  }
  global._activePaywayPollers.clear();
  if (count > 0) {
    console.log(`[paywayPoller] Stopped ${count} active poller(s) during shutdown.`);
  }
}
