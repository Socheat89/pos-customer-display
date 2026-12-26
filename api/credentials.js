/**
 * api/credentials.js
 * -------------------
 * Resolves ABA PayWay API credentials and merchant details per outlet / store.
 *
 * Supported Outlets (strictly isolated — zero cross-store fallback):
 *   - SK KS2 -> store: pos_18 (aliases: 18, ks2, sk_ks2)
 *   - SK NR3 -> store: pos_1  (aliases: 1, nr3, sk_nr3)
 *   - SK CKD -> store: configured via STORE_ID_SK_CKD (aliases: ckd, sk_ckd)
 */

/**
 * Searches process.env for any matching key pattern.
 * Handles exact match, accidental whitespace, case-insensitivity, and underscore variance.
 */
export function findEnv(possibleKeys) {
  if (!process.env || typeof process.env !== 'object') {
    return { value: '', matchedKey: null };
  }

  for (const k of possibleKeys) {
    if (process.env[k] !== undefined) {
      const val = String(process.env[k]).trim();
      if (val !== '') {
        return { value: val, matchedKey: k };
      }
    }
  }

  const envEntries = Object.entries(process.env);
  for (const target of possibleKeys) {
    const cleanTarget = target.toLowerCase().replace(/[^a-z0-9]/g, '');
    for (const [actualKey, actualVal] of envEntries) {
      if (actualVal === undefined || actualVal === null) continue;
      const cleanActual = String(actualKey).trim().toLowerCase().replace(/[^a-z0-9]/g, '');
      if (cleanActual === cleanTarget) {
        const val = String(actualVal).trim();
        if (val !== '') {
          return { value: val, matchedKey: actualKey };
        }
      }
    }
  }

  return { value: '', matchedKey: null };
}

/**
 * Resolve ABA PayWay API endpoint URL strictly for the store's environment.
 */
function resolveApiUrl(merchantId) {
  const explicitUrl = findEnv(['ABA_PAYWAY_API_URL']).value;
  const mode = findEnv(['ABA_PAYWAY_MODE']).value.toLowerCase();
  const isInstoreProd = String(merchantId || '').toLowerCase().includes('instore');

  if (mode === 'sandbox') {
    return explicitUrl && explicitUrl.includes('sandbox')
      ? explicitUrl
      : 'https://checkout-sandbox.payway.com.kh/api/payment-gateway/v1/payments/generate-qr';
  }

  if (
    !explicitUrl ||
    (isInstoreProd && explicitUrl.includes('checkout-sandbox')) ||
    explicitUrl.endsWith('/payments/purchase')
  ) {
    return 'https://checkout.payway.com.kh/api/payment-gateway/v1/payments/generate-qr';
  }

  return explicitUrl;
}

export function getStoreCredentials(storeId) {
  const rawStore = String(storeId || '').trim();
  const normalized = rawStore.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const configuredCkdId = findEnv(['STORE_ID_SK_CKD']).value.toLowerCase().replace(/[^a-z0-9_-]/g, '');

  const isKS2 =
    normalized === 'pos_18' ||
    normalized === '18' ||
    normalized === 'sk_ks2' ||
    normalized === 'ks2';

  const isNR3 =
    normalized === 'pos_1' ||
    normalized === '1' ||
    normalized === 'sk_nr3' ||
    normalized === 'nr3';

  const isCKD =
    normalized === 'sk_ckd' ||
    normalized === 'ckd' ||
    (configuredCkdId && normalized === configuredCkdId);

  let merchantId = '';
  let apiKey = '';
  let merchantName = '';
  let merchantTag = '';
  let outletName = '';
  let canonicalStore = rawStore || '';
  let matchedMerchantKey = null;
  let matchedApiKey = null;

  if (isKS2) {
    outletName = 'SK KS2';
    canonicalStore = 'pos_18';

    const mRes = findEnv([
      'ABA_PAYWAY_MERCHANT_ID_POS_18',
      'ABA_PAYWAY_MERCHANT_ID_POS18',
      'ABA_PAYWAY_POS_18_MERCHANT_ID',
      'ABA_PAYWAY_MERCHANT_ID_KS2',
      'ABA_PAYWAY_KS2_MERCHANT_ID',
      'ABA_PAYWAY_MERCHANT_ID_18',
      'MERCHANT_ID_POS_18',
      'MERCHANT_ID_KS2'
    ]);
    merchantId = mRes.value;
    matchedMerchantKey = mRes.matchedKey;

    const kRes = findEnv([
      'ABA_PAYWAY_PUBLIC_KEY_POS_18',
      'ABA_PAYWAY_PUBLIC_KEY_POS18',
      'ABA_PAYWAY_API_KEY_POS_18',
      'ABA_PAYWAY_API_KEY_POS18',
      'ABA_PAYWAY_POS_18_PUBLIC_KEY',
      'ABA_PAYWAY_POS_18_API_KEY',
      'ABA_PAYWAY_PUBLIC_KEY_KS2',
      'ABA_PAYWAY_KS2_PUBLIC_KEY',
      'ABA_PAYWAY_API_KEY_KS2',
      'ABA_PAYWAY_KS2_API_KEY',
      'ABA_PAYWAY_PUBLIC_KEY_18',
      'ABA_PAYWAY_API_KEY_18',
      'PUBLIC_KEY_POS_18',
      'API_KEY_POS_18'
    ]);
    apiKey = kRes.value;
    matchedApiKey = kRes.matchedKey;

    merchantName = findEnv([
      'MERCHANT_NAME_POS_18',
      'ABA_PAYWAY_KS2_MERCHANT_NAME',
      'MERCHANT_NAME_KS2'
    ]).value || 'SK KS2';

    merchantTag = findEnv([
      'ABA_KHQR_MERCHANT_TAG_POS_18',
      'ABA_KHQR_MERCHANT_TAG_KS2',
      'ABA_KHQR_MERCHANT_TAG'
    ]).value || '38580016A00000077000000101080002160002030005';
  } else if (isNR3) {
    outletName = 'SK NR3';
    canonicalStore = 'pos_1';

    const mRes = findEnv([
      'ABA_PAYWAY_MERCHANT_ID_POS_1',
      'ABA_PAYWAY_MERCHANT_ID_POS1',
      'ABA_PAYWAY_POS_1_MERCHANT_ID',
      'ABA_PAYWAY_MERCHANT_ID_NR3',
      'ABA_PAYWAY_NR3_MERCHANT_ID',
      'ABA_PAYWAY_MERCHANT_ID_1',
      'MERCHANT_ID_POS_1',
      'MERCHANT_ID_NR3'
    ]);
    merchantId = mRes.value;
    matchedMerchantKey = mRes.matchedKey;

    const kRes = findEnv([
      'ABA_PAYWAY_PUBLIC_KEY_POS_1',
      'ABA_PAYWAY_PUBLIC_KEY_POS1',
      'ABA_PAYWAY_API_KEY_POS_1',
      'ABA_PAYWAY_API_KEY_POS1',
      'ABA_PAYWAY_POS_1_PUBLIC_KEY',
      'ABA_PAYWAY_POS_1_API_KEY',
      'ABA_PAYWAY_PUBLIC_KEY_NR3',
      'ABA_PAYWAY_NR3_PUBLIC_KEY',
      'ABA_PAYWAY_API_KEY_NR3',
      'ABA_PAYWAY_NR3_API_KEY',
      'ABA_PAYWAY_PUBLIC_KEY_1',
      'ABA_PAYWAY_API_KEY_1',
      'PUBLIC_KEY_POS_1',
      'API_KEY_POS_1'
    ]);
    apiKey = kRes.value;
    matchedApiKey = kRes.matchedKey;

    merchantName = findEnv([
      'MERCHANT_NAME_POS_1',
      'ABA_PAYWAY_NR3_MERCHANT_NAME',
      'MERCHANT_NAME_NR3'
    ]).value || 'SK NR3';

    merchantTag = findEnv([
      'ABA_KHQR_MERCHANT_TAG_POS_1',
      'ABA_KHQR_MERCHANT_TAG_NR3',
      'ABA_KHQR_MERCHANT_TAG'
    ]).value || '38580016A00000077000000101080002160002030005';
  } else if (isCKD) {
    outletName = 'SK CKD';
    canonicalStore = findEnv(['STORE_ID_SK_CKD']).value || 'sk_ckd';
    const upperCkd = canonicalStore.toUpperCase().replace(/[^A-Z0-9]/g, '_');

    const mRes = findEnv([
      `ABA_PAYWAY_MERCHANT_ID_${upperCkd}`,
      'ABA_PAYWAY_MERCHANT_ID_SK_CKD',
      'ABA_PAYWAY_MERCHANT_ID_CKD',
      'ABA_PAYWAY_CKD_MERCHANT_ID',
      'MERCHANT_ID_CKD'
    ]);
    merchantId = mRes.value;
    matchedMerchantKey = mRes.matchedKey;

    const kRes = findEnv([
      `ABA_PAYWAY_PUBLIC_KEY_${upperCkd}`,
      `ABA_PAYWAY_API_KEY_${upperCkd}`,
      'ABA_PAYWAY_PUBLIC_KEY_SK_CKD',
      'ABA_PAYWAY_API_KEY_SK_CKD',
      'ABA_PAYWAY_PUBLIC_KEY_CKD',
      'ABA_PAYWAY_API_KEY_CKD',
      'ABA_PAYWAY_CKD_PUBLIC_KEY',
      'ABA_PAYWAY_CKD_API_KEY'
    ]);
    apiKey = kRes.value;
    matchedApiKey = kRes.matchedKey;

    merchantName = findEnv([
      `MERCHANT_NAME_${upperCkd}`,
      'MERCHANT_NAME_SK_CKD',
      'MERCHANT_NAME_CKD'
    ]).value || 'SK CKD';

    merchantTag = findEnv([
      `ABA_KHQR_MERCHANT_TAG_${upperCkd}`,
      'ABA_KHQR_MERCHANT_TAG_CKD',
      'ABA_KHQR_MERCHANT_TAG'
    ]).value || '38580016A00000077000000101080002160002030005';
  } else if (rawStore) {
    // Dynamic lookup strictly scoped to the provided store ID (NO fallback to another store!)
    const upperStore = rawStore.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    outletName = rawStore;

    const mRes = findEnv([`ABA_PAYWAY_MERCHANT_ID_${upperStore}`]);
    merchantId = mRes.value;
    matchedMerchantKey = mRes.matchedKey;

    const kRes = findEnv([
      `ABA_PAYWAY_PUBLIC_KEY_${upperStore}`,
      `ABA_PAYWAY_API_KEY_${upperStore}`
    ]);
    apiKey = kRes.value;
    matchedApiKey = kRes.matchedKey;

    merchantName = findEnv([`MERCHANT_NAME_${upperStore}`]).value || 'SK COSMETIC';
    merchantTag = findEnv([
      `ABA_KHQR_MERCHANT_TAG_${upperStore}`,
      'ABA_KHQR_MERCHANT_TAG'
    ]).value || '38580016A00000077000000101080002160002030005';
  } else {
    outletName = 'Unassigned Outlet';
  }

  return {
    storeId: canonicalStore,
    rawStoreId: rawStore,
    outlet: outletName,
    merchantId: String(merchantId || '').trim(),
    apiKey: String(apiKey || '').trim(),
    apiUrl: resolveApiUrl(merchantId),
    merchantName: String(merchantName || '').trim(),
    merchantTag: String(merchantTag || '').trim(),
    matchedMerchantKey,
    matchedApiKey,
    isConfigured: Boolean(String(merchantId || '').trim() && String(apiKey || '').trim())
  };
}
