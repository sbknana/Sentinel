# CLAUDE.md — Sentinel

**TheForge project_id:** 26 · **Status:** Active · **Copyright:** 2026, Forgeborn

Real-time infrastructure monitoring dashboard for the Forgeborn environment.
Monitors VMs, Docker containers, services, backups, Proxmox storage, and EQUIPA
orchestrator activity — replacing the manual "SSH into every VM to check health"
workflow with one auto-refreshing dashboard plus proactive alerting.

Runs as a systemd service on Claudinator. **HTTP on :3002, HTTPS on :3003**
(HTTPS is only used for the Web Speech mic in the voice panel).

---

## Tech Stack

- **Runtime:** Node.js 22+ · **Server:** Express 4
- **DB:** SQLite via `better-sqlite3` (WAL mode) — `data/sentinel.db`
- **Real-time:** Server-Sent Events (one-way push; auto-reconnects, proxy-friendly)
- **SSH:** `ssh2` (pure-JS, connection-pooled — no shell-out for remote metrics)
- **Scheduling:** `node-cron` · **Frontend:** vanilla HTML/CSS/JS, no build step

`package.json` is the authoritative dependency list.

---

## Architecture

Four subsystems inside one Node process:

1. **Collectors** (`src/collectors/`) — run every `collection_interval_seconds`
   (default 30s). SSH into each remote host (or run locally on Claudinator),
   gather system metrics, Docker status, backup recency, GitHub releases, and
   ForgeRecon news. Write timestamped rows to SQLite.
2. **Alert engine** (`src/alerts/engine.js`) — after each cycle, evaluates
   metrics against `alerts` rules, fires/auto-resolves `alert_history`, honours
   snoozes, and can trigger opt-in self-healing (`alerts/healing.js`).
3. **API server** (`src/server.js`) — Express REST API + static dashboard.
4. **SSE broadcaster** (`src/sse.js`) — pushes `metric` / `container` / `alert`
   events to connected dashboards.

`src/server.js` is the entry point. `src/scheduler.js` drives the collection
and maintenance cron jobs.

---

## Monitored Hosts

Config-driven — defined in `config.json` `hosts[]`, never hardcoded. Each host
is `type: local` (Claudinator itself) or `type: ssh`. Adding a host is a config
edit, not a code change. Query `config.json` for the current list.

---

## Data Model

The authoritative schema lives in `src/db/index.js` (`initSchema()`). Tables:

| Table | Purpose |
|-------|---------|
| `hosts` | Monitored machines (local or ssh connection details) |
| `metrics` | Time-series CPU/mem/disk/load/uptime per host |
| `containers` | Docker container snapshots per host |
| `alerts` | Alert rules: metric, operator, threshold, severity, cooldown |
| `alert_history` | Fired alerts log with `resolved_at` |
| `backups` | Backup job recency + status |
| `alert_snoozes` | Active alert suppressions (see Snooze system below) |
| `alert_explanations` | Curated "what is this?" tooltip content |

Collector-specific tables (recon news, GitHub releases) are also defined in
`db/index.js`. **Retention:** metrics 7d full then downsampled to 30d;
containers 7d; alert_history 90d — enforced by `src/maintenance.js` on a
recurring schedule.

---

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/status` | System health summary (hosts, containers, active alerts) |
| GET | `/api/hosts`, `/api/hosts/:id` | Host list / detail with latest metrics |
| GET | `/api/hosts/:id/metrics` | Historical metrics (`from`,`to`,`interval`) |
| GET | `/api/containers`, `/api/containers/:hostId` | Container status |
| POST | `/api/containers/:hostId/:name/restart` | Manually restart a container |
| GET/POST/PUT/DELETE | `/api/alerts`, `/api/alerts/:id` | Alert rule CRUD |
| GET | `/api/alerts/history` | Fired alerts log (`from`,`to`,`severity`) |
| POST | `/api/alerts/:id/acknowledge` | Acknowledge an active alert |
| GET | `/api/backups` | Backup job status |
| GET | `/api/guard/*` | ForgeGuard panels (SSL, services, ports, deps, fail2ban, Proxmox storage) |
| GET | `/api/events` | SSE stream |
| GET/PUT | `/api/config` | Read / update configuration |
| * | `/api/snoozes`, `/api/explanations` | See Snooze & Explanation system below |

TheForge data is read directly through Claude — Sentinel has no `/api/forge/*`
data endpoints.

---

## Alert Snooze & Explanation System

Added 2026-05-15. Lets the operator silence noisy alerts for a fixed window and
attach curated tooltips to any panel or card.

**Snoozes** (`alert_snoozes`, `src/snoozes.js`) — pattern keys are
colon-delimited, e.g. `proxmox-storage:local-lvm`, `service:valkey`,
`metric:container_down:host:1`. `isSnoozed()` walks broader prefixes, so a
snooze on `metric:container_down` suppresses every host's container-down alert.
Suppression is enforced in `alerts/engine.js` and `collectors/docker.js`.
Durations: `10m` / `1h` / `1d` / `1w` / `1mo` / `forever`.

**Explanations** (`alert_explanations`) — same exact→prefix→`fallback` lookup.
Seeded by `scripts/seed-explanations.sql` (per-alert) and
`scripts/seed-panel-explanations.sql` (panel-level). Body supports `**bold**`
and newlines. Edit live via `PUT /api/explanations` — no redeploy.

**Frontend** (`public/guard.html`) — `cardControlsHtml(pattern)` renders a `?`
icon (opens the explanation modal) and a snooze button on every panel header
and card row. Snoozed cards dim and show a time-remaining pill; the popover
offers all durations plus Unsnooze.

| Method | Path | Notes |
|--------|------|-------|
| GET | `/api/snoozes` | List active snoozes |
| GET | `/api/snoozes/check?pattern=` | Matching snooze (prefix-aware) or null |
| POST | `/api/snoozes` | `{ pattern, duration, reason? }` |
| DELETE | `/api/snoozes/:id` · `/api/snoozes/by-pattern/clear?pattern=` | Unsnooze |
| GET | `/api/explanations?pattern=` | Tooltip text (exact→prefix→fallback) |
| GET | `/api/explanations/all` | List all (for editing) |
| PUT/DELETE | `/api/explanations`, `/api/explanations/:pattern` | Upsert / delete |

---

## Project Layout

```
src/
  server.js              Entry point — Express app, routes, HTTP+HTTPS, SSE
  config.js              Loads config.json + env
  db/index.js            SQLite init + schema (authoritative)
  scheduler.js           Cron: collection cycles + maintenance
  maintenance.js         Retention pruning
  seed.js                Seeds hosts/alerts from config on startup
  sse.js  ssh.js  snoozes.js
  collectors/            index, vm-health, docker, backup, github, recon
  alerts/                engine.js (snooze-aware), healing.js
  routes/                status, hosts, containers, alerts, backups, guard,
                         snoozes, explanations, events, configRoute, recon,
                         healing, voice, forge
public/                  index.html, guard.html, recon.html, voice.html,
                         sentinel-nav.js
scripts/                 initial-prune.js, seed-explanations.sql,
                         seed-panel-explanations.sql
```

---

## Configuration (`config.json`)

Key fields:

- `port` — HTTP port (currently **3002**; HTTPS auto-binds `port+1`)
- `collection_interval_seconds` — collector cadence (30)
- `theforge_db_path` — `/srv/forge-share/AI_Stuff/TheForge/theforge.db`
- `hosts[]` — monitored machines (see Monitored Hosts above)
- `default_alerts[]` — alert rules seeded on first run: disk >90% critical,
  memory >85% warning, cpu >95% warning, backup_stale >24h warning
- `retention{}` — see Data Model
- `backups[]` — backup jobs with `stale_hours` thresholds

---

## Design Notes

- **`ssh2`, not shell exec** — avoids injection, pools connections per host.
- **SQLite, not Prometheus/InfluxDB** — at this scale (handful of hosts, 30s
  cadence) SQLite is plenty; retention pruning keeps the file small.
- **SSE, not WebSockets** — only need server→client push; SSE auto-reconnects.
- **Vanilla frontend** — single-page card dashboard; no framework or build step.
- **TheForge integration is read-only** — Sentinel never writes TheForge's DB.
- **Self-healing is opt-in** — a container only auto-restarts if its
  `auto_restart` flag is explicitly set; nothing restarts by default.

---

## Deployment

systemd service on Claudinator: `/etc/systemd/system/sentinel.service`
(`Type=simple`, `ExecStart=/usr/bin/node src/server.js`,
`WorkingDirectory=/srv/forge-share/AI_Stuff/Sentinel`, `Restart=always`).

**Secrets** (`ANTHROPIC_API_KEY`, `ELEVENLABS_API_KEY`, `PROXMOX_API_TOKEN`,
plus `PROXMOX_HOST`/`PROXMOX_NODE`) are set as `Environment=` lines in the unit
file — per Forgeborn spec, env vars live in systemd, not `.env`. Never commit
the unit file with real values.

```bash
sudo systemctl restart sentinel
sudo systemctl status sentinel
journalctl -u sentinel -f
```

---

## Common Commands

```bash
cd /srv/forge-share/AI_Stuff/Sentinel
npm install
npm start                              # node src/server.js
npm run dev                            # --watch mode
curl http://localhost:3002/api/status  # health check
curl -N http://localhost:3002/api/events   # watch the SSE stream
```

---

## Security Notes

- API has no auth — it binds for LAN/Tailscale access only; do not expose it
  to the public internet without adding authentication.
- SSH keys live in the user's `~/.ssh`, never in the repo.
- Container restarts are gated behind the per-container `auto_restart` flag.
- TheForge DB is read-only from Sentinel's side.
- PostgreSQL/API credentials: never put `! @ # $ %` in any password Sentinel
  uses — breaks `scram-sha-256` over connection URLs.
