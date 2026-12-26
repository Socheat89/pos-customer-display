/**
 * api/transactionLogger.js
 * ------------------------
 * Comprehensive Audit Logging & Long-Term Storage for ABA PayWay Transactions.
 *
 * Designed to satisfy payment gateway support requirements:
 * ABA PayWay indexes transactions strictly by `tran_id`. This module ensures
 * every payment request, generated `tran_id`, payload, timestamp, polling check,
 * and callback confirmation are permanently recorded, searchable, and verifiable.
 *
 * Storage Strategy (Dual Layer):
 * 1. Cloud Persistent (Upstash Redis) - 90-day retention, indexed by tran_id and POS reference
 * 2. Disk Persistent (logs/transactions.jsonl) - append-only file log on the server
 * 3. In-Memory Ring Buffer - sub-millisecond retrieval of recent transactions
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Redis } from '@upstash/redis';
import { redactSecrets } from './security.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOG_DIR = path.resolve(__dirname, '..', 'logs');
const JSONL_LOG_PATH = path.join(LOG_DIR, 'transactions.jsonl');

// In-Memory Ring Buffer (holds the last 250 transactions for instant access)
const MAX_MEMORY_TX = 250;
const _txMemoryMap = new Map(); // tran_id -> txObject
const _txMemoryOrder = [];      // array of tran_ids in insertion order (newest first)

let _redis = null;
function getRedis() {
  if (!_redis && process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    try {
      _redis = Redis.fromEnv();
    } catch (e) {
      console.warn('[txLogger] Upstash init error:', e.message);
    }
  }
  return _redis;
}

/**
 * Ensure the logs directory exists
 */
function ensureLogDir() {
  try {
    if (!fs.existsSync(LOG_DIR)) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
    }
  } catch (err) {
    console.warn('[txLogger] Could not create logs directory:', err.message);
  }
}

/**
 * Append transaction entry to local disk JSON Lines log
 */
function appendToFile(entry) {
  try {
    ensureLogDir();
    const safeEntry = redactSecrets(entry);
    const line = JSON.stringify({
      ...safeEntry,
      _logged_at: new Date().toISOString()
    }) + '\n';
    fs.appendFileSync(JSONL_LOG_PATH, line, 'utf8');
  } catch (err) {
    console.warn('[txLogger] Disk log append failed:', err.message);
  }
}

/**
 * Store in memory ring buffer
 */
function storeInMemory(tx) {
  if (!tx || !tx.tran_id) return;
  _txMemoryMap.set(tx.tran_id, tx);
  const idx = _txMemoryOrder.indexOf(tx.tran_id);
  if (idx > -1) {
    _txMemoryOrder.splice(idx, 1);
  }
  _txMemoryOrder.unshift(tx.tran_id);
  while (_txMemoryOrder.length > MAX_MEMORY_TX) {
    const oldest = _txMemoryOrder.pop();
    _txMemoryMap.delete(oldest);
  }
}

/**
 * Record a newly initiated ABA PayWay transaction
 */
export async function recordTransactionCreated({
  tranId,
  reference,
  storeId,
  outlet,
  merchantId,
  amount,
  currency = 'USD',
  reqTime,
  items = [],
  endpointUsed = 'generate-qr',
  qrString = null,
  deeplink = null,
  abaResponse = null
}) {
  if (!tranId) return null;

  const now = new Date().toISOString();
  const tx = {
    tran_id: tranId,
    reference: reference || 'UNKNOWN',
    store_id: storeId || 'pos_default',
    outlet: outlet || 'Default Outlet',
    merchant_id: merchantId || '',
    amount: Number(amount || 0),
    currency: String(currency).toUpperCase(),
    req_time: reqTime || '',
    status: 'PENDING',
    created_at: now,
    updated_at: now,
    paid_at: null,
    endpoint_used: endpointUsed,
    qr_string: qrString || null,
    deeplink: deeplink || null,
    items: Array.isArray(items) ? items : [],
    aba_response: abaResponse || null,
    latest_check: null,
    events: [
      {
        time: now,
        event: 'CREATED',
        status: 'PENDING',
        message: `Transaction created for ${reference || 'order'} ($${amount} ${currency}) with tran_id=${tranId}`
      }
    ]
  };

  // 1. In-memory buffer
  storeInMemory(tx);

  // 2. Local disk JSONL log
  appendToFile({ action: 'CREATE', tx });

  // 3. Upstash Redis long-term storage
  const redis = getRedis();
  if (redis) {
    try {
      const EX_90_DAYS = 90 * 24 * 3600; // 7,776,000 seconds
      const cleanRef = String(reference || '').trim();

      const ops = [
        // Store full transaction object by tran_id
        redis.set(`payway_tx:${tranId}`, JSON.stringify(tx), { ex: EX_90_DAYS }),
        // Push to recent transactions list (capped at 500)
        redis.lpush('payway_tx_recent', tranId),
        redis.ltrim('payway_tx_recent', 0, 499)
      ];

      // Index by reference for fast lookup (e.g. "Order 00018-001-0005" -> tranId)
      if (cleanRef) {
        ops.push(redis.sadd(`payway_tx_by_ref:${cleanRef}`, tranId));
        ops.push(redis.expire(`payway_tx_by_ref:${cleanRef}`, EX_90_DAYS));
        // Also index normalized ref (lowercase, stripped of punctuation)
        const normRef = cleanRef.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (normRef && normRef !== cleanRef) {
          ops.push(redis.sadd(`payway_tx_by_norm_ref:${normRef}`, tranId));
          ops.push(redis.expire(`payway_tx_by_norm_ref:${normRef}`, EX_90_DAYS));
        }
      }

      // Index by storeId
      if (storeId) {
        ops.push(redis.lpush(`payway_tx_by_store:${storeId}`, tranId));
        ops.push(redis.ltrim(`payway_tx_by_store:${storeId}`, 0, 199));
      }

      await Promise.all(ops);
    } catch (err) {
      console.warn('[txLogger] Redis save error for created tx:', err.message);
    }
  }

  console.log(`[txLogger] 📝 Recorded new transaction: tran_id=${tranId} | ref=${reference} | $${amount} ${currency} | store=${storeId}`);
  return tx;
}

/**
 * Update transaction event and status (e.g. from Poller or Callback)
 */
export async function recordTransactionEvent({
  tranId,
  event,
  status = null,
  message = '',
  details = null
}) {
  if (!tranId) return null;

  const now = new Date().toISOString();
  let tx = await getTransaction(tranId);

  if (!tx) {
    tx = {
      tran_id: tranId,
      reference: details?.reference || 'UNKNOWN',
      store_id: details?.store_id || 'pos_default',
      status: status || 'PENDING',
      created_at: now,
      updated_at: now,
      events: []
    };
  }

  const prevStatus = tx.status;
  if (status) {
    tx.status = status;
  }
  tx.updated_at = now;

  if (status === 'SUCCESS' || status === 'PAID' || status === 'APPROVED') {
    if (!tx.paid_at) {
      tx.paid_at = now;
    }
  }

  if (details?.latest_check) {
    tx.latest_check = details.latest_check;
  }

  if (!Array.isArray(tx.events)) tx.events = [];
  tx.events.push({
    time: now,
    event: event || 'STATUS_UPDATE',
    status: status || tx.status,
    message: message || `Status updated to ${status || tx.status}`,
    details: details || null
  });

  // Keep events list trimmed to last 50 events per transaction
  if (tx.events.length > 50) {
    tx.events = tx.events.slice(-50);
  }

  // 1. In-memory buffer
  storeInMemory(tx);

  // 2. Disk log
  appendToFile({ action: 'EVENT', tranId, event, status, message, details });

  // 3. Upstash Redis
  const redis = getRedis();
  if (redis) {
    try {
      const EX_90_DAYS = 90 * 24 * 3600;
      await redis.set(`payway_tx:${tranId}`, JSON.stringify(tx), { ex: EX_90_DAYS });
    } catch (err) {
      console.warn('[txLogger] Redis update error:', err.message);
    }
  }

  console.log(`[txLogger] 🔄 [${event}] tran_id=${tranId}: ${prevStatus} → ${tx.status} (${message})`);
  return tx;
}

/**
 * Get full transaction by tran_id
 */
export async function getTransaction(tranId) {
  if (!tranId) return null;

  // 1. Check in-memory map
  if (_txMemoryMap.has(tranId)) {
    return _txMemoryMap.get(tranId);
  }

  // 2. Check Redis
  const redis = getRedis();
  if (redis) {
    try {
      const raw = await redis.get(`payway_tx:${tranId}`);
      if (raw) {
        const tx = typeof raw === 'string' ? JSON.parse(raw) : raw;
        storeInMemory(tx);
        return tx;
      }
    } catch (err) {
      console.warn('[txLogger] Redis get error:', err.message);
    }
  }

  return null;
}

/**
 * Search transactions by reference, tranId, storeId, status
 */
export async function searchTransactions({
  query = '',
  tranId = '',
  reference = '',
  storeId = '',
  status = '',
  limit = 50,
  offset = 0
}) {
  const cleanQ = (query || '').trim();
  const cleanTranId = (tranId || (cleanQ.includes('-') && !cleanQ.toLowerCase().startsWith('order') ? cleanQ : '')).trim();
  const cleanRef = (reference || (cleanQ && !cleanTranId ? cleanQ : '')).trim();

  // 1. Exact tranId search
  if (cleanTranId) {
    const directTx = await getTransaction(cleanTranId);
    if (directTx) {
      return {
        total: 1,
        results: [directTx]
      };
    }
  }

  const redis = getRedis();
  let candidateTranIds = [];

  // 2. Reference index lookup in Redis
  if (cleanRef && redis) {
    try {
      // Direct ref set
      const ids = await redis.smembers(`payway_tx_by_ref:${cleanRef}`);
      if (Array.isArray(ids) && ids.length > 0) {
        candidateTranIds.push(...ids);
      }

      // Normalized ref lookup
      const normRef = cleanRef.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (normRef) {
        const normIds = await redis.smembers(`payway_tx_by_norm_ref:${normRef}`);
        if (Array.isArray(normIds) && normIds.length > 0) {
          candidateTranIds.push(...normIds);
        }
      }
    } catch (err) {
      console.warn('[txLogger] Redis ref search error:', err.message);
    }
  }

  // 3. Fallback / general search: load from recent list
  if (candidateTranIds.length === 0) {
    if (redis) {
      try {
        if (storeId) {
          candidateTranIds = await redis.lrange(`payway_tx_by_store:${storeId}`, 0, 199);
        } else {
          candidateTranIds = await redis.lrange('payway_tx_recent', 0, 299);
        }
      } catch (err) {
        console.warn('[txLogger] Redis recent list error:', err.message);
      }
    }
    // Also merge from memory
    if (candidateTranIds.length === 0) {
      candidateTranIds = [..._txMemoryOrder];
    }
  }

  // Deduplicate IDs
  candidateTranIds = Array.from(new Set(candidateTranIds));

  // Fetch full transaction details
  const fetchPromises = candidateTranIds.map(id => getTransaction(id));
  const rawResults = await Promise.all(fetchPromises);
  let transactions = rawResults.filter(Boolean);

  // Apply filters
  if (cleanQ) {
    const qLower = cleanQ.toLowerCase();
    transactions = transactions.filter(t => {
      const tId = (t.tran_id || '').toLowerCase();
      const ref = (t.reference || '').toLowerCase();
      const out = (t.outlet || '').toLowerCase();
      const amt = String(t.amount || '');
      return tId.includes(qLower) || ref.includes(qLower) || out.includes(qLower) || amt.includes(qLower);
    });
  }

  if (storeId) {
    transactions = transactions.filter(t => t.store_id === storeId);
  }

  if (status) {
    const sLower = status.toLowerCase();
    transactions = transactions.filter(t => (t.status || '').toLowerCase() === sLower);
  }

  // Sort newest first
  transactions.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));

  const total = transactions.length;
  const paginated = transactions.slice(Number(offset || 0), Number(offset || 0) + Number(limit || 50));

  return {
    total,
    offset: Number(offset || 0),
    limit: Number(limit || 50),
    results: paginated
  };
}

