-- Panel-level explanations for each guard.html section.
-- Seeded May 14 2026.

INSERT OR REPLACE INTO alert_explanations (pattern, title, body, links) VALUES

("panel:proxmox-storage",
 "Proxmox Storage Pools",
 "Live fill % for every storage pool on the Proxmox host (Gort).\n\n**Why this panel matters:** If a storage pool reaches 100%, every VM with disks on that pool stalls — the May 14 outage started exactly this way (local-lvm thin pool hit 100%, 4 VMs filesystem-errored simultaneously).\n\nTraffic lights: green <80%, yellow 80–90%, red 90–95%, critical ≥95%. Pulls from PVE API every 60s.",
 NULL),

("panel:ssl",
 "SSL Certificate Status",
 "Days remaining on every TLS certificate Sentinel knows about. Green when >30 days, yellow 14–30, red <14, expired = critical.\n\nFix when red: renew the cert (Let's Encrypt → `certbot renew` on the host, or push a fresh cert into the relevant service). Snooze if a cert is intentionally retiring soon.",
 NULL),

("panel:services",
 "Service Health",
 "TCP-level reachability check for each watched service. Sentinel opens a socket to host:port and times the response. Down = no response within timeout; up = handshake completed.\n\nLatency is informational — values fluctuate with network and host load. The DOWN state is the one to act on.",
 NULL),

("panel:fail2ban",
 "Fail2ban Status",
 "Active jails on each host. `Currently banned` = IPs in the active banlist right now. `Total banned` = lifetime ban count (running total, never decreases).\n\nSpikes in `Currently failed` mean someone is trying credentials. Healthy hosts typically have 0 currently banned and a slowly-growing total. Snooze a noisy jail (e.g. honeypot) if intentional.",
 NULL),

("panel:ports",
 "Open Ports",
 "Listening TCP ports per host, as reported by `ss -tlnp`. Colour key: green = well-known/expected (22, 80, 443…); orange = high port (likely a service); red = unusual or unknown.\n\nAn unfamiliar listening port is worth a look — could be a forgotten dev process, or a compromise. Run `ss -tlnp | grep :PORT` on the host to identify.",
 NULL),

("panel:deps",
 "Dependency Vulnerabilities",
 "`npm audit` summaries for each tracked project. Counts by severity (Critical/High/Moderate/Low). Pulls from each repo's lockfile on a schedule.\n\nCritical = patch now. High = patch this week. Moderate/Low = patch on the next regular bump. Snooze a project that intentionally pins a vulnerable transitive dep.",
 NULL),

("panel:backups",
 "Backup Status",
 "Age of the most recent successful backup for each job. Status goes red when older than the configured `stale_hours` threshold (default 24h).\n\nA stale backup during a recovery scenario is how you lose work. Investigate the cron and the restic repo first.",
 NULL),

("panel:resources",
 "System Resource Alerts",
 "Live CPU/memory/disk fill per host, with traffic lights. Sourced from in-VM agents (Sentinel SSH-pull or local push).\n\nThresholds default to: CPU red >90 / yellow >70, MEM red >85 / yellow >70, DISK red >90 / yellow >75. **Disk % here is the VM guest view — the Proxmox pool % is a separate panel.**",
 NULL);
