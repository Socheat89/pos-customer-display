/**
 * tests/security.test.js
 * ----------------------
 * Automated security, multi-store isolation, and endpoint hardening tests
 * using Node.js built-in test runner (zero external dependencies).
 *
 * Run with: node --test tests/security.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { csvEscape, redactSecrets, resolveCanonicalStoreId } from '../api/security.js';
import { getStoreCredentials } from '../api/credentials.js';

const TEST_PORT = 3987;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const TEST_PROMO_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-promo-test-'));

const TEST_ENV = {
  ...process.env,
  NODE_ENV: 'production',
  HOST: '127.0.0.1',
  PORT: String(TEST_PORT),
  APP_URL: 'https://display.skcosmetic.com',
  CORS_ALLOWED_ORIGINS: 'https://display.skcosmetic.com,https://staging-display.skcosmetic.com',
  API_SECRET_KEY: 'test-master-api-key-not-real-0001',
  ADMIN_API_KEY: 'test-admin-api-key-not-real-0002',
  DEVICE_TOKEN_POS_18: 'test-ks2-device-token-0018',
  DEVICE_TOKEN_POS_1: 'test-nr3-device-token-0001',
  STORE_ID_SK_CKD: 'pos_2',
  DEVICE_TOKEN_SK_CKD: 'test-ckd-device-token-0002',
  ABA_PAYWAY_MODE: 'sandbox',
  ABA_PAYWAY_MERCHANT_ID_POS_18: '',
  ABA_PAYWAY_PUBLIC_KEY_POS_18: '',
  ABA_PAYWAY_MERCHANT_ID_POS_1: '',
  ABA_PAYWAY_PUBLIC_KEY_POS_1: '',
  UPSTASH_REDIS_REST_URL: '',
  UPSTASH_REDIS_REST_TOKEN: '',
  PROMOTIONS_DIR: TEST_PROMO_DIR
};

let serverProc = null;

async function waitForServer(timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) return;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Test server failed to start within timeout');
}

test.before(async () => {
  serverProc = spawn(process.execPath, ['server.js'], {
    env: TEST_ENV,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForServer();
});

test.after(() => {
  if (serverProc && !serverProc.killed) {
    serverProc.kill('SIGTERM');
  }
  try { fs.rmSync(TEST_PROMO_DIR, { recursive: true, force: true }); } catch (_) {}
});

test('Unit: store credential isolation has zero cross-store fallback', () => {
  const prevEnv = { ...process.env };
  try {
    process.env.ABA_PAYWAY_MERCHANT_ID_POS_18 = 'KS2_ONLY';
    process.env.ABA_PAYWAY_PUBLIC_KEY_POS_18 = 'KS2_SECRET';
    delete process.env.ABA_PAYWAY_MERCHANT_ID_POS_1;
    delete process.env.ABA_PAYWAY_PUBLIC_KEY_POS_1;
    delete process.env.ABA_PAYWAY_MERCHANT_ID_SK_CKD;
    delete process.env.ABA_PAYWAY_PUBLIC_KEY_SK_CKD;
    process.env.STORE_ID_SK_CKD = 'pos_2';

    const ks2 = getStoreCredentials('pos_18');
    const nr3 = getStoreCredentials('pos_1');
    const ckd = getStoreCredentials('sk_ckd');

    assert.equal(ks2.isConfigured, true);
    assert.equal(ks2.merchantId, 'KS2_ONLY');
    assert.equal(nr3.isConfigured, false, 'NR3 must never inherit KS2 credentials');
    assert.equal(ckd.isConfigured, false, 'CKD must never inherit KS2 credentials');
    assert.equal(resolveCanonicalStoreId('ks2'), 'pos_18');
    assert.equal(resolveCanonicalStoreId('nr3'), 'pos_1');
    assert.equal(resolveCanonicalStoreId('ckd'), 'pos_2');
    assert.equal(resolveCanonicalStoreId('../bad'), null);
  } finally {
    process.env = prevEnv;
  }
});

test('Unit: redactSecrets & csvEscape protect logs and CSV exports', () => {
  const redacted = redactSecrets({
    api_key: 'super-secret',
    authorization: 'Bearer abc123',
    note: 'token=xyz999 ok'
  });
  assert.equal(redacted.api_key, '[REDACTED]');
  assert.equal(redacted.authorization, '[REDACTED]');
  assert.equal(redacted.note, 'token=[REDACTED] ok');
  assert.equal(csvEscape('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(csvEscape('Normal,Text'), '"Normal,Text"');
});

test('Health endpoint is non-leaking and sets security headers', async () => {
  const res = await fetch(`${BASE_URL}/health`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-powered-by'), null);
  const body = await res.text();
  assert.equal(body.includes('FAKE_KS2_MERCHANT'), false, 'Merchant ID must not leak');
  assert.equal(body.includes('FAKE_KS2_KEY'), false, 'API key must not leak');
  assert.equal(body.includes('test-master-api-key'), false, 'Secret must not leak');
  const data = JSON.parse(body);
  assert.equal(data.status, 'OK');
  assert.equal(data.outlets.pos_18.configured, false);
  assert.equal(data.outlets.pos_1.configured, false);
});

test('GET /api/reset is rejected with 405 Method Not Allowed', async () => {
  const res = await fetch(`${BASE_URL}/api/reset?store=pos_18`);
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'POST, OPTIONS');
});

test('Unauthenticated write & audit endpoints return 401', async () => {
  const resetRes = await fetch(`${BASE_URL}/api/reset?store=pos_18`, { method: 'POST' });
  assert.equal(resetRes.status, 401);

  const orderRes = await fetch(`${BASE_URL}/api/order`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ store_id: 'pos_18', amount_total: 10, items: [] })
  });
  assert.equal(orderRes.status, 401);

  const txRes = await fetch(`${BASE_URL}/api/transactions`);
  assert.equal(txRes.status, 401);

  const csvRes = await fetch(`${BASE_URL}/api/transactions?export=csv`);
  assert.equal(csvRes.status, 401);
});

test('Multi-store isolation: KS2 token cannot modify or reset NR3', async () => {
  // KS2 writes its own order
  const writeKs2 = await fetch(`${BASE_URL}/api/order`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Token': TEST_ENV.DEVICE_TOKEN_POS_18
    },
    body: JSON.stringify({
      store_id: 'pos_18',
      reference: 'KS2-ORDER-001',
      amount_total: 15.5,
      currency: 'USD',
      items: [{ name: 'Serum', qty: 1, price: 15.5 }],
      show_qr: false
    })
  });
  assert.equal(writeKs2.status, 200);

  // KS2 token tries to write to NR3 -> 403
  const crossWrite = await fetch(`${BASE_URL}/api/order`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Token': TEST_ENV.DEVICE_TOKEN_POS_18
    },
    body: JSON.stringify({
      store_id: 'pos_1',
      reference: 'ATTACK-NR3',
      amount_total: 99,
      items: [{ name: 'Hack', qty: 1, price: 99 }]
    })
  });
  assert.equal(crossWrite.status, 403);

  // KS2 token tries to reset NR3 -> 403
  const crossReset = await fetch(`${BASE_URL}/api/reset?store=pos_1`, {
    method: 'POST',
    headers: { 'X-Device-Token': TEST_ENV.DEVICE_TOKEN_POS_18 }
  });
  assert.equal(crossReset.status, 403);

  // KS2 token tries to reset all stores -> 403
  const resetAll = await fetch(`${BASE_URL}/api/reset?store=all`, {
    method: 'POST',
    headers: { 'X-Device-Token': TEST_ENV.DEVICE_TOKEN_POS_18 }
  });
  assert.equal(resetAll.status, 403);

  // Verify NR3 is completely untouched / IDLE (zero cross-store bleed)
  const nr3Status = await (await fetch(`${BASE_URL}/api/status?store=pos_1`)).json();
  assert.equal(nr3Status.status, 'IDLE');
  assert.notEqual(nr3Status.reference, 'KS2-ORDER-001');

  // Verify KS2 sees only its own order and NO diagnostic/merchant leak
  const ks2Status = await (await fetch(`${BASE_URL}/api/status?store=pos_18`)).json();
  assert.equal(ks2Status.reference, 'KS2-ORDER-001');
  assert.equal(ks2Status._diagnostic, undefined);
  assert.equal(ks2Status._payway_debug, undefined);
});

test('Unverified callback bypass & client-claimed QR SUCCESS are blocked', async () => {
  const bypassRes = await fetch(`${BASE_URL}/api/callback?store=pos_18&force=true&status=00`);
  assert.equal(bypassRes.status, 400);

  const clientSuccess = await fetch(`${BASE_URL}/api/order`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Token': TEST_ENV.DEVICE_TOKEN_POS_18
    },
    body: JSON.stringify({
      store_id: 'pos_18',
      reference: 'QR-SPOOF-01',
      amount_total: 25,
      qr_amount: 25,
      show_qr: true,
      status: 'SUCCESS',
      items: [{ name: 'Cream', qty: 1, price: 25 }]
    })
  });
  const payload = await clientSuccess.json();
  assert.equal(clientSuccess.status, 200);
  assert.notEqual(payload.status, 'SUCCESS', 'Client-claimed SUCCESS on QR order must be blocked');
  assert.equal(payload.status, 'PENDING');
});

test('CSRF blocks untrusted browser Origin on POST requests', async () => {
  const res = await fetch(`${BASE_URL}/api/reset?store=pos_18`, {
    method: 'POST',
    headers: {
      'Origin': 'https://evil-attacker.example',
      'X-Device-Token': TEST_ENV.DEVICE_TOKEN_POS_18
    }
  });
  assert.equal(res.status, 403);
});

test('Authenticated store-scoped POST /api/reset clears only that store', async () => {
  const okReset = await fetch(`${BASE_URL}/api/reset?store=pos_18`, {
    method: 'POST',
    headers: { 'X-Device-Token': TEST_ENV.DEVICE_TOKEN_POS_18 }
  });
  assert.equal(okReset.status, 200);
  const ks2Status = await (await fetch(`${BASE_URL}/api/status?store=pos_18`)).json();
  assert.equal(ks2Status.status, 'IDLE');
});

test('Admin key can access /api/transactions safely', async () => {
  const res = await fetch(`${BASE_URL}/api/transactions`, {
    headers: { 'X-Admin-Key': TEST_ENV.ADMIN_API_KEY }
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true);
  assert.ok(Array.isArray(data.results));
});

test('Promotions API enforces auth, magic bytes, store filtering, toggle, and delete', async () => {
  // Unauthenticated admin list and upload must fail with 401
  assert.equal((await fetch(`${BASE_URL}/api/promotions/admin`)).status, 401);
  assert.equal((await fetch(`${BASE_URL}/api/promotions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image_data_url: 'data:image/png;base64,iVBORw0KGgo=' })
  })).status, 401);

  // Spoofed non-image bytes must be rejected with 400
  const spoofRes = await fetch(`${BASE_URL}/api/promotions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Key': TEST_ENV.ADMIN_API_KEY
    },
    body: JSON.stringify({
      title: 'Evil HTML',
      image_data_url: `data:image/png;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`
    })
  });
  assert.equal(spoofRes.status, 400);

  // Upload valid 1x1 PNG targeted strictly to SK KS2 (pos_18)
  const validPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const createRes = await fetch(`${BASE_URL}/api/promotions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Key': TEST_ENV.ADMIN_API_KEY
    },
    body: JSON.stringify({
      title: 'December Sale KS2',
      stores: ['pos_18'],
      placement: 'both',
      duration_sec: 5,
      image_data_url: `data:image/png;base64,${validPngB64}`
    })
  });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()).promotion;
  assert.ok(created?.id);

  // Public list for KS2 includes it; NR3 does NOT see it
  const ks2List = (await (await fetch(`${BASE_URL}/api/promotions?store=pos_18`)).json()).promotions;
  const nr3List = (await (await fetch(`${BASE_URL}/api/promotions?store=pos_1`)).json()).promotions;
  assert.equal(ks2List.length, 1);
  assert.equal(nr3List.length, 0);

  // Serving uploaded image returns image/png + nosniff
  const imgRes = await fetch(`${BASE_URL}${created.url}`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');

  // Toggle OFF hides poster from public KS2 list
  const toggleRes = await fetch(`${BASE_URL}/api/promotions/${created.id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Key': TEST_ENV.ADMIN_API_KEY
    },
    body: JSON.stringify({ active: false })
  });
  assert.equal(toggleRes.status, 200);
  const ks2AfterOff = (await (await fetch(`${BASE_URL}/api/promotions?store=pos_18`)).json()).promotions;
  assert.equal(ks2AfterOff.length, 0);

  // Delete removes record and file
  const delRes = await fetch(`${BASE_URL}/api/promotions/${created.id}`, {
    method: 'DELETE',
    headers: { 'X-Admin-Key': TEST_ENV.ADMIN_API_KEY }
  });
  assert.equal(delRes.status, 200);
  assert.equal((await fetch(`${BASE_URL}${created.url}`)).status, 404);

  // Same-origin POST must pass CSRF even if CORS_ALLOWED_ORIGINS does not list host
  const sameOriginUrlRes = await fetch(`${BASE_URL}/api/promotions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Origin': `http://127.0.0.1:${TEST_PORT}`,
      'X-Forwarded-Host': `127.0.0.1:${TEST_PORT}`,
      'X-Admin-Key': TEST_ENV.ADMIN_API_KEY
    },
    body: JSON.stringify({
      title: 'External Link Promo',
      stores: ['all'],
      placement: 'idle',
      image_url: 'https://i.ibb.co/rRYJVdWQ/1.png'
    })
  });
  assert.equal(sameOriginUrlRes.status, 201);
  const urlPromo = (await sameOriginUrlRes.json()).promotion;
  assert.equal(urlPromo.source_type, 'url');
  assert.equal(urlPromo.url, 'https://i.ibb.co/rRYJVdWQ/1.png');

  // Block dangerous / private URLs (javascript:, localhost, private IP)
  const badUrlRes = await fetch(`${BASE_URL}/api/promotions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Key': TEST_ENV.ADMIN_API_KEY
    },
    body: JSON.stringify({ image_url: 'http://127.0.0.1:8000/secret.png' })
  });
  assert.equal(badUrlRes.status, 400);

  // Cleanup URL promo
  await fetch(`${BASE_URL}/api/promotions/${urlPromo.id}`, {
    method: 'DELETE',
    headers: { 'X-Admin-Key': TEST_ENV.ADMIN_API_KEY }
  });
});

test('Re-syncing an order preserves original tran_id when reusing cached QR', async () => {
  const first = await fetch(`${BASE_URL}/api/order`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Token': TEST_ENV.DEVICE_TOKEN_POS_18
    },
    body: JSON.stringify({
      store_id: 'pos_18',
      reference: 'REUSE-TX-01',
      amount_total: 12.5,
      qr_amount: 12.5,
      show_qr: true,
      qr_string: '000201010212FAKEQRSTRING1234',
      items: [{ name: 'Toner', qty: 1, price: 12.5 }]
    })
  });
  assert.equal(first.status, 200);
  const firstJson = await first.json();
  assert.ok(firstJson.tran_id);

  // Heartbeat / duplicate sync WITHOUT qr_string must reuse original tran_id
  const second = await fetch(`${BASE_URL}/api/order`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Token': TEST_ENV.DEVICE_TOKEN_POS_18
    },
    body: JSON.stringify({
      store_id: 'pos_18',
      reference: 'REUSE-TX-01',
      amount_total: 12.5,
      qr_amount: 12.5,
      show_qr: true,
      items: [{ name: 'Toner', qty: 1, price: 12.5 }]
    })
  });
  assert.equal(second.status, 200);
  const secondJson = await second.json();
  assert.equal(secondJson.tran_id, firstJson.tran_id, 'Reused QR MUST keep original PayWay tran_id');

  // Cleanup
  await fetch(`${BASE_URL}/api/reset?store=pos_18`, {
    method: 'POST',
    headers: { 'X-Device-Token': TEST_ENV.DEVICE_TOKEN_POS_18 }
  });
});
