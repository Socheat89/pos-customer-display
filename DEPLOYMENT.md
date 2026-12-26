# ការ Deploy និង GitHub Auto-Deployment (DEPLOYMENT.md)

---

## ១. លំហូរការងារ GitHub → Coolify (CI/CD Workflow)

```text
1. Developer push code ទៅ GitHub branch (staging ឬ main)
2. Coolify ទទួល webhook ពី GitHub App
3. Coolify build Docker image (Dockerfile, Node 24 LTS Alpine, npm ci --omit=dev)
4. Coolify រត់ Health Check លើ /health
5. Deploy container ថ្មី (Env variables នៅរក្សាទុកដដែល!)
6. ពិនិត្យ availability របស់ https://display.vvc.asia/health
7. បើបរាជ័យ → Rollback ត្រឡប់ទៅ release ចាស់ដែលដំណើរការល្អ
```

---

## ២. ភ្ជាប់ Private GitHub Repository ទៅ Coolify

### ជម្រើស A: GitHub App (ណែនាំបំផុត)
1. ចូល **Coolify → Sources → + Add → GitHub App**។
2. ដាក់ឈ្មោះ `SK-Cosmetic-Coolify` → ចុច **Create & Register** លើ GitHub។
3. ផ្ដល់សិទ្ធិ Repository តែ `Socheat89/pos-customer-display` ប៉ុណ្ណោះ (**Least Privilege!**)។
4. Coolify នឹងទទួល Webhook Auto-deploy ដោយស្វ័យប្រវត្តិ។

### ជម្រើស B: Read-Only Deploy Key
1. បង្កើត SSH Key ក្នុង **Coolify → Keys & Tokens → + Add Private Key**។
2. យក Public Key ទៅបន្ថែមក្នុង **GitHub Repo → Settings → Deploy keys** (កុំ tick *Allow write access*)។

---

## ៣. Staging មុន Production

1. **Staging Application (`staging` environment):**
   - Branch: `staging` (ឬ test branch)
   - Domain: `https://staging-display.vvc.asia`
   - Env: `ABA_PAYWAY_MODE=sandbox`, Separate Upstash Redis DB
2. **Production Application (`production` environment):**
   - Branch: `main`
   - Domain: `https://display.vvc.asia`
   - Env: `ABA_PAYWAY_MODE=production`, Production Upstash Redis DB

> **ហាមធ្វើតេស្តប្រតិបត្តិការលុយពិត** ឬបញ្ឈប់ម៉ាស៊ីនគិតលុយដែលកំពុងដំណើរការ។ តេស្ត Sandbox លើ Staging ជាមុនសិន។

---

## ៤. ការ Rollback ពេល Deployment មានបញ្ហា

1. ចូល **Coolify → Application → Deployments**។
2. រក commit/deployment ចាស់ដែលមានស្ថានភាព **Finished / Healthy**។
3. ចុច **Rollback / Redeploy** លើ release នោះ។
4. ពិនិត្យ **Logs** និង `https://display.vvc.asia/health` ដើម្បីផ្ទៀងផ្ទាត់ថាប្រព័ន្ធវិលមកប្រក្រតីវិញ។

---

## ៥. Checklist មុនបើកប្រើប្រាស់ Production

- [ ] Coolify Admin Panel ដាក់ private (LAN / VPN / SSH Tunnel / Cloudflare Access + MFA)
- [ ] Admin 2FA បានបើក និង Public Registration បានបិទ
- [ ] Secrets ទាំងអស់ដាក់ក្នុង Coolify (Runtime-only, Literal បើមាន `$`, Locked ក្រោយ backup)
- [ ] `API_SECRET_KEY`, `ADMIN_API_KEY`, `DEVICE_TOKEN_POS_18`, `DEVICE_TOKEN_POS_1` បានបង្កើតផ្សេងៗគ្នា
- [ ] `GET /api/reset?store=pos_18` តប `405`
- [ ] `POST /api/order` គ្មាន token តប `401`
- [ ] `DEVICE_TOKEN_POS_18` ព្យាយាម reset/write `pos_1` តប `403`
- [ ] `GET /api/callback?store=pos_18&force=true&status=00` មិនធ្វើឱ្យ order ក្លាយជា `SUCCESS`
- [ ] `GET /api/transactions` គ្មាន admin key តប `401`
- [ ] Cloudflare Cache Bypass Rule បានបើកសម្រាប់ `/api/*`, `/health`, `/transactions`
- [ ] `/health?check=redis` តប `status: "OK"` និង `redis: "connected"`
- [ ] Backup script & `APP_KEY` recovery copy បានរក្សាទុករួចរាល់
- [ ] Tampermonkey v15.00 បានដំឡើងលើ POS ដោយកំណត់ `SERVER_BASE` និង local `DEVICE_TOKEN`
