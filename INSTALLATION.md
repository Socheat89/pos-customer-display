# ការត្រួតពិនិត្យ Server និងការដំឡើង Coolify (INSTALLATION.md)

ឯកសារនេះណែនាំអំពីការត្រួតពិនិត្យ Physical Ubuntu Server (Audit) មុនដំឡើង និងការដំឡើង **Coolify Self-Hosted** ដោយសុវត្ថិភាព មិនប៉ះពាល់ដល់ container ឬសេវាកម្មដែលមានស្រាប់។

> **ចំណាំសំខាន់៖** Server នេះជា Physical Ubuntu Server ផ្ទៃក្នុងក្រុមហ៊ុន **ដាច់ដោយឡែកពី OVHcloud VPS និង HestiaCP**។ កុំដំណើរការពាក្យបញ្ជាទាំងនេះលើ OVHcloud VPS។

---

## ជំហានទី ១៖ Server Audit (ត្រូវធ្វើមុនដំឡើងអ្វីទាំងអស់)

ភ្ជាប់ SSH ចូល Ubuntu Server ផ្ទៃក្នុង៖

```bash
ssh <admin_user>@<server_lan_ip>
```

ដំណើរការ Audit Script ខាងក្រោមដើម្បីពិនិត្យប្រព័ន្ធ (Read-only — មិនលុប ឬកែប្រែអ្វីទេ)៖

```bash
echo "=== 1. OS & Kernel ==="
lsb_release -a; uname -a

echo "=== 2. CPU, RAM & Disk ==="
nproc; free -h; df -h

echo "=== 3. Docker & Compose ==="
docker --version
docker compose version
which docker  # ត្រូវប្រាកដថាមិនមែន /snap/bin/docker ទេ!

echo "=== 4. Existing Containers, Networks & Volumes ==="
docker ps -a --format "table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}"
docker network ls
docker volume ls

echo "=== 5. Occupied Ports & Web Servers ==="
sudo ss -tulpn | grep -E ':(80|443|3000|8000|8080|6001|6002|5432|6379)\s' || true
sudo systemctl list-units --type=service --state=running | grep -Ei 'nginx|apache|caddy|traefik|docker|cloudflared|coolify' || true

echo "=== 6. Firewall & Network IP ==="
sudo ufw status verbose 2>/dev/null || sudo iptables -L -n -v | head -n 40
ip -4 addr show | grep inet

echo "=== 7. DNS Resolution ==="
cat /etc/resolv.conf
getent hosts display.vvc.asia panel.vvc.asia skcosmetic.com || true

echo "=== 8. Existing Coolify Check ==="
ls -la /data/coolify 2>/dev/null || echo "Coolify is not installed yet."
```

### ចំណុចត្រូវពិនិត្យបញ្ហាជាន់គ្នា (Conflict Checklist)

- **Snap Docker:** Coolify **មិនគាំទ្រ** Docker ដែលដំឡើងតាម `snap` ទេ។ ប្រសិនបើ `which docker` បង្ហាញ `/snap/bin/docker` ត្រូវឈប់ហើយប្ដូរទៅ Docker Engine ផ្លូវការជាមុនសិន។
- **Ports 80 / 443 / 8000 / 6001 / 6002:** ប្រសិនបើមាន Nginx/Apache ចាស់កាន់ port 80 ឬ 443 សូម **Backup config ចាស់ជាមុន** មុននឹងឱ្យ Coolify Traefik/Caddy កាន់ port ទាំងនោះ។
- **Resource Minimums:** Coolify ណែនាំយ៉ាងតិច 2 vCPU, 2 GB RAM (ល្អបំផុត 4 GB+), 30 GB+ Disk ទំនេរ។

---

## ជំហានទី ២៖ Backup មុនពេលកែប្រែ

```bash
BACKUP_DIR="/root/pre-coolify-backup-$(date +%Y%m%d-%H%M%S)"
sudo mkdir -p "$BACKUP_DIR"

# Save snapshots of Docker state & firewall rules
docker ps -a > "$BACKUP_DIR/docker-ps.txt"
docker network ls > "$BACKUP_DIR/docker-networks.txt"
docker volume ls > "$BACKUP_DIR/docker-volumes.txt"
sudo ss -tulpn > "$BACKUP_DIR/listening-ports.txt"
sudo cp -a /etc/nginx "$BACKUP_DIR/nginx" 2>/dev/null || true
sudo cp -a /etc/ufw "$BACKUP_DIR/ufw" 2>/dev/null || true
sudo chmod 700 "$BACKUP_DIR"
echo "Backup saved to $BACKUP_DIR"
```

---

## ជំហានទី ៣៖ ដំឡើង Coolify Self-Hosted (Official Script)

Coolify ផ្លូវការ (Release v4 stable) ប្រើ script ផ្លូវការដូចខាងក្រោម (វានឹងទទួលស្គាល់ Docker Engine ដែលមានស្រាប់ និងមិនលុប container ចាស់ទេ)៖

```bash
curl -fsSL https://cdn.coollabs.io/coolify/install.sh | sudo bash
```

ពិនិត្យស្ថានភាព Container របស់ Coolify បន្ទាប់ពីដំឡើងរួច៖

```bash
docker ps --filter "name=coolify" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
```

---

## ជំហានទី ៤៖ ការពារ Panel & Firewall (ដាច់ខាតកុំបើក Public Port 8000!)

1. **បិទ port `8000`, `6001`, `6002` ពី Public Internet** — អនុញ្ញាតតែពី LAN management subnet (ឧ. `192.168.1.0/24`) ឬ VPN ប៉ុណ្ណោះ៖

```bash
# កែ <LAN_SUBNET> ទៅតាមបណ្ដាញផ្ទៃក្នុងក្រុមហ៊ុនពិតប្រាកដ (ឧ. 192.168.1.0/24)
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow from <LAN_SUBNET> to any port 22 proto tcp comment "SSH LAN Only"
sudo ufw allow from <LAN_SUBNET> to any port 8000 proto tcp comment "Coolify UI LAN Only"
sudo ufw allow from <LAN_SUBNET> to any port 80 proto tcp comment "Internal HTTP LAN"
sudo ufw allow from <LAN_SUBNET> to any port 443 proto tcp comment "Internal HTTPS LAN"
sudo ufw enable
sudo ufw status numbered
```

> **សំខាន់៖** Docker អាចរំលង UFW rules ប្រសិនបើ container publish port ទៅ `0.0.0.0`។ ដូច្នេះ៖
> - កុំបើក Port Forwarding 80, 443, 8000, 22, 3000 លើ Router ទៅកាន់ Server នេះ។
> - ប្រើ **Cloudflare Tunnel** សម្រាប់ Public HTTPS (`display.vvc.asia`)។
> - សម្រាប់ Coolify Admin Panel (`panel.vvc.asia`) ត្រូវប្រើ **Cloudflare Access + MFA** ឬ **SSH Tunnel / VPN**។

2. **បង្កើតគណនី Root Admin ដំបូងភ្លាមៗ** តាមរយៈ LAN (`http://<server_lan_ip>:8000`) ឬ SSH Tunnel ពីម៉ាស៊ីន Windows៖

```powershell
# រត់លើ Windows PowerShell
ssh -L 8000:127.0.0.1:8000 <admin_user>@<server_lan_ip>
# បន្ទាប់មកបើក Browser ទៅ http://127.0.0.1:8000
```

3. **បើក Two-Factor Authentication (2FA) ភ្លាមៗ** និងបិទ Public Registration ក្នុង **Coolify → Settings → Advanced → Disable Public Registration**។

---

## ជំហានទី ៥៖ រក្សាទុក Secrets របស់ Coolify

ក្រោយពេលដំឡើងជោគជ័យ ត្រូវ copy `/data/coolify/source/.env` ទៅកន្លែងសុវត្ថិភាព Offline/Password Manager ភ្លាម (មើលលម្អិតក្នុង [BACKUP_RESTORE.md](BACKUP_RESTORE.md))។ **កុំបាត់ `APP_KEY` របស់ Coolify ដាច់ខាត** ព្រោះវាត្រូវប្រើសម្រាប់ decrypt environment variables ទាំងអស់!
