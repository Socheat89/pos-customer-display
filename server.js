/**
 * POS Customer Display - Standalone Production Server
 * Compatible with cPanel (Node.js Selector / Phusion Passenger), VPS (PM2/Docker), and Local Dev.
 */

import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

// Import API route handlers
import orderHandler from './api/order.js';
import statusHandler from './api/status.js';
import resetHandler from './api/reset.js';
import callbackHandler from './api/callback.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
// cPanel / Phusion Passenger passes port via process.env.PORT
const PORT = process.env.PORT || 3000;

// Request body parsers (supports large image payloads up to 15MB)
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// Global CORS Middleware
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  next();
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'OK',
    uptime: process.uptime(),
    redis: Boolean(process.env.UPSTASH_REDIS_REST_URL),
    payway: Boolean(process.env.ABA_PAYWAY_MERCHANT_ID)
  });
});

// API Routes
app.all('/api/order', async (req, res) => {
  try {
    await orderHandler(req, res);
  } catch (err) {
    console.error('[server:error] /api/order:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Internal Server Error', message: err.message });
  }
});

app.all('/api/status', async (req, res) => {
  try {
    await statusHandler(req, res);
  } catch (err) {
    console.error('[server:error] /api/status:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Internal Server Error', message: err.message });
  }
});

app.all('/api/reset', async (req, res) => {
  try {
    await resetHandler(req, res);
  } catch (err) {
    console.error('[server:error] /api/reset:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Internal Server Error', message: err.message });
  }
});

app.all('/api/callback', async (req, res) => {
  try {
    await callbackHandler(req, res);
  } catch (err) {
    console.error('[server:error] /api/callback:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Internal Server Error', message: err.message });
  }
});

// Static files for Customer Display UI (HTML, CSS, JS, Images)
const publicDir = path.join(__dirname, 'public');
app.use(express.static(publicDir, {
  etag: false,
  maxAge: 0,
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  }
}));

// Fallback to index.html for Single Page routes / query params (Express 4 & 5 compatible)
app.use((req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// Start listening
app.listen(PORT, () => {
  console.log(`====================================================`);
  console.log(`🚀 POS Customer Display Server running on port ${PORT}`);
  console.log(`🌐 Public Directory: ${publicDir}`);
  console.log(`📡 Upstash Redis: ${process.env.UPSTASH_REDIS_REST_URL ? 'Configured' : 'Missing (Check .env)'}`);
  console.log(`💳 ABA PayWay: ${process.env.ABA_PAYWAY_MERCHANT_ID ? 'Configured' : 'Not configured'}`);
  console.log(`====================================================`);
});
