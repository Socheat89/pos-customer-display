# សុវត្ថិភាពប្រព័ន្ធ (SECURITY.md)

ឯកសារនេះសង្ខេបយន្តការសុវត្ថិភាពទាំងអស់ដែលបានអនុវត្តក្នុង **SK COSMETIC Customer Display System**។

---

## ១. Multi-Store & Multi-Register Isolation

- **លុបចោល `pos_default` cross-store bleed ទាំងស្រុង៖**
  - កាលពីមុន `order.js`, `callback.js`, `reset.js`, និង `paywayPoller.js` សរសេរជាន់គ្នាទៅ `pos_default` ដែលអាចធ្វើឱ្យសាខា **SK KS2 (`pos_18`)** និង **SK NR3 (`pos_1`)** លេចធ្លាយទិន្នន័យឆ្លងគ្នា។
  - ឥឡូវ session នីមួយៗត្រូវញែកដាច់ដោយ key `pos_session_<store_id>` (ឬ `pos_session_<store_id>__reg_<register_id>` សម្រាប់បញ្ជរច្រើន)។
- **ការផ្ទៀងផ្ទាត់សិទ្ធិតាមសាខា (Per-Store Device Token):**
  - `DEVICE_TOKEN_POS_18` អនុញ្ញាតឱ្យសរសេរ និង reset តែ `pos_18` ប៉ុណ្ណោះ — **បើព្យាយាមប៉ះ `pos_1` នឹងទទួលបាន HTTP `403 Forbidden`**។
  - `DEVICE_TOKEN_POS_1` អនុញ្ញាតតែ `pos_1` ប៉ុណ្ណោះ។
  - `DEVICE_TOKEN_SK_CKD` អនុញ្ញាតតែ `sk_ckd` (ឬ `STORE_ID_SK_CKD`) ប៉ុណ្ណោះ។
  - Store ID មិនត្រូវបានប្រើជា Authentication ឡើយ!
- **Customer Display ជា Read-Only ទាំងស្រុង៖**
  - `public/js/app.js` ហៅតែ `GET /api/status?store=<id>` ប៉ុណ្ណោះ។
  - មិនមាន write credential, reset call, ឬ merchant secret ណាមួយក្នុង frontend ឡើយ។
- **Session & QR Expiration:**
  - កូដ QR ផុតកំណត់ដោយស្វ័យប្រវត្តិក្រោយ `PAYWAY_LIFETIME` (default `10` នាទី) ហើយ backend លុប `qr_string`, `qr_image`, `abapay_deeplink` ចេញភ្លាមៗ។
  - Order ចាស់ និងផ្ទាំង `SUCCESS` ត្រូវសម្អាតដោយស្វ័យប្រវត្តិក្រោយ `SESSION_TTL_SECONDS` (`1800s`) / `SUCCESS_DISPLAY_TTL_SECONDS` (`120s`) ដើម្បីកុំឱ្យលេចឡើងលើអេក្រង់អតិថិជនបន្ទាប់។

---

## ២. ការការពារ Endpoints និងការបញ្ជាក់ការទូទាត់ (Payment Integrity)

| Endpoint | Method | សិទ្ធិ (Auth) | Rate Limit / 1m | កំណត់ចំណាំសុវត្ថិភាព |
|---|---|---|---|---|
| `/health` | `GET` | Public | - | មិនលេចធ្លាយ `merchantId`, tokens, ឬ API keys |
| `/api/status` | `GET` | Public (Read-only) | 180 req | Sanitized display payload, `Cache-Control: no-store` |
| `/api/order` | `POST` | `API_SECRET_KEY` ឬ Store `DEVICE_TOKEN_*` | 90 req | Reject cross-store write; Block client-claimed `SUCCESS` លើ QR order |
| `/api/reset` | **`POST` Only** | `API_SECRET_KEY` ឬ Store `DEVICE_TOKEN_*` (`ADMIN_API_KEY` សម្រាប់ `store=all`) | 90 req | `GET /api/reset` ត្រូវបានបិទ (`405 Method Not Allowed`) |
| `/api/callback` | `GET`/`POST` | Server-side ABA verification | 60 req | **លុបចោល** `force=true`, `test=true`, `set_success=true`! ផ្ទៀងផ្ទាត់ផ្ទាល់ជាមួយ ABA `check-transaction-2` ជានិច្ច |
| `/api/transactions`, `/api/logs` | `GET`/`POST` | `ADMIN_API_KEY` ឬ `API_SECRET_KEY` | 30 req | Redact secrets; CSV formula-injection protection |

- **Timing-safe Token Comparison:** ប្រើ `crypto.timingSafeEqual` ដើម្បីការពារ timing attacks។
- **CORS Allowlist & CSRF Protection:** កំណត់តាម `CORS_ALLOWED_ORIGINS` (បិទ wildcard `*` ក្នុង Production) និង reject browser POST ពី untrusted `Origin`។
- **Security Headers:** `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, `Permissions-Policy`, `HSTS` (Production), និងបិទ `X-Powered-By`។
- **Log Redaction:** `redactSecrets()` លុប `api_key`, `secret`, `token`, `password`, `authorization`, `hash` មុនសរសេរចូល `logs/transactions.jsonl` ឬ API responses។

---

## ៣. Container & Host Hardening

- **Node.js 24 LTS Alpine** (multi-stage build, `npm ci --omit=dev`, minimal attack surface)
- **Non-root User:** `USER node` (UID 1000)
- **Least Privilege:** `cap_drop: ["ALL"]`, `security_opt: ["no-new-privileges:true"]`, `tmpfs: [/tmp]`
- **Internal Networking Only:** Port `3000` ប្រើ `expose` តែក្នុង Docker network មិន publish ទៅ `0.0.0.0`។
- **Secrets Isolation:** `CLOUDFLARE_TUNNEL_TOKEN` និង `TELEGRAM_BOT_TOKEN` ដាច់ដោយឡែកពី Node.js container។
- **Coolify Panel Private:** ប្រើ LAN / VPN / SSH Tunnel ឬ Cloudflare Access + MFA; បើក 2FA លើគណនី Admin ទាំងអស់។

---

## ៤. Tampermonkey Userscript (`v15.00`)

- គ្មាន permanent backend secret ឬ ABA PayWay key ណាមួយក្នុង `Tampermonkey.user.js` ឡើយ។
- `SERVER_BASE`, `REGISTER_ID`, និង per-store `DEVICE_TOKEN` រក្សាទុកក្នុង browser storage តាម `GM_setValue`។
- ហាម script ដំណើរការលើ `display.vvc.asia`, `staging-display.vvc.asia`, `panel.vvc.asia`, `/api/*`, `/transactions`, និង `/logs`។
- ផ្ញើ authentication តាម header `X-Device-Token` ប៉ុណ្ណោះ (មិនដាក់ក្នុង URL query string)។

---

## ៥. ការឆ្លើយតបពេលមានបញ្ហា Credential លេចធ្លាយ

1. Rotate/Revoke key ដែលសង្ស័យភ្លាម (ABA PayWay portal / Upstash Console / បង្កើត `DEVICE_TOKEN_*` ថ្មី)។
2. Replace តម្លៃថ្មីក្នុង **Coolify → Environment Variables** ហើយចុច **Restart**។
3. Update `DEVICE_TOKEN` ថ្មីក្នុង Tampermonkey លើម៉ាស៊ីន POS សាខាពាក់ព័ន្ធ។
4. ពិនិត្យ `/transactions` និង Coolify Logs ដើម្បីរកសកម្មភាពមិនប្រក្រតី។
