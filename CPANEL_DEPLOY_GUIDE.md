# ការដំឡើង POS Customer Display លើ cPanel (Production Guide)

ការណែនាំលម្អិតមួយជំហានម្តងៗ សម្រាប់ការដាក់ដំណើរការកម្មវិធី **POS Customer Display (Node.js)** លើ cPanel តាមរយៈមុខងារ **Setup Node.js App**។

---

## 📁 រចនាសម្ព័ន្ធ Folder ដែលត្រូវ Upload
Folder `cpanel-production` មានផ្ទុកឯកសារសំខាន់ៗដែលត្រូវការរួចជាស្រេច៖
```text
cpanel-production/
├── api/
│   ├── callback.js       # ABA PayWay webhook callback
│   ├── order.js          # API ទទួលទិន្នន័យ Order & បង្កើត QR
│   ├── reset.js          # API Reset អេក្រង់ទៅ IDLE
│   └── status.js         # API Polling ស្ថានភាពទូទាត់
├── public/
│   ├── css/              # ស្ទីល UI Customer Display
│   ├── images/           # រូប Logo (ABA, KHQR, Bakong)
│   ├── js/app.js         # JavaScript Display Logic
│   └── index.html        # ផ្ទាំងអេក្រង់បង្ហាញភ្ញៀវ (Frontend)
├── .env.example          # គំរូ Environment Variables
├── package.json          # កំណត់ Dependencies & "start": "node server.js"
├── package-lock.json
└── server.js             # Express Production Server សម្រាប់ cPanel
```

---

## 🚀 ជំហានដំឡើងលើ cPanel (Step-by-Step)

### ជំហានទី ១៖ Upload ឯកសារចូល cPanel
1. Compress folder `cpanel-production` ជា `.zip` (ឬប្រើឯកសារ `cpanel-production.zip` ដែលបានបង្កើតស្រាប់)។
2. ចូលទៅកាន់ **cPanel** -> បើក **File Manager**។
3. បង្កើត Folder ថ្មីមួយនៅក្រៅ `public_html` (ឧទាហរណ៍៖ `/home/username/pos-display`) ឬដាក់ក្នុង document root នៃ Subdomain របស់អ្នក។
4. ចុច **Upload** ឯកសារ `.zip` រួចចុច **Extract**។

---

### ជំហានទី ២៖ បង្កើត Node.js Application
1. ក្នុងផ្ទាំង cPanel ស្វែងរកហើយចុចលើ **Setup Node.js App** (ក្រោមផ្នែក Software)។
2. ចុចលើប៊ូតុង **Create Application**។
3. បំពេញព័ត៌មានដូចខាងក្រោម៖
   - **Node.js version**: ជ្រើសរើស **18.x** ឬ **20.x** (ឬខ្ពស់ជាងនេះ)
   - **Application mode**: ជ្រើសរើស **Production**
   - **Application root**: វាយឈ្មោះ folder ដែលអ្នកបាន upload ឧ. `pos-display`
   - **Application URL**: ជ្រើសរើស Domain ឬ Subdomain ដែលអ្នកចង់ប្រើ (ឧ. `display.yourstore.com`)
   - **Application startup file**: វាយបញ្ចូល `server.js`
4. ចុចប៊ូតុង **Create** នៅខាងស្ដាំផ្នែកខាងលើ។

---

### ជំហានទី ៣៖ ដំឡើង Packages (Run NPM Install)
1. បន្ទាប់ពី Create រួច ក្នុងផ្ទាំងកម្មវិធី Node.js ចុចលើប៊ូតុង **Run NPM Install**។
2. រង់ចាំ ២០-៣០ វិនាទី ដើម្បីឱ្យ cPanel ទាញយក Packages (`express`, `dotenv`, `@upstash/redis`) រួចរាល់។

*(ចំណាំ៖ ប្រសិនបើលោកអ្នកប្រើ SSH / cPanel Terminal គ្រាន់តែចូលទៅកាន់ folder នោះហើយវាយ `npm install` ជាការស្រេច)*។

---

### ជំហានទី ៤៖ កំណត់ Environment Variables (.env)
ក្នុងផ្ទាំង **Setup Node.js App** រំកិលចុះក្រោមមកដល់ផ្នែក **Environment variables** រួចចុច **Add Variable** បន្ថែមដូចខាងក្រោម (ឬបង្កើត file `.env` ក្នុង folder ក៏បាន)៖

| Variable Name | តម្លៃ (Value) |
|---|---|
| `UPSTASH_REDIS_REST_URL` | URL ពី Upstash Redis (ឧ. `https://xxx.upstash.io`) |
| `UPSTASH_REDIS_REST_TOKEN` | Token ពី Upstash Redis |
| `ABA_PAYWAY_MERCHANT_ID` | Merchant ID របស់ ABA PayWay |
| `ABA_PAYWAY_PUBLIC_KEY` | Public / API Key របស់ ABA PayWay |
| `ABA_PAYWAY_API_URL` | `https://checkout.payway.com.kh/api/payment-gateway/v1/payments/generate-qr` *(ឬ checkout-sandbox បើសម្រាប់ Test)* |

---

### ជំហានទី ៥៖ Start / Restart Application
1. ចុចប៊ូតុង **Restart** (ឬ **Start App**) នៅលើ cPanel Node.js App។
2. បើក Browser ចូលមើល Domain របស់អ្នក (ឧ. `https://display.yourstore.com/?store=pos_18`)៖
   - នោះអេក្រង់ Customer Display នឹងដំណើរការយ៉ាងស្រស់ស្អាតលើ Domain ផ្ទាល់ខ្លួនរបស់អ្នក!

---

### ជំហានទី ៦៖ ភ្ជាប់ជាមួយ Tampermonkey (Odoo POS)
នៅក្នុងឯកសារ `Tampermonkey.user.js` ប្ដូរ URL ទៅ Domain ថ្មីរបស់អ្នក៖
```javascript
// ── Configuration ──────────────────────────────────────────
const win         = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
const VERCEL_BASE = 'https://display.yourstore.com'; // <-- ដាក់ Domain cPanel របស់អ្នកនៅត្រង់នេះ
const VERCEL_API  = `${VERCEL_BASE}/api/order`;
```
ហើយបន្ថែម domain ទៅក្នុង header `@connect`:
```javascript
// @connect      display.yourstore.com
// @connect      *
```
រួច Save ក្នុង Tampermonkey ជាការស្រេច!
