# ការកំណត់ Domain, Cloudflare Tunnel និង Access (CLOUDFLARE_SETUP.md)

ឯកសារនេះណែនាំអំពីការភ្ជាប់ `display.vvc.asia`, `staging-display.vvc.asia`, និង `panel.vvc.asia` ដោយប្រើ **Cloudflare Tunnel** (Zero Router Port Forwarding!)។

> **ការការពារ Production Domain៖** កុំលុប ឬកែប្រែ DNS records របស់ `skcosmetic.com` (root / `www`) ដែលកំពុងចង្អុលទៅ OVHcloud VPS ឬ Website/Odoo ចាស់ឡើយ! យើងបង្កើតតែ Subdomain ថ្មីប៉ុណ្ណោះ។

---

## ជំហានទី ១៖ ពិនិត្យ DNS Records បច្ចុប្បន្ន

1. ចូល **Cloudflare Dashboard → skcosmetic.com → DNS → Records**។
2. ផ្ទៀងផ្ទាត់ថា Subdomain ខាងក្រោមមិនទាន់មានជាន់គ្នា៖
   - `display.vvc.asia`
   - `staging-display.vvc.asia`
   - `panel.vvc.asia`
3. Export DNS zone file ទុកជា Backup មុនពេលបង្កើត record ថ្មី។

---

## ជំហានទី ២៖ បង្កើត Cloudflare Tunnel (Zero Trust)

1. ចូល **Cloudflare Zero Trust → Networks → Tunnels → Create a tunnel**។
2. ជ្រើស **Cloudflared** → ដាក់ឈ្មោះ `sk-office-pos-server`។
3. Copy **Tunnel Token** (រក្សាទុកជាសម្ងាត់ — **ហាមដាក់ចូល Node.js container!**)។
4. ដំឡើង `cloudflared` លើ Physical Ubuntu Server ជា **Service ដាច់ដោយឡែក** (ឬប្រើ Coolify Service / `docker compose --profile tunnel up -d`)។
   - កំណត់ `CLOUDFLARE_TUNNEL_TOKEN` តែក្នុង `cloudflared` service ប៉ុណ្ណោះ។
5. ភ្ជាប់ `cloudflared` ទៅ Docker network `coolify` (ឬ `sk_display_internal_prod`) ដើម្បីឱ្យវាអាចទាក់ទងទៅ container ផ្ទៃក្នុងបាន។

---

## ជំហានទី ៣៖ កំណត់ Public Hostnames ក្នុង Tunnel

| Subdomain | Domain | Path | Service URL | ចំណាំ |
|---|---|---|---|---|
| `display` | `skcosmetic.com` | (empty) | `http://sk-pos-display-prod:3000` (ឬ `http://coolify-proxy:80`) | Production Display + `/api` |
| `staging-display` | `skcosmetic.com` | (empty) | `http://sk-pos-display-staging:3000` | Staging (ការពារដោយ Access) |
| `panel` | `skcosmetic.com` | (empty) | `http://coolify:8000` | **ត្រូវដាក់ Cloudflare Access + MFA!** |

> **ជៀសវាង Reverse Proxy Conflict:** ប្រសិនបើ Tunnel បាញ់ត្រង់ទៅ `http://sk-pos-display-prod:3000` មិនចាំបាច់បើក port 80/443 ទៅក្រៅទេ។ ប្រសិនបើបាញ់តាម `coolify-proxy` (Traefik) ត្រូវប្រាកដថា Host header ត្រូវគ្នានឹង domain ក្នុង Coolify និងបិទ HTTPS redirect loop (កំណត់ SSL mode: **Full (Strict)**)។

---

## ជំហានទី ៤៖ Cloudflare Access សម្រាប់ Coolify Panel (`panel.vvc.asia`)

1. ចូល **Cloudflare Zero Trust → Access → Applications → Add an application → Self-hosted**។
2. ដាក់ Domain: `panel.vvc.asia`។
3. បង្កើត Policy:
   - **Action:** `Allow`
   - **Include:** Email របស់ IT Administrator តែប៉ុណ្ណោះ (ឧ. `it@skcosmetic.com`)
   - **Require:** MFA / One-time PIN ឬ Google Workspace SSO។
4. ធ្វើដូចគ្នាសម្រាប់ `staging-display.vvc.asia` ដើម្បីកុំឱ្យសាធារណជនចូលតេស្ត staging បាន។

---

## ជំហានទី ៥៖ Cache Bypass (សំខាន់បំផុតសម្រាប់ Payment & Live Sync!)

ចូល **Cloudflare Dashboard → Caching → Cache Rules → Create rule**៖

- **Rule Name:** `Bypass POS Display API & Live Status`
- **Expression:**
  ```text
  (http.host eq "display.vvc.asia" or http.host eq "staging-display.vvc.asia") and (starts_with(http.request.uri.path, "/api/") or http.request.uri.path eq "/health" or http.request.uri.path eq "/transactions")
  ```
- **Action:** `Bypass cache`
- លើសពីនេះ `api/status.js` ក៏ផ្ញើ header `Cache-Control: no-store, no-cache, must-revalidate` រួចជាស្រេច។

---

## ជំហានទី ៦៖ ABA PayWay Callback Whitelist

ប្រសិនបើ ABA PayWay តម្រូវឱ្យ whitelist Callback URL សូមផ្ញើ URL នេះទៅ ABA Support៖
```text
https://display.vvc.asia/api/callback
```
> ប្រសិនបើប្រើ WAF / Bot Fight Mode ក្នុង Cloudflare សូមបន្ថែម **WAF Skip Rule** សម្រាប់ `POST /api/callback` ដើម្បីកុំឱ្យ Cloudflare Block pushback របស់ ABA PayWay (Server យើងនឹងផ្ទៀងផ្ទាត់ស្ថានភាពជាមួយ `check-transaction-2` ជាថ្មីជានិច្ច!)។

---

## ជំហានទី ៧៖ ការចូលប្រើពី Internal LAN

1. ក្នុង Local Router / AdGuard / Pi-hole / Windows `hosts` file សម្រាប់ម៉ាស៊ីនក្នុងហាង៖
   - អាចប្រើ HTTPS តាម `https://display.vvc.asia` ធម្មតា (ណែនាំបំផុត ព្រោះ SSL/CORS ត្រូវគ្នា 100%)។
   - សម្រាប់ Coolify Admin ក្នុង LAN៖ `http://<server_lan_ip>:8000` (ត្រូវអនុញ្ញាតក្នុង UFW តែពី `<LAN_SUBNET>`)។
2. **ហាម expose Docker API (`2375`/`2376`), Redis (`6379`), SSH (`22`), Database (`5432`), ឬ Node.js port (`3000`) ទៅ Public Internet ដាច់ខាត។**
