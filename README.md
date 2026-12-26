# SK COSMETIC — ប្រព័ន្ធ Customer Display (Docker + Coolify Self-Hosted)

> **Odoo POS · ABA PayWay KHQR · Node.js 24 LTS · Docker · Coolify · Upstash Redis · Cloudflare Tunnel**

ប្រព័ន្ធបង្ហាញការបញ្ជាទិញ និងកូដទូទាត់ `ABA PayWay KHQR` សម្រាប់អតិថិជនរបស់ **SK COSMETIC** ដែលដំណើរការលើ **Physical Ubuntu Server** ផ្ទៃក្នុងក្រុមហ៊ុន ដោយគ្រប់គ្រងតាមរយៈ **Coolify Self-Hosted** និង `Docker`។ Server នេះដាច់ដោយឡែកទាំងស្រុងពី OVHcloud VPS និង HestiaCP ចាស់។

---

## ស្ថាបត្យកម្មប្រព័ន្ធ (Architecture)

```text
Odoo POS Terminal (Tampermonkey v15.00 + per-store X-Device-Token)
        │  HTTPS POST /api/order  (Cloudflare Tunnel)
        ▼
Coolify Reverse Proxy (Traefik/Caddy — Internal HTTPS)
        │  Internal Docker Network: sk-display-internal
        ▼
Node.js 24 LTS Container (non-root user: node, port 3000 internal only)
        ├── Upstash Redis (pos_session_<store_id>, TTL, 90d audit log)
        ├── In-Memory RAM Cache (Sub-millisecond read per store/register)
        ├── ABA PayWay Gateway (generate-qr & server-side check-transaction-2)
        └── /app/logs/transactions.jsonl (Persistent Docker volume, redacted)
        │
        ▼  HTTPS GET /api/status?store=<store_id> (Read-Only Kiosk Screen)
Customer Display Browser (SK KS2: pos_18 | SK NR3: pos_1 | SK CKD: configurable)
```

---

## ព័ត៌មានសាខា (Store Identifiers)

| សាខា (Outlet) | `store_id` | ស្ថានភាព (Status) | URL អេក្រង់អតិថិជន |
|---|---|---|---|
| **SK KS2** | `pos_18` | Verified | `https://display.vvc.asia?store=pos_18` |
| **SK NR3** | `pos_1` | Verified | `https://display.vvc.asia?store=pos_1` |
| **SK CKD** | `STORE_ID_SK_CKD` (default: `sk_ckd`) | To be configured | `https://display.vvc.asia?store=<ckd_id>` |

> សម្រាប់សាខាដែលមានបញ្ជរគិតលុយច្រើន (Multiple Registers) អាចបន្ថែម `&register=reg_1`, `&register=reg_2` ដើម្បីញែកអេក្រង់ដាច់ពីគ្នា។

---

## Domains ដែលបានកំណត់

| សេវាកម្ម | Domain | ការចូលប្រើ |
|---|---|---|
| Customer Display (Production) | `https://display.vvc.asia` | Public HTTPS (Cloudflare Tunnel) |
| Backend API (Production) | `https://display.vvc.asia/api` | Public HTTPS (Auth required for write/audit) |
| Customer Display (Staging) | `https://staging-display.vvc.asia` | Cloudflare Access / Sandbox only |
| Coolify Admin Panel | `https://panel.vvc.asia` | **Private Only** (LAN / VPN / SSH Tunnel / Cloudflare Access + MFA) |

---

## ឯកសារណែនាំទាំងអស់ (Documentation Index)

1. [INSTALLATION.md](INSTALLATION.md) — ការត្រួតពិនិត្យ Server (Audit), ការដំឡើង Coolify និងការការពារដំបូង
2. [COOLIFY_SETUP.md](COOLIFY_SETUP.md) — សៀវភៅណែនាំ Administrator ១០ ជំហានពេញលេញ (Access, Add App, Deploy, Restart, Logs, New Store)
3. [CREDENTIAL_MANAGEMENT.md](CREDENTIAL_MANAGEMENT.md) — ការគ្រប់គ្រង API Keys, Runtime-only, Literal mode, Lock feature និង Infisical/Vault
4. [CLOUDFLARE_SETUP.md](CLOUDFLARE_SETUP.md) — ការកំណត់ Domain, DNS, Cloudflare Tunnel, Cloudflare Access, Cache Bypass និង LAN Access
5. [SECURITY.md](SECURITY.md) — ការការពារ Multi-store isolation, Auth, Rate limiting, CSRF, Tampermonkey និង ABA PayWay verification
6. [BACKUP_RESTORE.md](BACKUP_RESTORE.md) — Monitoring, Telegram Alerts, Backup និង Restore ជំហានម្តងៗ
7. [DEPLOYMENT.md](DEPLOYMENT.md) — ការភ្ជាប់ GitHub Auto-Deploy, CI/CD, Staging vs Production និង Rollback
8. [TROUBLESHOOTING.md](TROUBLESHOOTING.md) — ការដោះស្រាយបញ្ហាញឹកញាប់ និង Checklist ផ្ទៀងផ្ទាត់

---

## ការតេស្តលើម៉ាស៊ីន Local (Windows / Dev)

```bash
# ដំឡើង dependencies ពី lockfile
npm ci

# តេស្តសុវត្ថិភាព និង Multi-store isolation (Node built-in test runner)
node --test tests/security.test.js

# Build និងដំណើរការ Docker image តេស្ត
docker build -t sk-cosmetic/pos-customer-display:local .
docker run --rm -p 127.0.0.1:3000:3000 -e NODE_ENV=production -e ALLOW_UNAUTHENTICATED_API=true sk-cosmetic/pos-customer-display:local
```

> **សុវត្ថិភាព៖** ហាម commit file `.env` ឬ API keys ពិតប្រាកដចូល GitHub។ សូមប្រើ [.env.example](.env.example) ជាគំរូ និងបញ្ចូលតម្លៃពិតតែក្នុង **Coolify Dashboard** ប៉ុណ្ណោះ។
