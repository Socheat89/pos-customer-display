# ការគ្រប់គ្រង Credentials និង API Keys (CREDENTIAL_MANAGEMENT.md)

គោលការណ៍សំខាន់បំផុត៖ **Credentials និង API Keys ទាំងអស់ត្រូវគ្រប់គ្រងតាម Coolify Web Dashboard តែមួយគត់** — មិនត្រូវកែកូដ ឬបង្កើត `.env` file ដោយដៃលើ Server ឡើយ។

---

## បញ្ជី Environment Variables ដែល Application ប្រើប្រាស់ពិតប្រាកដ

| Variable | ចាំបាច់? | Flag ក្នុង Coolify | ការពិពណ៌នា |
|---|---|---|---|
| `NODE_ENV` | បាទ | Build=Off, Runtime=On | កំណត់ `production` |
| `HOST` | ណែនាំ | Build=Off, Runtime=On | `0.0.0.0` (ក្នុង Docker container) |
| `PORT` | បាទ | Build=Off, Runtime=On | `3000` (Internal only) |
| `APP_URL` | បាទ | Build=Off, Runtime=On | `https://display.vvc.asia` (ឬ Staging URL) |
| `CORS_ALLOWED_ORIGINS` | បាទ | Build=Off, Runtime=On | Origins អនុញ្ញាត (comma-separated, ឧ. `https://display.vvc.asia,https://*.odoo.com`) |
| `MAX_BODY_SIZE` | Optional | Build=Off, Runtime=On | Default `10mb` |
| `UPSTASH_REDIS_REST_URL` | **បាទ** | Runtime-only, Lock | URL របស់ Upstash Redis (ញែក Staging/Prod ដាច់គ្នា) |
| `UPSTASH_REDIS_REST_TOKEN` | **បាទ (Secret)** | Runtime-only, Literal, Lock | Token របស់ Upstash Redis |
| `API_SECRET_KEY` | **បាទ (Secret)** | Runtime-only, Literal, Lock | Master write key (`openssl rand -hex 32`) |
| `ADMIN_API_KEY` | **បាទ (Secret)** | Runtime-only, Literal, Lock | Admin key សម្រាប់ `/api/transactions`, CSV export និង `store=all` reset |
| `SESSION_SECRET` | Optional (Secret) | Runtime-only, Literal, Lock | បម្រុងទុកសម្រាប់ signed tokens |
| `DEVICE_TOKEN_POS_18` | **ណែនាំ (Secret)** | Runtime-only, Literal, Lock | Device token ដាច់ដោយឡែកសម្រាប់ **SK KS2** (`pos_18`) |
| `DEVICE_TOKEN_POS_1` | **ណែនាំ (Secret)** | Runtime-only, Literal, Lock | Device token ដាច់ដោយឡែកសម្រាប់ **SK NR3** (`pos_1`) |
| `DEVICE_TOKEN_SK_CKD` | ពេលបើក CKD (Secret) | Runtime-only, Literal, Lock | Device token សម្រាប់ **SK CKD** |
| `PAYWAY_LIFETIME` | Optional | Runtime-only | រយៈពេល QR ផុតកំណត់ (នាទី, default `10`) |
| `SESSION_TTL_SECONDS` | Optional | Runtime-only | រយៈពេល Session ផុតកំណត់ (វិនាទី, default `1800`) |
| `SUCCESS_DISPLAY_TTL_SECONDS` | Optional | Runtime-only | រយៈពេលបង្ហាញផ្ទាំងជោគជ័យ (វិនាទី, default `120`) |
| `ABA_PAYWAY_MODE` | **បាទ** | Runtime-only | `production` (Prod) / `sandbox` (Staging) |
| `ABA_PAYWAY_API_URL` | **បាទ** | Runtime-only | Endpoint `generate-qr` (Prod ឬ Sandbox) |
| `ABA_PAYWAY_MERCHANT_ID_POS_18` | **បាទ** | Runtime-only, Lock | Merchant ID សម្រាប់ SK KS2 |
| `ABA_PAYWAY_PUBLIC_KEY_POS_18` | **បាទ (Secret)** | Runtime-only, Literal, Lock | API/Public Key សម្រាប់ SK KS2 |
| `MERCHANT_NAME_POS_18` | Optional | Runtime-only | Default `SK KS2` |
| `ABA_PAYWAY_MERCHANT_ID_POS_1` | **បាទ** | Runtime-only, Lock | Merchant ID សម្រាប់ SK NR3 |
| `ABA_PAYWAY_PUBLIC_KEY_POS_1` | **បាទ (Secret)** | Runtime-only, Literal, Lock | API/Public Key សម្រាប់ SK NR3 |
| `MERCHANT_NAME_POS_1` | Optional | Runtime-only | Default `SK NR3` |
| `STORE_ID_SK_CKD` | ពេលបើក CKD | Runtime-only | Odoo POS `config_id` របស់ SK CKD (ឧ. `pos_2`) |
| `ABA_PAYWAY_MERCHANT_ID_SK_CKD` | ពេលបើក CKD | Runtime-only, Lock | Merchant ID សម្រាប់ SK CKD |
| `ABA_PAYWAY_PUBLIC_KEY_SK_CKD` | ពេលបើក CKD (Secret) | Runtime-only, Literal, Lock | API/Public Key សម្រាប់ SK CKD |
| `MERCHANT_NAME_SK_CKD` | Optional | Runtime-only | Default `SK CKD` |
| `CLOUDFLARE_TUNNEL_TOKEN` | **ដាច់ដោយឡែក!** | ដាក់តែក្នុង `cloudflared` service | **ហាមដាក់ចូល Node.js app container** |
| `TELEGRAM_BOT_TOKEN` | Optional | ដាក់តែក្នុង Coolify Notifications | Alert bot token (មិនត្រូវការក្នុង Node.js app) |

> **ចំណាំអំពី Odoo API:** គម្រោងនេះទទួលទិន្នន័យពី Odoo POS តាមរយៈ `Tampermonkey.user.js` ដូច្នេះ **មិនត្រូវការ** `ODOO_API_KEY` ឬ `ODOO_DATABASE` ក្នុង backend ឡើយ។

---

## ការកំណត់ Coolify Flags ក្នុង Developer View

ប្រសិនបើប្រើ Developer View (Bulk `.env` paste) ត្រូវដាក់ directive `# coolify:` លើបន្ទាត់ខាងលើ variable សម្ងាត់៖

```env
# coolify: literal buildtime=false runtime=true
UPSTASH_REDIS_REST_TOKEN=your_token_here

# coolify: literal buildtime=false runtime=true
ABA_PAYWAY_PUBLIC_KEY_POS_18=your_key_here
```

---

## ការពន្យល់អំពីមុខងារ Lock របស់ Coolify

- ពេលអ្នកចុច **Lock** លើ variable សម្ងាត់មួយ តម្លៃនោះត្រូវបានលាក់ជាអចិន្ត្រៃយ៍ក្នុង Coolify UI។
- **តម្លៃដែល Lock ហើយ មិនអាចបើកមើល (Reveal) មកវិញបានទេ** តាមរយៈ Coolify Panel។
- អ្នកនៅតែអាច **Replace / ជំនួស** ដោយតម្លៃថ្មីបានពេលត្រូវ Rotate key។
- **ដាច់ខាតត្រូវរក្សាទុក Recovery Copy** ក្នុង Password Manager ដែលមាន 2FA មុនពេល Lock!

---

## ការញែក Staging និង Production

- **Staging (`staging-display.vvc.asia`):** ត្រូវប្រើ Upstash Redis database ផ្សេង, `API_SECRET_KEY` ផ្សេង, និង **ABA PayWay Sandbox** keys (`ABA_PAYWAY_MODE=sandbox`)។
- **Production (`display.vvc.asia`):** ប្រើ Production keys និង `ABA_PAYWAY_MODE=production`។

---

## កន្លែងដែលហាមដាក់ Credentials ដាច់ខាត

- GitHub Repository (រួមទាំង commit history)
- `Dockerfile` / Docker image layers (`ENV` ឬ `ARG` សម្រាប់ secrets)
- `docker-compose.yml` source files
- Frontend JavaScript (`public/js/app.js`), HTML, `transactions.html`
- `Tampermonkey.user.js` (រក្សាទុកតែក្នុង `GM_setValue` លើ browser របស់ម៉ាស៊ីនគិតលុយ)
- Application logs, API responses, Screenshots និង Deployment reports

---

## កម្រិតការពារបន្ថែម៖ Infisical ឬ HashiCorp Vault (Optional)

ប្រសិនបើថ្ងៃក្រោយក្រុមហ៊ុនពង្រីកសាខាច្រើន ហើយត្រូវការ Audit log ការបើកមើល secret និង automatic rotation៖
1. ដំឡើង **Infisical Self-Hosted** ជា Coolify Service ផ្សេង (ដាក់លើ LAN/VPN តែមួយគត់)។
2. បង្កើត Project `sk-pos-display` និង Environments (`staging`, `production`)។
3. ប្រើ Infisical Machine Identity (Universal Auth) ឬ Coolify Secret Manager sync ដើម្បី inject runtime env vars ចូល container ដោយមិនប៉ះពាល់កូដ។
