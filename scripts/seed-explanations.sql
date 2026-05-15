-- Starter explanations for the Sentinel "what is this?" tooltips.
-- Seeded May 14 2026. Edit freely — `pattern` is the primary key.
-- Lookup order: exact match → broader prefixes → 'fallback'.

INSERT OR REPLACE INTO alert_explanations (pattern, title, body, links) VALUES

("proxmox-storage:local-lvm",
 "local-lvm — Proxmox NVMe thin pool",
 "The fast NVMe-backed LVM thin pool on Gort. Every VM disk except the ZFS-backed ones lives here. **If this fills to 100%, every write from every VM stalls** — that is what caused the May 14 crash. Watch this carefully.\n\nFix when high: identify the largest VM disk fill, consider moving to big_storage, or fstrim inside VMs to release deleted blocks back to the pool.",
 NULL),

("proxmox-storage:big_storage",
 "big_storage — ZFS pool on HDDs",
 "Spinning-disk ZFS pool (raidz1) on Gort. Bulk storage for VMs that do not need NVMe speed. forge-inference primary now lives here as of May 14. ~18 TB capacity.",
 NULL),

("proxmox-storage:backup-drive",
 "backup-drive — Local backup target",
 "Local backup directory used by restic. Holds the on-host copy of the 3-2-1 backup strategy. Not where VM disks live.",
 NULL),

("proxmox-storage:local",
 "local — Proxmox host root",
 "Proxmox host filesystem (/var/lib/vz). Used for ISOs, container templates, and small bits. Not where VM disks live.",
 NULL),

("metric:container_down",
 "Container is not running",
 "A Docker container we are watching is in a state other than `running` — typically `exited`, `restarting`, or `dead`. Check `docker ps -a` on the affected host, and `docker logs <name>` to see why it stopped.\n\nIf the container is short-lived (EQUIPA worktree, test container), this alert can be noise — snooze the pattern.",
 NULL),

("metric:disk_percent",
 "Disk fill % inside the VM",
 "Disk usage as the VM guest OS sees it. This does NOT reflect the Proxmox thin pool — that is a separate panel (Proxmox Storage Pools). The VM can show 50% used while the underlying pool is at 100%.",
 NULL),

("metric:memory_percent",
 "Memory usage inside the VM",
 "RAM used as reported by /proc/meminfo (MemTotal - MemAvailable). High memory does not always mean a problem — Linux caches aggressively.",
 NULL),

("metric:cpu_percent",
 "CPU load inside the VM",
 "Sample-delta CPU usage over a 1-second window. Bursts to high values are normal during builds, training, or scans.",
 NULL),

("metric:backup_stale",
 "Backup recency check",
 "Last successful restic snapshot is older than the threshold (default 24h). Verify the backup repo is reachable and the cron is still firing. Stale backups during a recovery scenario are how you lose work.",
 NULL),

("metric:service_down",
 "Host unreachable",
 "Sentinel could not collect metrics from this host. Could mean: host crashed, network outage, SSH refused, sudoer config changed, or storage layer froze (see Proxmox Storage Pools panel).",
 NULL),

("container:valkey",
 "Valkey — in-memory key-value store",
 "Valkey is an open-source Redis fork (forked after Redis 2024 license change to RSAL/SSPL). Used in the Forgeborn stack for caching and pub-sub. Lives in a Docker container.\n\n**If alerting as `restarting`**: usually a startup config issue. Check `docker logs valkey` on the affected host. If it has been restarting for days, it is probably crash-looping silently.",
 NULL),

("fallback",
 "No explanation written yet",
 "We do not have a curated explanation for this alert yet. Add one via `PUT /api/explanations` or by editing the `alert_explanations` table directly.",
 NULL);
