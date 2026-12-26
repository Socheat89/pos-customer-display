# ការ Monitor, Alerts, Backup និង Restore (BACKUP_RESTORE.md)

---

## ១. Monitoring ប្រព័ន្ធ

- **Coolify Built-in Metrics:**
  - CPU, RAM, Disk usage តាមរយៈ **Coolify → Servers → localhost → Metrics** និង **Application → Metrics**។
- **Container Health Monitoring:**
  - Docker health check ពិនិត្យ `http://127.0.0.1:3000/health` រៀងរាល់ `30s`។
  - Container ប្រើ `restart: unless-stopped` ដើម្បី restart ដោយស្វ័យប្រវត្តិពេល crash ឬ server reboot។
- **Application & Deployment Logs:**
  - Log rotation ក្នុង `docker-compose.yml`: `max-size: 10m`, `max-file: 5` (ការពារកុំឱ្យ disk ពេញ)។
- **Redis Health & Recovery Check:**
  - ហៅ `GET https://display.vvc.asia/health?check=redis` (មាន cache 60s ដើម្បីកុំឱ្យអស់ Upstash quota)។

---

## ២. Telegram Notifications (Optional)

1. បង្កើត Bot តាម `@BotFather` លើ Telegram ដើម្បីទទួល `TELEGRAM_BOT_TOKEN` និងយក `TELEGRAM_CHAT_ID` របស់ក្រុម IT។
2. ចូល **Coolify → Notifications → Telegram**៖
   - បញ្ចូល `Bot Token` និង `Chat ID` ផ្ទាល់ក្នុង Coolify (កុំដាក់ក្នុង Node.js app container!)។
   - បើក Alerts សម្រាប់៖
     - Deployment Failed / Success
     - Server Unreachable / Status Changed
     - High Disk Usage
     - Backup Failed / Success
3. ចុច **Send Test Notification** ដើម្បីផ្ទៀងផ្ទាត់។

---

## ៣. អ្វីខ្លះដែលត្រូវ Backup ជាប្រចាំ

| ធាតុ | ទីតាំង | ភាពញឹកញាប់ | សារៈសំខាន់ |
|---|---|---|---|
| **Coolify PostgreSQL Database** | Container `coolify-db` (Auto backup ក្នុង Coolify) | ប្រចាំថ្ងៃ | ផ្ទុក Projects, Apps, Env vars (encrypted) |
| **Coolify Installation Secrets (`APP_KEY`)** | `/data/coolify/source/.env` | ម្តងពេលដំឡើង & ពេល upgrade | **សំខាន់បំផុត!** បាត់វាមិនអាច decrypt secrets បានទេ |
| **Transaction Audit Log Volume** | Docker volume `sk_pos_display_logs_prod` (`/app/logs/transactions.jsonl`) | ប្រចាំថ្ងៃ | ភស្តុតាងប្រតិបត្តិការ ABA PayWay |
| **Upstash Redis Backup** | Upstash Console → Backups | ប្រចាំថ្ងៃ (Cloud) | Live sessions & 90-day transaction index |
| **Recovery Copy នៃ API Keys** | Bitwarden / 1Password (Offline Encrypted) | ពេលបន្ថែម ឬ rotate key | ការពារពេល Coolify values ត្រូវបាន Lock |

---

## ៤. Script Backup ស្វ័យប្រវត្តិលើ Ubuntu Server

បង្កើត script `/usr/local/sbin/sk-pos-backup.sh`៖

```bash
#!/usr/bin/env bash
set -euo pipefail

BACKUP_ROOT="/opt/backups/sk-pos-display"
STAMP="$(date +%Y%m%d-%H%M%S)"
DEST="$BACKUP_ROOT/$STAMP"
mkdir -p "$DEST"
chmod 700 "$BACKUP_ROOT" "$DEST"

# 1. Backup Coolify PostgreSQL DB
docker exec coolify-db pg_dump -U coolify coolify | gzip > "$DEST/coolify-db.sql.gz"

# 2. Backup Coolify source .env (contains APP_KEY for decrypting secrets!)
cp /data/coolify/source/.env "$DEST/coolify-source.env"
chmod 600 "$DEST/coolify-source.env"

# 3. Backup POS Display transaction audit log volume
docker run --rm \
  -v sk_pos_display_logs_prod:/data:ro \
  -v "$DEST":/backup \
  alpine tar czf /backup/pos-display-logs.tar.gz -C /data .

# 4. Keep last 14 days of local backups
find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} +

echo "[$(date -Is)] Backup completed: $DEST"
```

ដាក់សិទ្ធិ និងកំណត់ Cron ប្រចាំថ្ងៃម៉ោង `02:30` (ម៉ោងមិនមាន cashier ប្រើប្រាស់)៖

```bash
sudo chmod 700 /usr/local/sbin/sk-pos-backup.sh
sudo crontab -e
# បន្ថែមបន្ទាត់៖
# 30 2 * * * /usr/local/sbin/sk-pos-backup.sh >> /var/log/sk-pos-backup.log 2>&1
```

> ត្រូវ Copy backup directory ទៅកន្លែង **Off-site** (ឧ. NAS / S3 / Google Drive encrypted archive) ជាប្រចាំ ដោយប្រើ `rclone` ឬ `gpg` encryption។

---

## ៥. របៀប Restore Backup (Restore Procedure)

### A. Restore Transaction Audit Logs

```bash
BACKUP_FILE="/opt/backups/sk-pos-display/<STAMP>/pos-display-logs.tar.gz"
docker run --rm \
  -v sk_pos_display_logs_prod:/data \
  -v "$(dirname "$BACKUP_FILE")":/backup:ro \
  alpine sh -c "tar xzf /backup/$(basename "$BACKUP_FILE") -C /data && chown -R 1000:1000 /data"
```

### B. Restore Coolify Panel & Encrypted Secrets (លើ Server ថ្មី)

1. ដំឡើង Coolify ថ្មីតាម [INSTALLATION.md](INSTALLATION.md)។
2. ជំនួស `/data/coolify/source/.env` ដោយ file `coolify-source.env` ពី Backup (`chmod 600`)។
3. Restore database៖
   ```bash
   gunzip -c /opt/backups/sk-pos-display/<STAMP>/coolify-db.sql.gz | docker exec -i coolify-db psql -U coolify coolify
   ```
4. Restart Coolify stack (`docker compose -f /data/coolify/source/docker-compose.yml -f /data/coolify/source/docker-compose.prod.yml up -d`)។
5. Login ចូល Coolify ហើយផ្ទៀងផ្ទាត់ Environment Variables និង Applications។
6. **សាកល្បង Recovery Checklist:** ពិនិត្យ `/health?check=redis`, Store isolation (KS2 vs NR3), និង `docker ps`។
