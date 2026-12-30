import { Redis } from '@upstash/redis';
import crypto from 'crypto';
import { startPaywayPoller, stopPaywayPoller } from './paywayPoller.js';
import { getStoreCredentials } from './credentials.js';
import { recordTransactionCreated } from './transactionLogger.js';
import {
  authorizeStoreWrite,
  buildMemoryKey,
  buildSessionKey,
  redactSecrets,
  resolveCanonicalStoreId,
  sanitizeStoreId
} from './security.js';

let _redis = null;
const _inFlightPaywayCalls = new Map();
function getRedis() {
  if (!_redis && process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    try {
      _redis = Redis.fromEnv();
    } catch (e) {
      console.warn('[order] Upstash init error:', e.message);
    }
  }
  return _redis;
}

/**
 * Format current date-time as YYYYMMDDHHmmss
 */
function getFormattedReqTime() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return (
    d.getFullYear() +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds())
  );
}

/**
 * 24-Slot Fixed Order Hash Specification for ABA PayWay Purchase API
 */
/**
 * 24-Slot Fixed Order Hash Specification for ABA PayWay Purchase API
 */
const PURCHASE_HASH_ORDER = [
  "req_time", "merchant_id", "tran_id", "amount", "items", "shipping",
  "firstname", "lastname", "email", "phone", "type", "payment_option",
  "return_url", "cancel_url", "continue_success_url", "return_deeplink",
  "currency", "custom_fields", "return_params", "payout", "lifetime",
  "additional_params", "google_pay_token", "skip_success_page"
];

/**
 * Call ABA PayWay Sandbox / Production API to create transaction and fetch KHQR string & image
 * Supports /payments/purchase (standard urlencoded POST)
 */
async function fetchABAPaywayQR({ storeId, reference, amount, currency, items }) {
  const creds = getStoreCredentials(storeId);
  const merchantId = creds.merchantId;
  const apiKey     = creds.apiKey;
  let apiUrl       = creds.apiUrl;

  if (!merchantId || !apiKey) {
    console.warn(`[payway] Missing ABA PayWay credentials for store=${storeId} (outlet=${creds.outlet})`);
    return { error: `Missing ABA PayWay Credentials in Environment for store ${storeId} (${creds.outlet})` };
  }

  const numAmount = Number(amount || 0);
  const formattedAmount = (currency === 'KHR' || currency === '116')
    ? String(Math.round(numAmount))
    : numAmount.toFixed(2);

  const pad = n => String(n).padStart(2, "0");
  const d = new Date();
  const req_time = `${d.getUTCFullYear()}${pad(d.getUTCMonth()+1)}${pad(d.getUTCDate())}` +
                   `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;

  // Sanitize reference for ABA PayWay (must be valid alphanumeric, max 20 chars, never empty or "-")
  let cleanRef = (reference || '').toString().trim();
  if (!cleanRef || cleanRef === '/' || cleanRef === '-' || cleanRef.toLowerCase() === 'pos-order' || cleanRef.toLowerCase() === 'order') {
    cleanRef = '';
  }

  let sanitized = cleanRef
    .replace(/[^a-zA-Z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 13);

  // ABA PayWay tran_id must be max 20 alphanumeric chars and UNIQUE per attempt.
  // Appending timestamp slice guarantees fresh transaction so past test payments never return stale APPROVED status.
  const timeSuffix = Date.now().toString().slice(-6);
  const tran_id = (sanitized && sanitized.length >= 2 && sanitized !== '-')
    ? `${sanitized}-${timeSuffix}`.slice(0, 20)
    : `POS-${Date.now().toString().slice(-8)}${Math.floor(10 + Math.random() * 90)}`.slice(0, 20);

  // Format items array for ABA PayWay spec ({name, quantity, price})
  // Exclude combo child lines whose prices are already included in their parent combo line.
  const paywayItems = (items || [])
    .filter(i => !i?.is_combo_child)
    .map(i => {
      const quantity = Number(i.qty || i.quantity || 1);
      const lineTotal = (i.line_total !== undefined && i.line_total !== null) ? Number(i.line_total) : null;
      const unitPrice = (lineTotal !== null && Number.isFinite(lineTotal) && quantity > 0)
        ? (lineTotal / quantity)
        : Number(i.price || 0);
      return {
        name: String(i.name || 'Item').replace(/^\d+\s*[\r\n]+/, '').trim(),
        quantity,
        price: Math.round(unitPrice * 100) / 100
      };
    })
    .filter(i => i.price > 0);
  const itemsSum = paywayItems.reduce((sum, it) => sum + (it.price * it.quantity), 0);
  let finalItems = paywayItems;
  // If items total differs from transaction amount (e.g. split payment: Cash + ABA or ACLEDA + ABA),
  // send a single order payment line matching exact transaction amount to ensure PayWay validation passes.
  if (finalItems.length === 0 || Math.abs(itemsSum - numAmount) > 0.01) {
    finalItems = [{ name: "Order Payment", quantity: 1, price: numAmount }];
  }
  const items_base64 = Buffer.from(JSON.stringify(finalItems)).toString('base64');

  // Callback / Return URL (configurable via APP_URL / SERVER_BASE_URL)
  const appBaseUrl = process.env.APP_URL || process.env.SERVER_BASE_URL || 'https://display.vvc.asia';
  const callbackUrl = `${appBaseUrl.replace(/\/+$/, '')}/api/callback?store=${encodeURIComponent(storeId)}`;

  // Auto-detect production host unless explicitly forced to sandbox via ABA_PAYWAY_MODE
  const mode = String(process.env.ABA_PAYWAY_MODE || '').trim().toLowerCase();
  const isInstoreMerchant = merchantId.toLowerCase().includes('instore');
  const isProd = mode === 'sandbox'
    ? false
    : ((apiUrl.includes('checkout.payway.com.kh') && !apiUrl.includes('checkout-sandbox')) || isInstoreMerchant);
  const baseHost = isProd ? 'https://checkout.payway.com.kh' : 'https://checkout-sandbox.payway.com.kh';
  const genQrUrl = `${baseHost}/api/payment-gateway/v1/payments/generate-qr`;

  let lastErrorDetails = null;

  // 1. Primary: Call ABA PayWay official /payments/generate-qr API (Attempt with callback_url)
  try {
    const paymentOption = 'abapay_khqr';
    const lifetime = String(process.env.PAYWAY_LIFETIME || '10');
    const qrImageTemplate = 'template3_color';
    const curr = currency || 'USD';

    // Callback URL for server-to-server pushback (must be HTTPS, publicly reachable, whitelisted)
    const callbackUrlBase64 = Buffer.from(callbackUrl).toString('base64');

    // Hash specification for generate-qr with callback_url:
    // req_time + merchant_id + tran_id + amount + items + '' + '' + '' + '' + '' + payment_option + callback_url + '' + currency + '' + '' + '' + lifetime + qr_image_template
    const hashStrWithCallback = req_time + merchantId + tran_id + formattedAmount + items_base64 +
      '' + '' + '' + '' + '' + paymentOption +
      callbackUrlBase64 + '' + curr + '' + '' + '' + lifetime + qrImageTemplate;

    const hashWithCallback = crypto.createHmac('sha512', apiKey).update(hashStrWithCallback).digest('base64');

    const payload = {
      req_time,
      merchant_id: merchantId,
      tran_id,
      amount: formattedAmount,
      currency: curr,
      payment_option: paymentOption,
      callback_url: callbackUrlBase64,
      lifetime: Number(lifetime),
      qr_image_template: qrImageTemplate,
      items: items_base64,
      hash: hashWithCallback
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);

    const res = await fetch(genQrUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    clearTimeout(timer);

    if (res.ok) {
      const data = await res.json();
      console.log(`[payway:generate-qr] Response for store=${storeId}:`, data?.status || data);
      if (data.qrImage || data.qrString) {
        let qrImg = data.qrImage || data.qr_image || null;
        if (qrImg && !qrImg.startsWith('data:') && !qrImg.startsWith('http')) {
          qrImg = `data:image/png;base64,${qrImg}`;
        }
        return {
          tran_id,
          qrString: data.qrString || data.qr_string || null,
          qrImage: qrImg,
          abapay_deeplink: data.abapay_deeplink || null,
          is_payway: true,
          endpoint_used: 'generate-qr'
        };
      } else {
        lastErrorDetails = {
          endpoint: genQrUrl,
          merchant_id: merchantId,
          status: data?.status || data,
          message: data?.description || data?.message || 'ABA returned status without QR'
        };
      }
    } else {
      const errText = await res.text().catch(() => '');
      let parsed = null;
      try { parsed = JSON.parse(errText); } catch (_) {}
      lastErrorDetails = {
        endpoint: genQrUrl,
        http_code: res.status,
        merchant_id: merchantId,
        status: parsed?.status || parsed || errText
      };
      console.warn(`[payway:generate-qr] HTTP ${res.status}:`, errText);
    }
  } catch (err) {
    console.warn('[payway:generate-qr] Error:', err.message);
    lastErrorDetails = { endpoint: genQrUrl, error: err.message };
  }

  // 1b. Secondary Attempt: generate-qr WITHOUT callback_url (in case callback URL domain is not whitelisted by ABA)
  try {
    const paymentOption = 'abapay_khqr';
    const lifetime = String(process.env.PAYWAY_LIFETIME || '10');
    const qrImageTemplate = 'template3_color';
    const curr = currency || 'USD';

    const hashStrNoCb = req_time + merchantId + tran_id + formattedAmount + items_base64 +
      '' + '' + '' + '' + '' + paymentOption +
      '' + '' + curr + '' + '' + '' + lifetime + qrImageTemplate;

    const hashNoCb = crypto.createHmac('sha512', apiKey).update(hashStrNoCb).digest('base64');

    const payloadNoCb = {
      req_time,
      merchant_id: merchantId,
      tran_id,
      amount: formattedAmount,
      currency: curr,
      payment_option: paymentOption,
      lifetime: Number(lifetime),
      qr_image_template: qrImageTemplate,
      items: items_base64,
      hash: hashNoCb
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);

    const res = await fetch(genQrUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(payloadNoCb),
      signal: controller.signal
    });
    clearTimeout(timer);

    if (res.ok) {
      const data = await res.json();
      console.log(`[payway:generate-qr:nocb] Response for store=${storeId}:`, data?.status || data);
      if (data.qrImage || data.qrString) {
        let qrImg = data.qrImage || data.qr_image || null;
        if (qrImg && !qrImg.startsWith('data:') && !qrImg.startsWith('http')) {
          qrImg = `data:image/png;base64,${qrImg}`;
        }
        return {
          tran_id,
          qrString: data.qrString || data.qr_string || null,
          qrImage: qrImg,
          abapay_deeplink: data.abapay_deeplink || null,
          is_payway: true,
          endpoint_used: 'generate-qr-nocb'
        };
      } else {
        lastErrorDetails = {
          endpoint: genQrUrl,
          merchant_id: merchantId,
          status: data?.status || data,
          message: data?.description || data?.message || 'ABA returned status without QR'
        };
      }
    }
  } catch (err) {
    console.warn('[payway:generate-qr:nocb] Error:', err.message);
  }

  // 2. Secondary: Fallback to /payments/purchase API
  try {
    const purchaseUrl = `${baseHost}/api/payment-gateway/v1/payments/purchase`;
    const formattedAmount = numAmount.toFixed(2);
    const f = {
      req_time,
      merchant_id:          merchantId,
      tran_id,
      amount:               formattedAmount,
      items:                items_base64,
      shipping:             '',
      firstname:            (creds.outlet || 'SK Store').slice(0, 30),
      lastname:             'POS',
      email:                'pos@skstore.com',
      phone:                '012345678',
      type:                 'purchase',
      payment_option:       'abapay_khqr',
      return_url:           callbackUrl,
      cancel_url:           '',
      continue_success_url: '',
      return_deeplink:      '',
      currency:             currency || 'USD',
      custom_fields:        '',
      return_params:        storeId,
      payout:               '',
      lifetime:             String(process.env.PAYWAY_LIFETIME || '10'),
      additional_params:    '',
      google_pay_token:     '',
      skip_success_page:    '',
    };

    const b4hash = PURCHASE_HASH_ORDER.map(k => (f[k] !== undefined && f[k] !== null ? String(f[k]) : '')).join('');
    f.hash = crypto.createHmac('sha512', apiKey).update(b4hash).digest('base64');

    const params = new URLSearchParams();
    Object.keys(f).forEach(k => {
      if (f[k] !== '') params.append(k, String(f[k]));
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);

    const res = await fetch(purchaseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: controller.signal
    });
    clearTimeout(timer);

    if (res.ok) {
      const data = await res.json();
      console.log(`[payway:purchase] Response for store=${storeId}:`, data?.status || data);
      let qrImg = data.qrImage || data.qr_image || null;
      if (qrImg && !qrImg.startsWith('data:') && !qrImg.startsWith('http')) {
        qrImg = `data:image/png;base64,${qrImg}`;
      }
      return {
        tran_id,
        qrString: data.qrString || data.qr_string || null,
        qrImage: qrImg,
        abapay_deeplink: data.abapay_deeplink || null,
        is_payway: true,
        endpoint_used: 'purchase'
      };
    }
  } catch (err) {
    console.warn('[payway:purchase] Error:', err.message);
  }

  return {
    error: 'Failed to fetch QR from ABA PayWay',
    details: lastErrorDetails,
    merchant_id_used: merchantId,
    endpoint_used: genQrUrl,
    tran_id
  };
}

/**
 * Calculate CRC16-CCITT (0x1021, init 0xFFFF) for EMVCo Bakong KHQR strings.
 */
function crc16(str) {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    crc ^= c << 8;
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

/**
 * Generate a 100% NBC Bakong EMVCo compliant KHQR String with valid CRC16 Checksum.
 */
function generateEMVCoKHQR({ storeId = 'pos_default', merchantName = '', city = "Phnom Penh", amount = 0, currency = "USD" }) {
  const creds = getStoreCredentials(storeId);
  const mName = merchantName || creds.merchantName || "SK COSMETIC";
  const isUSD = String(currency).toUpperCase() === "USD";
  const currencyCode = isUSD ? "840" : "116";
  const formattedAmount = Number(amount || 0).toFixed(2);

  // ABA Bank Merchant Tag 38
  const merchantTag = creds.merchantTag || "38580016A00000077000000101080002160002030005";

  let raw = "000201" +
            "010212" +
            merchantTag +
            "52045999" +
            `5303${currencyCode}`;

  if (amount > 0) {
    raw += `54${String(formattedAmount.length).padStart(2, '0')}${formattedAmount}`;
  }

  raw += "5802KH" +
         `59${String(mName.length).padStart(2, '0')}${mName}` +
         `60${String(city.length).padStart(2, '0')}${city}` +
         "6304";

  const checksum = crc16(raw);
  return raw + checksum;
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method === 'GET') {
    return res.status(200).json({
      success: true,
      message: 'Order API is online. Submit orders using authenticated POST.'
    });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const redis = getRedis();
    const payload = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});

    // Resolve store_id strictly from Query param, Body store_id, or Odoo config_id (no cross-store default!)
    let rawStore = req.query?.store || payload.store_id;
    if (!rawStore && payload.config_id) {
      const cfgId = Array.isArray(payload.config_id) ? payload.config_id[0] : payload.config_id;
      rawStore = `pos_${cfgId}`;
    }
    const storeId = resolveCanonicalStoreId(rawStore);
    if (!storeId) {
      return res.status(400).json({
        success: false,
        error: 'Missing or invalid store_id (expected e.g. pos_18, pos_1, or sk_ckd).'
      });
    }

    // Optional register_id for independent multi-register isolation within a store
    const rawRegister = req.query?.register || req.query?.register_id || payload.register_id || null;
    const registerId = rawRegister ? sanitizeStoreId(rawRegister) : null;
    if (rawRegister && !registerId) {
      return res.status(400).json({ success: false, error: 'Invalid register_id format.' });
    }

    // Authorize write strictly for this store (API_SECRET_KEY or per-store DEVICE_TOKEN_<STORE>)
    const auth = authorizeStoreWrite(req, storeId);
    if (!auth.ok) {
      return res.status(auth.status).json({ success: false, error: auth.error });
    }

    const memKey = buildMemoryKey(storeId, registerId);
    const redisKey = buildSessionKey(storeId, registerId);
    const creds = getStoreCredentials(storeId);
    const sessionTtlSec = Math.max(60, Number(process.env.SESSION_TTL_SECONDS || 1800));
    const lifetimeMinutes = Math.max(1, Number(process.env.PAYWAY_LIFETIME || 10));

    let rawRef = (payload.reference || payload.name || payload.pos_reference || payload._id || '').toString().trim();
    if (!rawRef || rawRef === '/' || rawRef === '-' || rawRef.toLowerCase() === 'pos-order' || rawRef.toLowerCase() === 'order') {
      rawRef = `POS-${Date.now().toString().slice(-6)}`;
    }
    const reference = rawRef;
    const amountTotal = Number(payload.amount_total !== undefined ? payload.amount_total : (payload.amount !== undefined ? payload.amount : 0));
    let rawQrAmount = payload.qr_amount !== undefined ? Number(payload.qr_amount) : 0;
    // Safety clamp: QR amount cannot exceed order total (prevents x2 bug)
    if (amountTotal > 0 && rawQrAmount > amountTotal) {
      console.warn(`[order] Clamping rawQrAmount ($${rawQrAmount}) to amountTotal ($${amountTotal})`);
      rawQrAmount = amountTotal;
    }
    const currency = payload.currency || (payload.currency_id === 1 ? 'USD' : (payload.currency_id === 143 ? 'KHR' : 'USD'));
    const items = Array.isArray(payload.items) ? payload.items : (Array.isArray(payload.order_lines) ? payload.order_lines : []);

    let reqStatus = (payload.status || 'ACTIVE').toUpperCase();
    const isPaymentMode = Boolean(payload.show_qr || payload.is_payment || payload.payment);
    // Determine the exact amount to charge for the QR code (supports split payments)
    const paywayAmount = (rawQrAmount > 0) ? rawQrAmount : amountTotal;

    // SECURITY: Never mark an order with an active KHQR/PayWay payment as SUCCESS purely from a
    // client-side payload. QR payments MUST be confirmed server-side via ABA PayWay check-transaction-2.
    if (reqStatus === 'SUCCESS') {
      const existingSlot = global._posMemorySessions?.get(memKey);
      const hasPendingQrPayment =
        isPaymentMode ||
        rawQrAmount > 0 ||
        Boolean(existingSlot && existingSlot.reference === reference && (existingSlot.show_qr || existingSlot.is_payway) && existingSlot.status !== 'SUCCESS');
      if (hasPendingQrPayment) {
        console.warn(`[order] Blocked unverified client-claimed SUCCESS for QR order ref=${reference} (slot=${memKey}); keeping PENDING.`);
        reqStatus = 'PENDING';
      }
    }

    // Guard: never let a delayed/heartbeat ACTIVE sync overwrite an already-CONFIRMED SUCCESS
    // for the exact same order reference & payment amount.
    if (!global._posMemorySessions) global._posMemorySessions = new Map();
    const existingForSlot = global._posMemorySessions.get(memKey) || null;
    if (
      existingForSlot &&
      existingForSlot.status === 'SUCCESS' &&
      existingForSlot.reference === reference &&
      Number(existingForSlot.qr_amount !== undefined ? existingForSlot.qr_amount : existingForSlot.amount_total) === paywayAmount &&
      reqStatus !== 'SUCCESS' &&
      (Date.now() - Number(existingForSlot.updated_at || 0)) < 15_000
    ) {
      console.log(`[order] Preserving confirmed SUCCESS for slot=${memKey}, ref=${reference} (ignoring stale ACTIVE heartbeat).`);
      return res.status(200).json({
        success: true,
        store_id: storeId,
        register_id: registerId || null,
        outlet: creds.outlet,
        status: 'SUCCESS',
        reference,
        tran_id: existingForSlot.paid_tran_id || existingForSlot.tran_id || null,
        amount: paywayAmount,
        currency,
        is_payway: true
      });
    }

    // 1. Direct qrString / qrImage from payload
    let qrString = payload.qrString || payload.qr_string || payload.qr_code || payload.qr || null;
    let qrImage  = payload.qrImage || payload.qr_image || null;
    let deeplink = payload.abapay_deeplink || null;
    let isPayway = Boolean(qrString || qrImage);
    let paywayDebug = null;
    let paywayRes = null;
    let reusedTranId = null;
    let reusedExpiresAt = null;
    let reusedExistingTx = false;

    // In-memory mutex: prevents duplicate simultaneous PayWay API calls for the same slot, reference & QR amount
    const paywayKey = `${memKey}_${reference}_${paywayAmount}`;

    // Fast cache check (strictly scoped to this store+register slot; preserves ORIGINAL tran_id!)
    if (reqStatus !== 'SUCCESS' && !qrString && !qrImage && paywayAmount > 0 && isPaymentMode) {
      try {
        let prev = existingForSlot;
        if (!prev && redis) {
          const prevRaw = await redis.get(redisKey);
          if (prevRaw) {
            prev = typeof prevRaw === 'string' ? JSON.parse(prevRaw) : prevRaw;
          }
        }
        if (prev && prev.reference === reference && prev.tran_id && prev.status !== 'SUCCESS' && prev.status !== 'EXPIRED') {
          const prevAmt = Number(prev.qr_amount !== undefined ? prev.qr_amount : prev.amount_total);
          const notExpired = !prev.qr_expires_at || Date.now() < Number(prev.qr_expires_at);
          if (prevAmt === paywayAmount && notExpired && (prev.is_payway && (prev.qr_image || prev.qr_string))) {
            qrString = prev.qr_string;
            qrImage  = prev.qr_image;
            deeplink = prev.abapay_deeplink;
            isPayway = true;
            paywayDebug = prev._payway_debug || null;
            reusedTranId = prev.tran_id;
            reusedExpiresAt = prev.qr_expires_at || null;
            reusedExistingTx = true;
            console.log(`[order] Reusing active PayWay QR + tran_id=${reusedTranId} for slot=${memKey} (ref=${reference}, amount=${paywayAmount})`);
          }
        }
      } catch (_) {}
    }

    // 2. Dynamic KHQR via ABA PayWay Sandbox / Production API (deduplicated via in-memory mutex)
    if (reqStatus !== 'SUCCESS' && !isPayway && paywayAmount > 0 && isPaymentMode) {
      if (_inFlightPaywayCalls.has(paywayKey)) {
        console.log(`[order] Awaiting existing in-flight PayWay generation for ref=${reference} (amount=${paywayAmount})`);
        paywayRes = await _inFlightPaywayCalls.get(paywayKey);
      } else {
        const promise = fetchABAPaywayQR({
          storeId,
          reference,
          amount: paywayAmount,
          currency,
          items,
        });
        _inFlightPaywayCalls.set(paywayKey, promise);
        try {
          paywayRes = await promise;
        } finally {
          _inFlightPaywayCalls.delete(paywayKey);
        }
      }

      if (paywayRes) {
        paywayDebug = paywayRes;
        if (paywayRes.qrString || paywayRes.qrImage) {
          qrString = paywayRes.qrString;
          qrImage  = paywayRes.qrImage;
          deeplink = paywayRes.abapay_deeplink;
          isPayway = true;
        }
      }
    }

    // 3. Dynamic EMVCo KHQR fallback only if PayWay failed or is unavailable
    if (reqStatus !== 'SUCCESS' && !qrString && !qrImage && paywayAmount > 0 && isPaymentMode) {
      qrString = generateEMVCoKHQR({
        storeId,
        merchantName: creds.merchantName,
        city: 'Phnom Penh',
        amount: paywayAmount,
        currency: currency,
      });
    }

    // 4. Fallback only if amount is 0 and default string is provided
    if (reqStatus !== 'SUCCESS' && !qrString && !qrImage && process.env.DEFAULT_KHQR_STRING) {
      qrString = process.env.DEFAULT_KHQR_STRING;
    }

    // CRITICAL: Preserve original PayWay tran_id when reusing a cached QR so polling tracks the REAL transaction!
    const tran_id_used = reusedTranId || paywayRes?.tran_id || (() => {
      const s = String(reference || `T${Date.now()}`).replace(/[^a-zA-Z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 13);
      const timeSuffix = Date.now().toString().slice(-6);
      return (s && s.length >= 2 && s !== '-') ? `${s}-${timeSuffix}`.slice(0, 20) : `POS-${Date.now().toString().slice(-8)}`;
    })();

    // Standardize isolated session data (with strict expiration TTLs)
    const now = Date.now();
    const qrExpiresAt = (reqStatus !== 'SUCCESS' && isPaymentMode && (qrString || qrImage))
      ? (reusedExpiresAt || (now + (lifetimeMinutes * 60 * 1000)))
      : null;

    const sessionData = {
      status: reqStatus,
      store_id: storeId,
      register_id: registerId || null,
      outlet: creds.outlet,
      name: reference,
      reference: reference,
      tran_id: tran_id_used,
      amount_total: amountTotal,
      qr_amount: paywayAmount,
      currency: currency,
      items: items,
      qr_string: reqStatus === 'SUCCESS' ? null : qrString,
      qr_image: reqStatus === 'SUCCESS' ? null : qrImage,
      abapay_deeplink: reqStatus === 'SUCCESS' ? null : deeplink,
      is_payway: isPayway,
      show_qr: reqStatus === 'SUCCESS' ? false : isPaymentMode,
      qr_expires_at: qrExpiresAt,
      updated_at: now,
      _payway_debug: redactSecrets(paywayDebug)
    };

    // Strict isolated in-memory sync (NEVER writes to shared pos_default!)
    if (!global._posMemorySessions) global._posMemorySessions = new Map();
    global._posMemorySessions.set(memKey, sessionData);

    // Best-effort Redis saves with TTL expiration
    if (redis) {
      try {
        const redisSaves = [
          redis.set(redisKey, JSON.stringify(sessionData), { ex: sessionTtlSec })
        ];
        if (tran_id_used) {
          redisSaves.push(redis.set(`payway_tran_${tran_id_used}`, storeId, { ex: 3600 }));
        }
        if (reference) {
          redisSaves.push(redis.set(`payway_ref_${reference}`, storeId, { ex: 3600 }));
        }
        await Promise.all(redisSaves);
      } catch (redisErr) {
        console.warn(`[order] Redis save skipped (in-memory sync active):`, redisErr.message);
      }
    }

    // Audit Log & Long-Term Storage: Record NEW transaction for ABA PayWay investigation
    if (isPaymentMode && !reusedExistingTx && tran_id_used && paywayAmount > 0) {
      recordTransactionCreated({
        tranId: tran_id_used,
        reference,
        storeId,
        outlet: creds.outlet,
        merchantId: creds.merchantId,
        amount: paywayAmount,
        currency,
        reqTime: getFormattedReqTime(),
        items,
        endpointUsed: paywayRes?.endpoint_used || (isPayway ? 'payway' : 'emvco'),
        qrString,
        deeplink,
        abaResponse: redactSecrets(paywayDebug)
      }).catch(err => console.warn('[order] Transaction audit log error:', err.message));
    }

    console.log(`[order] Saved isolated session slot=${memKey} (${creds.outlet}), status=${reqStatus}, show_qr=${isPaymentMode}, total=${amountTotal}, ref=${reference}, tran_id=${tran_id_used}${reusedExistingTx ? ' (reused)' : ''}`);

    // Manage strict 3000ms server-side ABA PayWay background poller
    if (reqStatus === 'SUCCESS' || !isPaymentMode) {
      // Stop any stale poller when payment is complete, order changed, or cashier left QR screen
      stopPaywayPoller(registerId ? memKey : storeId);
      if (tran_id_used) stopPaywayPoller(tran_id_used);
    } else if (isPaymentMode && isPayway && tran_id_used) {
      startPaywayPoller({ storeId, registerId, tranId: tran_id_used });
    }

    return res.status(200).json({
      success: true,
      store_id: storeId,
      register_id: registerId || null,
      outlet: creds.outlet,
      status: reqStatus,
      reference: reference,
      tran_id: tran_id_used,
      amount: paywayAmount,
      currency: currency,
      qr_expires_at: qrExpiresAt,
      is_payway: isPayway
    });
  } catch (err) {
    console.error('[order] Error:', err.message);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
}

