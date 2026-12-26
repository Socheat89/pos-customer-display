# សៀវភៅណែនាំ Administrator សម្រាប់ Coolify (COOLIFY_SETUP.md)

ឯកសារនេះជាសៀវភៅណែនាំជាភាសាខ្មែរសម្រាប់ Administrator ដើម្បីគ្រប់គ្រងប្រព័ន្ធ **SK COSMETIC Customer Display** លើ **Coolify Self-Hosted** ដោយពេញលេញ (គ្របដណ្ដប់ទាំង ១០ ភារកិច្ចចម្បង)។

---

## 1. របៀបចូលប្រើ Coolify Panel (How to Access Coolify)

កុំបើក Coolify ផ្ទាល់ទៅ Public Internet។ ជ្រើសរើសវិធីសុវត្ថិភាពមួយក្នុងចំណោម៖

- **វិធី A — LAN Management Network (ក្នុងក្រុមហ៊ុន):**
  `http://<server_lan_ip>:8000`
- **វិធី B — SSH Tunnel (សុវត្ថិភាពខ្ពស់បំផុតពី Windows):**
  ```powershell
  ssh -L 8000:127.0.0.1:8000 <admin_user>@<server_lan_ip>
  ```
  រួចបើក `http://127.0.0.1:8000`។
- **វិធី C — Cloudflare Access + MFA (ពីចម្ងាយ):**
  `https://panel.vvc.asia` (ត្រូវ Login Email OTP / SSO + Coolify 2FA)។

---

## 2. របៀបបន្ថែម Application ថ្មី (How to Add an Application)

1. ចូល Coolify → **Projects** → ចុច **+ Add** → ដាក់ឈ្មោះ `SK COSMETIC POS Display`។
2. បង្កើត Environment ពីរដាច់ដោយឡែក៖
   - `production` (សម្រាប់ Production)
   - `staging` (សម្រាប់តេស្តជាមួយ Sandbox ABA PayWay)
3. ចុច **+ New Resource** → ជ្រើស **Private Repository (with GitHub App)** ឬ **Deploy Key** (សូមមើល [DEPLOYMENT.md](DEPLOYMENT.md))។
4. ជ្រើស repository `Socheat89/pos-customer-display` និង branch `main` (Production) ឬ `staging` (Staging)។
5. ជ្រើស **Build Pack:** `Dockerfile` (ឬ `Docker Compose` ប្រើ `docker-compose.yml`)។
6. កំណត់៖
   - **Port Exposes:** `3000`
   - **Domains:**
     - Production: `https://display.vvc.asia`
     - Staging: `https://staging-display.vvc.asia`
   - **Health Check Path:** `/health` (Interval: `30s`, Timeout: `5s`, Retries: `3`)

---

## 3. របៀបបញ្ចូល API Keys និង Environment Variables (How to Add API Keys)

1. ចូល **Project → Environment → Application → Environment Variables**។
2. ចុច **+ Add** ដើម្បីបញ្ចូលអថេរនីមួយៗ (មើលបញ្ជីពេញលេញក្នុង [CREDENTIAL_MANAGEMENT.md](CREDENTIAL_MANAGEMENT.md))។
3. សម្រាប់តម្លៃសម្ងាត់ (`UPSTASH_REDIS_REST_TOKEN`, `API_SECRET_KEY`, `ADMIN_API_KEY`, `ABA_PAYWAY_PUBLIC_KEY_*`, `DEVICE_TOKEN_*`)៖
   - **Runtime only:** `ON` (Tick Build-time `OFF`)
   - **Is Literal?:** `ON` (បើតម្លៃមានសញ្ញា `$`)
4. **កុំ paste API keys ពិតប្រាកដចូល Chat AI ឬ GitHub។**

---

## 4. របៀបកែប្រែ ឬផ្លាស់ប្តូរ Credentials (How to Update Credentials)

1. ចូល **Application → Environment Variables**។
2. រកឈ្មោះ variable ដែលចង់ប្តូរ (ឧ. `ABA_PAYWAY_PUBLIC_KEY_POS_18`)។
3. ប្រសិនបើ variable ត្រូវបាន Lock សូមចុច **Replace / Update** (តម្លៃចាស់មិនអាចមើលឃើញវិញបានទេ តែអាចជំនួសថ្មីបាន)។
4. ចុច **Save**។
5. ចុច **Restart** (ឬ **Redeploy**) ដើម្បីឱ្យ container ទទួលតម្លៃថ្មី។
6. ពិនិត្យ `GET /health` ដើម្បីផ្ទៀងផ្ទាត់ថា outlet បង្ហាញ `configured: true`។

---

## 5. របៀប Lock Sensitive Credentials (How to Lock Secrets)

> **ការព្រមាន៖** ក្រោយពេលចុច **Lock** តម្លៃនោះ **មិនអាចបើកមើលវិញក្នុង Coolify Panel បានទៀតទេ** (ប៉ុន្តែអាច Replace ដោយតម្លៃថ្មីបាន)។ ត្រូវប្រាកដថាអ្នកមាន Recovery Copy ក្នុង Password Manager (ដូចជា Bitwarden / 1Password) ជាមុនសិន!

1. បញ្ចូល និងតេស្ត credential ឱ្យដំណើរការជោគជ័យជាមុនសិន។
2. នៅជួរ variable ក្នុង **Normal View** ចុច **Lock** icon / **Make Secret / Lock**។
3. ក្នុង **Coolify → Settings → Security** ជ្រើស **Hide locked values** ឬ **Hide all values** ដើម្បីការពារការថតអេក្រង់ និង Log leakage។

---

## 6. របៀប Deploy ពី GitHub (How to Deploy from GitHub)

1. **Settings → Source / GitHub App** → ភ្ជាប់ repository `Socheat89/pos-customer-display`។
2. ក្នុង **Application → General** បើក **Auto Deploy** សម្រាប់ branch ដែលអនុម័ត (`main` សម្រាប់ Production)។
3. រាល់ពេល Developer `git push origin main` Coolify នឹង៖
   - ទាញ commit ថ្មី
   - Build Docker image (`node:24-alpine`, `npm ci --omit=dev`)
   - ពិនិត្យ Health Check `/health`
   - ប្ដូរទៅ container ថ្មីដោយគ្មាន downtime (Environment variables នៅរក្សាទុកដដែល)
   - ប្រសិនបើ Health Check បរាជ័យ Coolify រក្សា container ចាស់ឱ្យនៅដំណើរការ។
4. អាចចុច **Deploy** ដោយដៃបានគ្រប់ពេលក្នុងផ្ទាំង Application។

---

## 7. របៀប Restart Application (How to Restart)

1. ចូល **Project → Application**។
2. ចុចប៊ូតុង **Restart** នៅផ្នែកខាងលើស្តាំ (សម្រាប់ update runtime env vars ឬ refresh RAM cache)។
3. រង់ចាំ status ប្រែជា `Running (healthy)`។
4. ពិនិត្យ `https://display.vvc.asia/health` ថាតប `{"status":"OK",...}`។

---

## 8. របៀបពិនិត្យ Logs (How to Check Logs)

- **Application Logs:** **Application → Logs** (បង្ហាញ live stdout/stderr របស់ Node.js ដូចជា order sync, ABA PayWay status, pollers)។
- **Deployment / Build Logs:** **Application → Deployments → ជ្រើស deployment → View Logs**។
- **CPU / RAM / Disk Monitoring:** **Application → Metrics** និង **Servers → localhost → Metrics**។
- **Audit Transactions Dashboard:** `https://display.vvc.asia/transactions` (ត្រូវចុច `Set Key` ហើយបញ្ចូល `ADMIN_API_KEY`)។

---

## 9. របៀបបន្ថែមសាខាថ្មី (How to Add a New Store — ឧ. SK CKD)

1. ស្វែងរក Odoo POS `config_id` របស់សាខាថ្មី (ឧ. `config_id = 2` → `pos_2`)។
2. បង្កើត Device Token ថ្មីដែលប្លែកពីសាខាផ្សេង៖
   ```bash
   openssl rand -hex 32
   ```
3. ចូល **Coolify → Production Application → Environment Variables** ហើយបន្ថែម (Runtime-only, Lock ក្រោយតេស្តរួច)៖
   - សម្រាប់ **SK CKD**:
     - `STORE_ID_SK_CKD=pos_2` (ជំនួស `pos_2` តាម config_id ពិត)
     - `ABA_PAYWAY_MERCHANT_ID_SK_CKD=<merchant_id>`
     - `ABA_PAYWAY_PUBLIC_KEY_SK_CKD=<api_key>`
     - `MERCHANT_NAME_SK_CKD=SK CKD`
     - `DEVICE_TOKEN_SK_CKD=<random_hex_token>`
   - សម្រាប់សាខាផ្សេងទៀត (ឧ. `pos_25`):
     - `ABA_PAYWAY_MERCHANT_ID_POS_25=<merchant_id>`
     - `ABA_PAYWAY_PUBLIC_KEY_POS_25=<api_key>`
     - `MERCHANT_NAME_POS_25=SK NEW BRANCH`
     - `DEVICE_TOKEN_POS_25=<random_hex_token>`
4. ចុច **Restart** Application។
5. ពិនិត្យ `/health` ថាសាខាថ្មីបង្ហាញ `configured: true`។
6. លើម៉ាស៊ីន POS របស់សាខាថ្មី៖
   - ដំឡើង `Tampermonkey.user.js` v15.00
   - ចុច icon Tampermonkey → **Configure Customer Display URL** → `https://display.vvc.asia`
   - ចុច **Set Store Device Token (Local Only)** → បញ្ចូល `DEVICE_TOKEN_*` របស់សាខានោះ។
7. បើកអេក្រង់អតិថិជន៖ `https://display.vvc.asia?store=pos_2`។

---

## 10. របៀប Restore Backup (How to Restore a Backup)

សូមអនុវត្តតាមជំហានពេញលេញក្នុង [BACKUP_RESTORE.md](BACKUP_RESTORE.md) ដោយសង្ខេប៖
1. ផ្អាក application deployment ឬ stop container ដោយសុវត្ថិភាព។
2. Restore Coolify PostgreSQL database + `/data/coolify/source/.env` (`APP_KEY`) ប្រសិនបើ restore លើ server ថ្មី។
3. Restore volume `sk_pos_display_logs_prod` ប្រសិនបើត្រូវការ audit log JSONL ចាស់។
4. ពិនិត្យ Upstash Redis connectivity និង `/health?check=redis`។
5. Restart Coolify & Application ហើយតេស្ត KS2/NR3 isolation មុនឱ្យ cashier ប្រើប្រាស់។

---

## ការគ្រប់គ្រងអ្នកប្រើប្រាស់ & 2FA

- **Coolify → Security → Two-Factor Authentication:** បើក 2FA សម្រាប់ Administrator ទាំងអស់។
- **Coolify → Teams / Members:** ផ្ដល់សិទ្ធិ **Member / Read-only** សម្រាប់អ្នកត្រួតពិនិត្យ និងរក្សា **Owner / Admin** តែចំពោះ IT Senior ប៉ុណ្ណោះ។
- កំណត់ **Settings → Hide sensitive values** ដើម្បីការពារការមើល secrets ដោយអ្នកគ្មានសិទ្ធិ។
