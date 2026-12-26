# ការដោះស្រាយបញ្ហាញឹកញាប់ (TROUBLESHOOTING.md)

---

## ១. `401 Unauthorized` ឬ `403 Forbidden` ពី `/api/order` ឬ `/api/reset`

- **មូលហេតុ៖** Backend បានបើក Auth (`API_SECRET_KEY` / `DEVICE_TOKEN_*`), ប៉ុន្តែ Tampermonkey មិនទាន់កំណត់ token ឬកំណត់ token ខុសសាខា។
- **ដំណោះស្រាយ៖**
  1. ផ្ទៀងផ្ទាត់ `DEVICE_TOKEN_POS_18` (KS2) ឬ `DEVICE_TOKEN_POS_1` (NR3) ក្នុង Coolify។
  2. លើម៉ាស៊ីន POS ចុច icon Tampermonkey → **Set Store Device Token (Local Only)** → បញ្ចូល token របស់សាខានោះ។
  3. Reload POS tab ហើយពិនិត្យ Console។

---

## ២. `503 Write authentication is not configured`

- **មូលហេតុ៖** `NODE_ENV=production` ប៉ុន្តែមិនទាន់បញ្ចូល `API_SECRET_KEY` ឬ `DEVICE_TOKEN_*` ក្នុង Coolify។
- **ដំណោះស្រាយ៖** ចូល Coolify → **Environment Variables** → បន្ថែម `API_SECRET_KEY` និង `ADMIN_API_KEY` (Runtime-only) → **Restart**។

---

## ៣. `GET /api/reset` តប `405 Method Not Allowed`

- **នេះជាឥរិយាបថសុវត្ថិភាពត្រឹមត្រូវ!** ប្រព័ន្ធបានបិទ state-changing `GET /api/reset` ដើម្បីការពារការលុប screen ដោយអ្នកគ្មានសិទ្ធិ។
- សូមប្រើ `POST /api/reset?store=pos_18` ភ្ជាប់ជាមួយ header `X-Device-Token` ឬ `X-API-Key`៖
  ```bash
  curl -X POST "https://display.vvc.asia/api/reset?store=pos_18" \
    -H "X-Device-Token: <YOUR_KS2_TOKEN>"
  ```

---

## ៤. ទិន្នន័យលើ Customer Display យឺត ឬជាប់ Cache ចាស់

- **ពិនិត្យ៖**
  1. Cloudflare Cache Bypass Rule ត្រូវតែ Bypass `/api/*`, `/health`, និង `/transactions`។
  2. ពិនិត្យ URL លើអេក្រង់អតិថិជនថាមាន `?store=pos_18` ឬ `?store=pos_1` ត្រឹមត្រូវ (បើអត់ `?store=` អេក្រង់នឹងមិន poll ទេ)។
  3. បើមានច្រើន Register ត្រូវប្រាកដថា POS និង Customer Display ប្រើ `&register=<id>` ដូចគ្នា។

---

## ៥. Upstash Redis បង្ហាញ `unconfigured` ឬ `error`

- ពិនិត្យ `/health?check=redis`។
- ផ្ទៀងផ្ទាត់ `UPSTASH_REDIS_REST_URL` និង `UPSTASH_REDIS_REST_TOKEN` ក្នុង Coolify (បើ token មាន `$` ត្រូវបើក **Literal mode**)។
- ចុច **Restart** Container។
- ចំណាំ៖ ទោះ Redis រអាក់រអួលបណ្ដោះអាសន្ន ក៏ In-memory RAM cache នៅតែរក្សាអេក្រង់ឱ្យដំណើរការបានសម្រាប់ single-container deployment។

---

## ៦. ABA PayWay QR មិនបង្ហាញ ឬបង្ហាញ `EMVCo` fallback

- ពិនិត្យ **Coolify → Application → Logs** ស្វែងរក `[payway:generate-qr]`។
- ផ្ទៀងផ្ទាត់ `ABA_PAYWAY_MERCHANT_ID_POS_18` / `ABA_PAYWAY_PUBLIC_KEY_POS_18` (KS2) និង `ABA_PAYWAY_MERCHANT_ID_POS_1` / `ABA_PAYWAY_PUBLIC_KEY_POS_1` (NR3)។
- ផ្ទៀងផ្ទាត់ `ABA_PAYWAY_MODE` (`sandbox` សម្រាប់ Staging, `production` សម្រាប់ Production)។
- កុំបើក **Build-time** សម្រាប់ secret keys; ប្រើ **Runtime-only** ហើយចុច **Restart**។

---

## ៧. Coolify មិនអាច Start ឬជាន់ Port 80 / 443 / 8000

```bash
sudo ss -tulpn | grep -E ':(80|443|8000)\s'
docker ps -a
```
- ប្រសិនបើមាន Nginx/Apache ចាស់កាន់ port 80/443 សូម backup config ហើយកំណត់ port ឬប្រើ Cloudflare Tunnel ផ្ទាល់ទៅ internal container port (`http://sk-pos-display-prod:3000`)។
- **កុំលុប** container ចាស់ណាមួយមុនពេល Backup និងផ្ទៀងផ្ទាត់ជាមួយក្រុម IT។

---

## ៨. Container Restart / Server Reboot Recovery Check

```bash
# ពិនិត្យ Docker service auto-start on boot
sudo systemctl is-enabled docker

# ពិនិត្យស្ថានភាព container និង health status
docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"

# ពិនិត្យ logs ចុងក្រោយ
docker logs --tail 50 sk-pos-display-prod
```

---

## ៩. Test Verification Commands (No Secrets Logged)

```bash
# 1. Health check (public, safe)
curl -sS https://display.vvc.asia/health | jq .

# 2. Verify GET /api/reset is blocked (expect HTTP 405)
curl -i -sS "https://display.vvc.asia/api/reset?store=pos_18" | head -n 1

# 3. Verify unauthenticated POST /api/reset is blocked (expect HTTP 401)
curl -i -sS -X POST "https://display.vvc.asia/api/reset?store=pos_18" | head -n 1

# 4. Verify unauthenticated callback bypass is blocked (expect HTTP 400)
curl -i -sS "https://display.vvc.asia/api/callback?store=pos_18&force=true&status=00" | head -n 1

# 5. Verify unauthenticated /api/transactions is blocked (expect HTTP 401)
curl -i -sS "https://display.vvc.asia/api/transactions" | head -n 1
```
