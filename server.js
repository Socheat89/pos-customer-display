/**
 * SK COSMETIC — POS Customer Display Production Server
 * Compatible with Docker / Coolify Self-Hosted, VPS, and Local Development.
 *
 * Security & Reliability Features:
 * - Binds explicitly to HOST (default 0.0.0.0) and PORT (default 3000)
 * - Trust proxy enabled for Coolify reverse proxy / Cloudflare Tunnel
 * - Strict security headers, CORS allowlist & CSRF origin validation
 * - Per-endpoint sliding-window rate limiting
 * - Non-leaking /health endpoint with lightweight cached Redis check
 * - Graceful shutdown on SIGTERM / SIGINT
 */

import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { Redis } from '@upstash/redis';

import orderHandler from './api/order.js';
import statusHandler from './api/status.js';
import resetHandler from './api/reset.js';
import callbackHandler from './api/callback.js';
import transactionsHandler from './api/transactions.js';
import {
  createPromotion,
  deletePromotion,
  getPublicPromotions,
  listAdminPromotions,
  servePromotionFile,
  updatePromotion
} from './api/promotions.js';
import { getStoreCredentials } from './api/credentials.js';
import { stopAllPaywayPollers } from './api/paywayPoller.js';
import {
  corsMiddleware,
  createRateLimiter,
  isAnyAuthConfigured,
  securityHeadersMiddleware
} from './api/security.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BODY_SIZE = process.env.MAX_BODY_SIZE || '10mb';

// Disable Express fingerprint header
app.disable('x-powered-by');

// Trust first reverse proxy hop (Coolify Traefik/Caddy + Cloudflare Tunnel)
app.set('trust proxy', 1);

// Global security headers & CORS policy
app.use(securityHeadersMiddleware);
app.use(corsMiddleware);

// Request body parsers
app.use(express.json({ limit: MAX_BODY_SIZE }));
app.use(express.urlencoded({ extended: true, limit: MAX_BODY_SIZE }));

// Rate limiters (tuned so 1s kiosk polling never gets throttled)
const statusLimiter = createRateLimiter({ windowMs: 60_000, max: 180, name: 'status' });
const writeLimiter = createRateLimiter({ windowMs: 60_000, max: 90, name: 'write' });
const callbackLimiter = createRateLimiter({ windowMs: 60_000, max: 60, name: 'callback' });
const auditLimiter = createRateLimiter({ windowMs: 60_000, max: 30, name: 'audit' });
const promoLimiter = createRateLimiter({ windowMs: 60_000, max: 60, name: 'promotions' });

// Lightweight cached Redis ping (avoids exhausting Upstash quota on frequent health checks)
let _redisHealthCache = { status: 'unconfigured', checkedAt: 0 };
let _healthRedis = null;
async function checkRedisStatus() {
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    return 'unconfigured';
  }
  const now = Date.now();
  if (now - _redisHealthCache.checkedAt < 60_000) {
    return _redisHealthCache.status;
  }
  try {
    if (!_healthRedis) _healthRedis = Redis.fromEnv();
    await _healthRedis.ping();
    _redisHealthCache = { status: 'connected', checkedAt: now };
  } catch (_) {
    _redisHealthCache = { status: 'error', checkedAt: now };
  }
  return _redisHealthCache.status;
}

// Non-leaking Health Check endpoint (used by Docker / Coolify health probes)
app.get('/health', async (req, res) => {
  const redisStatus = req.query?.check === 'redis'
    ? await checkRedisStatus()
    : (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN ? 'configured' : 'unconfigured');

  const ks2 = getStoreCredentials('pos_18');
  const nr3 = getStoreCredentials('pos_1');
  const ckd = getStoreCredentials('sk_ckd');

  res.setHeader('Cache-Control', 'no-store');
  const ok = redisStatus !== 'error';
  res.status(ok ? 200 : 503).json({
    status: ok ? 'OK' : 'DEGRADED',
    timestamp: new Date().toISOString(),
    uptime_seconds: Math.round(process.uptime()),
    redis: redisStatus,
    auth_configured: isAnyAuthConfigured(),
    outlets: {
      pos_18: { name: 'SK KS2', configured: ks2.isConfigured },
      pos_1: { name: 'SK NR3', configured: nr3.isConfigured },
      [ckd.storeId || 'sk_ckd']: { name: 'SK CKD', configured: ckd.isConfigured }
    }
  });
});

// API Routes
app.all('/api/order', writeLimiter, async (req, res) => {
  try {
    await orderHandler(req, res);
  } catch (err) {
    console.error('[server:error] /api/order:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.all('/api/status', statusLimiter, async (req, res) => {
  try {
    await statusHandler(req, res);
  } catch (err) {
    console.error('[server:error] /api/status:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.all('/api/reset', writeLimiter, async (req, res) => {
  try {
    await resetHandler(req, res);
  } catch (err) {
    console.error('[server:error] /api/reset:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.all('/api/callback', callbackLimiter, async (req, res) => {
  try {
    await callbackHandler(req, res);
  } catch (err) {
    console.error('[server:error] /api/callback:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.all(['/api/transactions', '/api/logs'], auditLimiter, async (req, res) => {
  try {
    await transactionsHandler(req, res);
  } catch (err) {
    console.error('[server:error] /api/transactions:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Promotion Posters API (public read + admin-authenticated CRUD)
app.get('/api/promotions/file/:filename', servePromotionFile);
app.get('/api/promotions/admin', promoLimiter, listAdminPromotions);
app.get('/api/promotions', statusLimiter, getPublicPromotions);
app.post('/api/promotions', promoLimiter, createPromotion);
app.patch('/api/promotions/:id', promoLimiter, updatePromotion);
app.post('/api/promotions/:id', promoLimiter, updatePromotion);
app.delete('/api/promotions/:id', promoLimiter, deletePromotion);

// Reject unknown /api/* routes with JSON 404 (never return HTML index page)
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

// Static files for Customer Display UI
const publicDir = path.join(__dirname, 'public');

// Dedicated route for Transaction Audit Dashboard (UI loads data via authenticated /api/transactions)
app.get(['/transactions', '/logs', '/audit'], (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'transactions.html'));
});

// Dedicated route for Promotion Posters Management Panel
app.get(['/promotions', '/posters', '/ads'], (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'promotions.html'));
});

app.use(express.static(publicDir, {
  etag: false,
  maxAge: 0,
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  }
}));

// Fallback to index.html for SPA routes / query params (Express 5 compatible)
app.use((req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// Start HTTP Server
const server = app.listen(PORT, HOST, () => {
  const ks2 = getStoreCredentials('pos_18');
  const nr3 = getStoreCredentials('pos_1');
  const ckd = getStoreCredentials('sk_ckd');
  const env = process.env.NODE_ENV || 'development';
  const authOk = isAnyAuthConfigured();

  console.log('====================================================');
  console.log(`SK COSMETIC Customer Display Server`);
  console.log(`Environment : ${env}`);
  console.log(`Listening   : http://${HOST}:${PORT}`);
  console.log(`Upstash     : ${process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN ? 'Configured' : 'Not configured (RAM mode)'}`);
  console.log(`API Auth    : ${authOk ? 'Enabled' : 'NOT CONFIGURED (set API_SECRET_KEY / DEVICE_TOKEN_*)'}`);
  console.log(`SK KS2 (pos_18) : ${ks2.isConfigured ? 'Configured' : 'Not configured'}`);
  console.log(`SK NR3 (pos_1)  : ${nr3.isConfigured ? 'Configured' : 'Not configured'}`);
  console.log(`SK CKD (${ckd.storeId || 'sk_ckd'}) : ${ckd.isConfigured ? 'Configured' : 'Pending configuration'}`);
  console.log('====================================================');
});

// Graceful shutdown for Docker / Coolify zero-downtime restarts
let isShuttingDown = false;
function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[server] Received ${signal}. Shutting down gracefully...`);

  stopAllPaywayPollers();

  server.close(() => {
    console.log('[server] HTTP server closed cleanly.');
    process.exit(0);
  });

  // Force exit if connections hang longer than 10 seconds
  setTimeout(() => {
    console.error('[server] Forced exit after shutdown timeout.');
    process.exit(1);
  }, 10_000).unref();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
