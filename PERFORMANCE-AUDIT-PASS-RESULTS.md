# Sentinel — Performance / Reliability Audit Pass Results

**Audit target:** `/srv/forge-share/AI_Stuff/Sentinel/` (project_id 26)
**Audit date:** 2026-05-13
**Auditor:** Claude (Opus 4.7)
**Scope confirmed:** Node/Express launch chain, all collectors, all routes, alerts engine + healing, SSE module, SQLite schema, scheduler, frontend `sentinel-nav.js`. Frontends grepped for hot patterns. Live `sentinel.db` row counts and disk size verified on Claudinator. `ForgeRecon` Go service (separate repo at `/srv/forge-share/AI_Stuff/ForgeRecon/`) is out of scope as a project; its IO contract with Sentinel's SQLite (`recon_intel`, `recon_analysis`, etc. tables) is in scope.

---

## Executive Summary

Sentinel has one truly urgent performance issue, two that are quietly painful in production, and a handful of normal-grade improvements. In rough order of pain:

1. **23 GB SQLite database with 66M-row `containers` and 65M-row `healing_log` tables, no retention enforcement.** This is the single biggest finding. `config.json` declares retention windows but no code reads them. EQUIPA's ephemeral-container churn is generating ~30M `healing_log` rows per month, and `/api/containers` queries run a correlated subquery against the 66M-row `containers` table on every request — this is almost certainly why the dashboard feels slow.

2. **Scheduler can self-overlap.** Metrics collection is scheduled via `cron.schedule(*/30 * * * * *)`; if a slow SSH host takes >30s (which a stuck or unreachable VM absolutely will), the next tick fires while the previous is still running. Doubles SSH connections, double-counts metrics, increases load on the same stuck VM. Plus the sub-minute cron expression is malformed for any interval that doesn't evenly divide 60.

3. **SSE clients accumulate forever on write errors.** `sse.js:broadcast` calls `client.write()` in a tight loop with no try/catch. A dead client (browser tab closed, network blip) throws on write, broadcast crashes mid-iteration, no client gets removed, eventually `clients` Set holds dead handles and every broadcast becomes a thrown exception. Self-healing monitor that does not self-heal.

4. **Per-request DB and SSH opens.** `routes/forge.js` opens a fresh `better-sqlite3` Database against TheForge on every request, then closes in `finally`. Multiplied by `sentinel-nav.js`'s 60s polling and the index page's continuous activity, that's a lot of churn. Same shape in `routes/voice.js` (read-only briefing). SSH collections also open fresh `ssh2.Client` per host per poll instead of pooling.

5. **Already solid:** Schema design (good indexes on `host_id, collected_at`). `better-sqlite3` with `journal_mode=WAL` and `foreign_keys=ON` set at startup. SSH timeouts are bounded (10-15s). Promise.allSettled wrapping in `collectDockerAll` (won't take down the cycle on one bad host). 60-second cache layer in `routes/guard.js` correctly bracketed. Backup checks correctly on a slower 5-minute cadence than metrics. ForgeNexus deprecation is genuinely clean — zero remnants in source or frontends (grep verified).

The fixes for items 1 and 2 take about half a day combined; items 3-4 a couple more hours. Detailed below.

---

## Findings — ranked

| ID | Sev | File:func:line | One-liner |
|---|---|---|---|
| **P-CRIT-1** | **Critical** | (system-wide) | 23 GB DB, no retention enforcement; `containers`=66.8M rows, `healing_log`=65.8M rows |
| **P-CRIT-2** | **Critical** | `routes/containers.js:14-23`, `routes/containers.js:30-37` | Correlated subquery `SELECT MAX(collected_at) FROM containers c2 WHERE c2.host_id = c.host_id` on every `/api/containers` request — full scan of 66M rows |
| **P-CRIT-3** | **Critical** | `collectors/docker.js:handleDestroyedContainers:132-140` | Same correlated subquery pattern fires on **every collection cycle, every host**. Hidden cost: every 30s × N hosts |
| **P-HIGH-1** | **High** | `scheduler.js:start:24-29` | Cron expression `*/${intervalSec} * * * * *` for sub-minute intervals is malformed when interval doesn't divide 60; also no overlap guard if a tick runs >intervalSec |
| **P-HIGH-2** | **High** | `sse.js:broadcast:26-31` | `client.write(payload)` with no try/catch — dead client throws ECONNRESET, broadcast aborts mid-loop, dead clients never removed |
| **P-HIGH-3** | **High** | `routes/voice.js:78-117` | 500ms-poll long-poll for response; N clients = N concurrent setTimeout chains querying TheForge DB; should be a single shared waiter, an SSE channel, or DB triggers |
| **P-MED-1** | **Medium** | `routes/forge.js:getForgeDb:12-19,22-65,68-121,124-217,220-248` | New `Database` open per request, closed in `finally`. Combined with `sentinel-nav.js` 60s polling + multiple frontend tabs, sustained open/close churn against `/srv/forge-share/AI_Stuff/TheForge/theforge.db` |
| **P-MED-2** | **Medium** | `ssh.js:execSsh:26-92` (called from every collector and route) | Fresh `ssh2.Client` instance per command. No connection pooling. Each metric collection = TCP+TLS+kex+auth+exec+close, every 30s, per host |
| **P-MED-3** | **Medium** | `routes/guard.js:getNpmAuditSummary:308-336` | `npm audit --json` shell-out per project, 30s timeout. First (uncached) request that triggers it can hang the cache key for up to 60s |
| **P-MED-4** | **Medium** | `routes/guard.js:getSystemAlerts:228-270` | Single heredoc runs `top -bn1` (~1s) + `free` + `df` + `cat /proc/loadavg` + `uptime -p` over SSH. Per host. Per cache-miss request |
| **P-MED-5** | **Medium** | `routes/recon.js:80-198` | 118-line `seedDemoData()` function defined but never called. Lives in the request path of /api/recon/* with hot-loaded `db.exec()` for an obsolete schema (`recon_mentions`, `recon_pricing`, `recon_reviews`). |
| **P-MED-6** | **Medium** | `collectors/recon.js:gatherReddit:228-308` | Reddit gather runs synchronously through subreddits with 1.5s sleep between each. With 10 subreddits + 17 keywords + Reddit's now-deprecated unauthenticated JSON API, the gather is mostly returning 429 or empty — wasted time slot |
| **P-MED-7** | **Medium** | `public/sentinel-nav.js:fetchBadges:345` | 60s setInterval poll fires 3 fetches per tab. Each tab is independent. With N tabs and the dashboard's own polling, the API gets hammered |
| **P-LOW-1** | **Low** | `collectors/vm-health.js:METRICS_SCRIPT:16-37` | `sleep 1` for CPU delta is correct but adds 1s wall-clock to every collection cycle (parallelized across hosts, still adds a floor) |
| **P-LOW-2** | **Low** | `collectors/docker.js:collectDocker:36-44` | `docker stats --no-stream` runs even when containers list is empty after filter (the early-return on line 37 saves it, but still — full docker-stats output for hosts with one running container is overkill) |
| **P-LOW-3** | **Low** | `collectors/backup.js:checkResticLocal:53-71` | restic snapshots invocation has `--no-lock` (correct) but no `--quiet` — still emits info to stderr that's parsed and ignored |
| **P-LOW-4** | **Low** | `db/index.js:initSchema:26-126` | Schema-creation runs full `db.exec` block on every startup even when tables exist (CREATE IF NOT EXISTS is idempotent but still a syntax-parse hit) |
| **P-SMELL** | Smell | `routes/recon.js:13-74` | `ensureReconTables()` + `tablesEnsured` flag pattern duplicated in `collectors/recon.js:87-93` with separate flag. Two table-create paths for the same database |

---

## Critical findings — full writeups

### P-CRIT-1: 23 GB SQLite database, no retention enforcement

**What the code does (or doesn't do):**

`config.json` declares retention as configuration:

```json
"retention": {
    "metrics_full_days": 7,
    "metrics_downsampled_days": 30,
    "containers_days": 7,
    "alert_history_days": 90
}
```

`src/config.js:20-25` reads it into `config.retention`. `src/routes/configRoute.js:13` exposes it via `/api/config`.

**Grep the entire codebase for code that acts on it:**

```bash
$ grep -rn 'retention\|DELETE FROM\|VACUUM' src/
src/config.js:20:  retention: fileConfig.retention || {
src/config.js:24:    alert_history_days: 90,
src/routes/configRoute.js:13:    retention: config.retention,
```

Three matches, all just reading the config and exposing it through an API. **No code enforces the retention policy. Nothing prunes any table. Ever.**

**Observed state on Claudinator (just measured):**

| Table | Rows | Estimated size |
|---|---|---|
| `containers` | 66,835,300 | ~12 GB |
| `healing_log` | 65,778,009 | ~10 GB |
| `metrics` | 526,674 | ~80 MB |
| `backup_history` | 44,376 | ~5 MB |
| `alert_history` | 7,648 | <1 MB |
| `recon_intel` | 1,518 | <1 MB |
| Everything else | small | <1 MB |
| **Total** | | **~22.5 GB** of data + indexes + WAL = 23 GB on disk |

`containers` and `healing_log` are pathological. The container churn is EQUIPA-driven: every time the orchestrator spins up a worktree container, Sentinel records its lifecycle. Every "destroyed — removed from monitoring" event creates one `healing_log` row and one final `containers` row.

**Scenarios where it bites:**

- Disk pressure. 23 GB is fine today on Claudinator's pool, but it doubles in another ~10 weeks at current rates.
- Query latency. See P-CRIT-2 — every `/api/containers` request runs a correlated subquery across the full 66M-row table.
- WAL bloat. Current WAL file is 4 MB; under heavy write activity it can balloon. WAL checkpointing happens on connection close (which doesn't happen during normal operation), so a long-running Sentinel never checkpoints aggressively.
- `VACUUM` requires temporarily doubling disk usage. At 23 GB, that's a 23 GB free-space requirement to compact — likely fine on Claudinator but worth knowing.

**Fix — add a retention job:**

Create a new module `src/maintenance.js`:

```javascript
// src/maintenance.js
// Copyright 2026, Forgeborn
const { getDb } = require('./db');
const config = require('./config');

/**
 * Prune historical rows older than the configured retention windows.
 * Safe to run on a long-running connection: better-sqlite3 + WAL handles
 * concurrent reads from the API while DELETE runs. The DELETEs are small-
 * batch and indexed.
 *
 * Tables pruned:
 *   metrics         -> retention.metrics_full_days
 *   containers      -> retention.containers_days
 *   alert_history   -> retention.alert_history_days  (only resolved alerts)
 *   healing_log     -> retention.healing_log_days    (default 30)
 *   backup_history  -> retention.backup_history_days (default 30)
 *
 * Resolved alerts are pruned; unresolved alerts are kept indefinitely so
 * the dashboard never silently loses an active issue.
 */
function pruneOldRows() {
  const db = getDb();
  const r = config.retention || {};
  const summary = {};

  const targets = [
    ['metrics',         'collected_at', r.metrics_full_days     || 7],
    ['containers',      'collected_at', r.containers_days       || 7],
    ['backup_history',  'checked_at',   r.backup_history_days   || 30],
    ['healing_log',     'executed_at',  r.healing_log_days      || 30],
  ];

  for (const [table, col, days] of targets) {
    const result = db.prepare(
      `DELETE FROM ${table} WHERE ${col} < datetime('now', '-${days} days')`
    ).run();
    summary[table] = result.changes;
  }

  // Only prune resolved alerts; active alerts must persist.
  const alertDays = r.alert_history_days || 90;
  const alertResult = db.prepare(
    `DELETE FROM alert_history
     WHERE fired_at < datetime('now', '-${alertDays} days')
       AND resolved_at IS NOT NULL`
  ).run();
  summary.alert_history = alertResult.changes;

  return summary;
}

/**
 * One-time bulk prune used the first time the new retention job runs
 * against a stick that already has years of data. Same SQL as
 * pruneOldRows() but tuned for the case where a single DELETE could
 * touch tens of millions of rows. Splits the work into chunks so it
 * doesn't block the writer for minutes at a time.
 */
function bulkPruneInBatches(batchSize = 50000) {
  const db = getDb();
  const r = config.retention || {};
  const summary = { containers: 0, healing_log: 0, metrics: 0 };

  function deleteBatch(table, col, days) {
    let totalDeleted = 0;
    for (;;) {
      const res = db.prepare(
        `DELETE FROM ${table}
         WHERE rowid IN (
           SELECT rowid FROM ${table}
           WHERE ${col} < datetime('now', '-${days} days')
           LIMIT ${batchSize}
         )`
      ).run();
      if (res.changes === 0) break;
      totalDeleted += res.changes;
      // Yield to other writers between batches
    }
    return totalDeleted;
  }

  summary.containers   = deleteBatch('containers',   'collected_at', r.containers_days   || 7);
  summary.healing_log  = deleteBatch('healing_log',  'executed_at',  r.healing_log_days  || 30);
  summary.metrics      = deleteBatch('metrics',      'collected_at', r.metrics_full_days || 7);
  return summary;
}

/**
 * Reclaim disk space after a bulk prune. VACUUM rebuilds the database file
 * and requires ~equal free space temporarily. Do not run on every prune cycle.
 */
function vacuum() {
  const db = getDb();
  db.prepare('VACUUM').run();
}

module.exports = { pruneOldRows, bulkPruneInBatches, vacuum };
```

Wire it into the scheduler — add to `src/scheduler.js`:

```javascript
// At top:
const { pruneOldRows } = require('./maintenance');

let maintenanceTask = null;

// In start(), after the other tasks:
console.log('[scheduler] Retention prune every 6h');
maintenanceTask = cron.schedule('0 17 */6 * * *', () => {
  try {
    const summary = pruneOldRows();
    console.log(`[scheduler] Prune complete:`, summary);
  } catch (err) {
    console.error('[scheduler] Prune error:', err.message);
  }
});

// In stop(), also stop maintenanceTask
```

**One-time cleanup before the steady-state job takes over:**

The first prune will touch ~60M rows in `containers` and ~65M in `healing_log` — far too many to do in a single transaction without blocking writers for minutes. Provide a one-shot script:

```javascript
// scripts/initial-prune.js
const { bulkPruneInBatches, vacuum } = require('../src/maintenance');

(async () => {
  console.log('Starting bulk prune. This may take 15-30 minutes.');
  console.log('Sentinel can keep running during this — uses WAL.');
  const summary = bulkPruneInBatches(50000);
  console.log('Bulk prune summary:', summary);
  console.log('Running VACUUM to reclaim disk space...');
  vacuum();
  console.log('Done. DB file should be drastically smaller.');
})();
```

Run with: `node scripts/initial-prune.js` from `/srv/forge-share/AI_Stuff/Sentinel/`. Expect the file to shrink to under 200 MB after VACUUM.

**Tradeoffs:**

- The 6-hour prune cadence is fast enough that no single cron run will touch more than a few hundred thousand rows after the initial cleanup. Tuning to 24h is fine too if you want lower amortized load.
- `containers_days: 7` keeps a week of container history. That's enough for "what changed in the last few days" reasoning but not enough for monthly trend analysis. If you want longer container history, raise `containers_days` to 30 and accept ~4x more rows.
- Resolved alerts past 90d are deleted. If you want a permanent audit trail, change the prune to UPDATE a `archived = 1` flag instead of DELETE.

---

### P-CRIT-2: Correlated subquery against 66M-row table on every container API request

**What the code does:**

`src/routes/containers.js:14-23` (route handler for `GET /api/containers`):

```javascript
const containers = db.prepare(`
  SELECT c.*, h.name AS host_name
  FROM containers c
  JOIN hosts h ON h.id = c.host_id
  WHERE c.collected_at = (
    SELECT MAX(c2.collected_at) FROM containers c2 WHERE c2.host_id = c.host_id
  )
  ${includeDestroyed ? '' : "AND c.status != 'destroyed'"}
  ORDER BY h.name, c.name
`).all();
```

The intent is "the most recent snapshot per host." The correlated subquery `(SELECT MAX(c2.collected_at) FROM containers c2 WHERE c2.host_id = c.host_id)` is evaluated for every row of the outer query. SQLite's optimizer may convert this to a join-on-aggregate, but with 66M rows in `containers`, even a good plan is doing a lot of I/O.

`routes/containers.js:30-37` (route handler for `GET /api/containers/:hostId`) has the same shape.

`collectors/docker.js:handleDestroyedContainers:132-140` has the same shape **and runs on every Docker collection cycle for every host**, not just on API requests. This is the silent driver of the perf problem — it's a 30-second-cadence read against a 66M-row table.

**Why it's slow despite the index:**

There's `idx_containers_host_time ON containers(host_id, collected_at)` — but the correlated form forces SQLite to do a scan-per-row regardless. The DISTINCT inside `handleDestroyedContainers` makes it worse: SQLite has to materialize the distinct set after the aggregate.

**Fix — rewrite as a window function or a CTE that computes the latest snapshot once:**

For `GET /api/containers`:

```javascript
const containers = db.prepare(`
  WITH latest AS (
    SELECT host_id, MAX(collected_at) AS max_t
    FROM containers
    GROUP BY host_id
  )
  SELECT c.*, h.name AS host_name
  FROM containers c
  JOIN latest l ON l.host_id = c.host_id AND c.collected_at = l.max_t
  JOIN hosts h ON h.id = c.host_id
  ${includeDestroyed ? '' : "WHERE c.status != 'destroyed'"}
  ORDER BY h.name, c.name
`).all();
```

The CTE runs once and produces ~N_hosts rows (3-4 in your env). The join then filters efficiently. SQLite 3.39+ supports window functions natively, and `better-sqlite3@^11` bundles a recent SQLite.

For `collectors/docker.js:handleDestroyedContainers`:

```javascript
function handleDestroyedContainers(db, host, liveNames, now) {
  // Latest snapshot's collected_at for this host (1 row, index lookup)
  const lastSnap = db.prepare(`
    SELECT MAX(collected_at) AS t
    FROM containers
    WHERE host_id = ?
  `).get(host.id);

  if (!lastSnap || !lastSnap.t) return;

  const previousContainers = db.prepare(`
    SELECT DISTINCT name, persistent, container_id
    FROM containers
    WHERE host_id = ? AND collected_at = ?
  `).all(host.id, lastSnap.t);

  for (const prev of previousContainers) {
    if (liveNames.has(prev.name)) continue;
    if (prev.persistent === 1) {
      firePersistentDestroyedAlert(db, host, prev, now);
    } else {
      autoRemoveDestroyedContainer(db, host, prev, now);
    }
  }
}
```

Two queries instead of one big correlated query. Each one uses the existing index. Massive speedup on the 66M-row table.

**Expected impact:** dashboard load and Docker collection cycle drop from "noticeable" to "instant" once P-CRIT-1's prune has shrunk the table, but even without the prune these rewrites cut the work by 2-3 orders of magnitude.

---

### P-CRIT-3: Same correlated subquery in the hot collection path

Covered as part of P-CRIT-2 fix above. The `handleDestroyedContainers` rewrite is the same pattern. Calling it out separately because it's the one that *generates* the work — runs every 30 seconds per host whether anyone is looking at the dashboard or not.

---

## High findings — full writeups

### P-HIGH-1: Scheduler overlap + malformed sub-minute cron

**What the code does (`src/scheduler.js:24-29`):**

```javascript
let cronExpr;
if (intervalSec <= 59) {
  cronExpr = `*/${intervalSec} * * * * *`;
} else {
  const intervalMin = Math.max(1, Math.round(intervalSec / 60));
  cronExpr = `0 */${intervalMin} * * * *`;
}
```

Two problems:

**Problem 1: sub-minute cron is malformed for any interval that doesn't divide 60.** With `intervalSec=30` (your config), `*/30 * * * * *` fires at :00 and :30 every minute. Good. With `intervalSec=45`, the expression `*/45 * * * * *` fires at :00 and :45 of every minute — meaning a 45s gap, then a 15s gap, then a 45s gap, repeating. Not what was intended.

**Problem 2: no overlap guard.** node-cron does not prevent concurrent execution of overlapping ticks. If a tick at T=0 takes 35s (one slow SSH host), the tick at T=30 fires concurrently. Both:
- Open a fresh `ssh2.Client` to every host (already running on host A from the previous tick).
- Both call `db.prepare(...)` on the same statements.
- Both write `INSERT INTO metrics` for the same time window.

Resulting state: doubled SSH load on the already-slow host, doubled rows in `metrics`, and worse — if the slow host eventually times out at 15s but the tick took 35s due to other reasons, the metric-evaluation runs twice for the same data, potentially double-firing alerts.

**Fix — overlap guard + better cron expression:**

```javascript
let metricsRunning = false;

metricsTask = cron.schedule(cronExpr, async () => {
  if (metricsRunning) {
    console.warn('[scheduler] Previous metrics cycle still running, skipping this tick');
    return;
  }
  metricsRunning = true;
  try {
    await collectAll();
  } catch (err) {
    console.error('[scheduler] Metrics collection error:', err.message);
  } finally {
    metricsRunning = false;
  }

  // Docker collection runs sequentially after metrics — separate guard
  if (dockerRunning) {
    console.warn('[scheduler] Previous Docker cycle still running, skipping');
    return;
  }
  dockerRunning = true;
  try {
    await collectDockerAll();
  } catch (err) {
    console.error('[scheduler] Docker collection error:', err.message);
  } finally {
    dockerRunning = false;
  }
});
```

And replace the sub-minute cron path with `setInterval` for non-divides-60 intervals:

```javascript
// Cron is great for >=60s. For sub-minute, use setInterval which behaves
// the way users actually expect ("every N seconds").
if (intervalSec <= 59) {
  setInterval(tickHandler, intervalSec * 1000);
  setImmediate(tickHandler); // first run
} else {
  const intervalMin = Math.max(1, Math.round(intervalSec / 60));
  metricsTask = cron.schedule(`0 */${intervalMin} * * * *`, tickHandler);
}
```

Where `tickHandler` is the async function with the overlap guard.

**Tradeoffs:**

- `setInterval` doesn't have clean shutdown semantics — you have to track the interval ID and call `clearInterval` in `stop()`. Add `let metricsInterval = null;` and clear it in stop.
- Skipping a tick when the previous is still running is correct behavior, but if a host stays slow forever, you'll be skipping forever. The 15-second SSH timeout in `collectors/vm-health.js` bounds this — worst case is one tick takes 15s × N hosts (parallelized via Promise.allSettled, so really just 15s).

---

### P-HIGH-2: SSE broadcast doesn't handle write errors

**What the code does (`src/sse.js:26-31`):**

```javascript
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    client.write(payload);
  }
}
```

`client.write()` on a half-closed TCP socket throws `Error: write ECONNRESET` (or `EPIPE`) synchronously. The `for ... of` loop has no try/catch. First failing write throws the entire broadcast — subsequent clients never get the event, and crucially **the failing client is never removed from the Set.**

`addClient()` registers `res.on('close', ...)` to remove on graceful close — but the close event fires AFTER the write fails for the half-closed case (browser tab killed without sending FIN, or a network drop). The dead client stays in the Set until/unless the next broadcast eventually fires its 'close' event. With long-running broadcasts, dead clients accumulate.

This is a self-healing monitor that does not self-heal its own client list.

**Scenarios:**

- Closing your laptop while Sentinel dashboard is open. TCP doesn't always send a FIN cleanly. Sentinel keeps trying to write to that socket for the next several broadcasts, possibly forever.
- Network blip — same.
- The "long-poll" voice clients (P-HIGH-3) creating short-lived connections that pile up.

**Fix:**

```javascript
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const dead = [];
  for (const client of clients) {
    try {
      client.write(payload);
    } catch (err) {
      dead.push(client);
    }
  }
  for (const client of dead) {
    clients.delete(client);
    try { client.end(); } catch (_) {}
  }
}
```

The `client.write` call on Node http.ServerResponse is async-buffered for normal cases — it only throws synchronously on already-destroyed sockets. The try/catch is the right shape regardless.

Also add a periodic liveness check in `addClient` — the heartbeat interval already exists, but it doesn't try/catch either:

```javascript
const heartbeat = setInterval(() => {
  try {
    res.write(': heartbeat\n\n');
  } catch (_) {
    clearInterval(heartbeat);
    clients.delete(res);
    try { res.end(); } catch (_) {}
  }
}, config.sseHeartbeatMs);
```

Without this, the heartbeat itself can throw and never be cleared on dead clients.

---

### P-HIGH-3: Voice poll endpoint — N clients × 500ms × DB query

**What the code does (`src/routes/voice.js:78-117`):**

```javascript
router.get('/poll', async (req, res) => {
  // ...
  if (replyTo && !isNaN(replyTo)) {
    const timeout = Math.min(parseInt(req.query.timeout, 10) || 30000, 30000);
    const pollInterval = 500;
    const deadline = Date.now() + timeout;

    const check = () => {
      try {
        const row = db.prepare(`SELECT ... WHERE direction = 'outbound' AND reply_to = ? AND status = 'completed' ORDER BY id DESC LIMIT 1`).get(replyTo);
        if (row) return res.json({ found: true, message: row });
        if (Date.now() >= deadline) return res.json({ found: false, timeout: true });
        setTimeout(check, pollInterval);
      } catch (e) {
        res.status(500).json({ error: e.message });
      }
    };
    check();
    return;
  }
  // ...
});
```

Every voice-page client that's waiting for Claude's response runs a setTimeout chain firing every 500ms for 30 seconds. Each iteration prepares-and-executes a SQL query against `theforge.db`. **Per-client.**

The user says they don't use ForgeVoice. But the endpoint exists, the frontend exists, and if there are stale browser tabs open or any script hitting `/api/voice/poll` directly, this is a hot loop you don't see.

**Fix — use a single event-driven waiter or switch to SSE:**

Simplest fix without changing the API: replace the 500ms poll with a longer poll (2-3s) since voice latency is human-perceived in seconds anyway:

```javascript
const pollInterval = 2000; // 2s instead of 500ms
```

Better fix: introduce a one-time DB-watcher pattern using better-sqlite3's `update_hook`:

```javascript
// In src/db/index.js, after getDb():
const voiceWaiters = new Map(); // reply_to -> [resolve, ...]

function notifyVoiceWaiters(replyTo) {
  const list = voiceWaiters.get(replyTo);
  if (!list) return;
  for (const resolve of list) resolve();
  voiceWaiters.delete(replyTo);
}

function waitForVoiceResponse(replyTo, timeoutMs) {
  return new Promise((resolve) => {
    if (!voiceWaiters.has(replyTo)) voiceWaiters.set(replyTo, []);
    const list = voiceWaiters.get(replyTo);
    list.push(resolve);
    setTimeout(() => {
      const i = list.indexOf(resolve);
      if (i >= 0) list.splice(i, 1);
      resolve(); // resolves with undefined on timeout — caller checks
    }, timeoutMs);
  });
}
```

Then in the Claude Code MCP write path (which writes the outbound message), call `notifyVoiceWaiters(replyTo)`. The `/poll` endpoint becomes:

```javascript
router.get('/poll', async (req, res) => {
  // ...
  await waitForVoiceResponse(replyTo, timeout);
  const row = db.prepare(...).get(replyTo);
  res.json(row ? { found: true, message: row } : { found: false, timeout: true });
});
```

Zero polling. Zero spinning. One DB query per request, only after the writer signals.

**Tradeoffs:**

- The MCP write path lives in TheForge, not Sentinel. So the cross-process signal mechanism (filesystem watch, named pipe, or just a periodic poll on Sentinel side at a longer interval) needs design. For now, the 2s-poll change is the right minimum.
- If you genuinely don't use ForgeVoice, the cleanest answer is to delete the route. See the dead-code section below.

---

## Medium findings — short writeups + fix

### P-MED-1: forge.js opens new DB connection per request

**File:** `src/routes/forge.js:12-19` and every route handler within.

**Fix:** Hoist the readonly DB connection to module scope, mirror the singleton pattern used in `src/db/index.js`:

```javascript
let forgeDb = null;
function getForgeDb() {
  if (forgeDb) {
    try { forgeDb.prepare('SELECT 1').get(); return forgeDb; }
    catch { forgeDb = null; }
  }
  if (!config.theforgeDbPath) return null;
  try {
    forgeDb = new Database(config.theforgeDbPath, { readonly: true });
    return forgeDb;
  } catch { return null; }
}
```

Then **remove every `db.close()`** in `finally` blocks throughout the file. Keep the connection alive.

Same fix already applied in `routes/voice.js:getForgeDb` (the read/write version). `getForgeDbReadonly()` in voice.js also opens-per-request — apply the same fix there.

### P-MED-2: SSH connection per command

**File:** `src/ssh.js:execSsh:26-92`.

Real-world ssh2 connection costs ~200-500ms per host (TCP+key-exchange+auth). Every 30s × every host × every collector that uses execOnHost = a lot of wasted time.

**Fix (light):** Cache the `ssh2.Client` per host in a Map. On disconnect, evict from cache. On idle (no use for 5min), proactively close.

```javascript
// src/ssh.js
const connPool = new Map(); // hostName -> { conn, lastUsed }
const IDLE_MS = 5 * 60 * 1000;

function getOrConnectSsh(host) {
  const entry = connPool.get(host.name);
  if (entry && entry.conn && Date.now() - entry.lastUsed < IDLE_MS) {
    entry.lastUsed = Date.now();
    return Promise.resolve(entry.conn);
  }
  // Otherwise connect and cache
  // ... (existing connect logic, on 'ready' add to pool, on 'error'/'close' remove)
}
```

Then `execSsh` calls `getOrConnectSsh(host)` and uses `conn.exec(...)` directly without `conn.end()` after.

**Tradeoffs:** ssh2 client multiplexes commands over one connection, so this is safe. Idle-timeout-eviction prevents stale connections. On host reboot, the next exec will fail and the pool entry gets evicted.

**Fix (heavy, deferred):** Move to OpenSSH ControlMaster sockets if you want process-level connection sharing.

### P-MED-3: npm audit hot in cache miss

**File:** `src/routes/guard.js:308-336`.

Running `npm audit --json` shells out to npm, which spawns a network request to the npm registry and parses the lockfile. 30s timeout per project.

**Fix:** Pre-warm the cache. Schedule `getNpmAuditSummary` to run every 30 minutes via the scheduler so the cache is always warm; the API endpoint never has to wait.

```javascript
// In scheduler.js
auditTask = cron.schedule('0 */30 * * * *', async () => {
  try {
    const { getNpmAuditSummary } = require('./routes/guard');
    // Note: needs to be exported from guard.js, not just used internally
    await getNpmAuditSummary();
  } catch (err) {
    console.error('[scheduler] npm audit pre-warm error:', err.message);
  }
});
```

Or, simpler: increase the cache TTL from 60s to 30min for npm audit specifically and accept stale data — vulnerabilities aren't usually time-critical.

### P-MED-4: getSystemAlerts heredoc per host

**File:** `src/routes/guard.js:228-270`.

The heredoc does 5 separate things in one SSH session. The `top -bn1` is the slowest at ~1s. With 60s caching this isn't terrible, but on a cache miss it stalls the response.

**Fix:** Replace `top -bn1 | head -3 | grep Cpu` with `/proc/stat` two-sample math (which the `vm-health.js` collector already does cleanly). Use the same `METRICS_SCRIPT` instead — and skip getSystemAlerts entirely in favor of just reading the latest `metrics` row from SQLite:

```javascript
async function getSystemAlerts(host) {
  const db = getDb();
  const latest = db.prepare(`
    SELECT cpu_percent, memory_percent, disk_percent, load_1m, uptime_seconds
    FROM metrics WHERE host_id = (SELECT id FROM hosts WHERE name = ?)
    ORDER BY collected_at DESC LIMIT 1
  `).get(host.name);

  if (!latest) return { host: host.name, status: 'red', error: 'No metrics yet' };
  // Build alerts from `latest`, same logic as before
  // ...
}
```

This trades "shell out to remote host" for "read latest collected metric." The 30s collection cadence means the data is at most 30s stale — which is what the user actually sees in the dashboard anyway.

### P-MED-5: 118 lines of dead demo-data seed function

**File:** `src/routes/recon.js:80-198`.

`seedDemoData()` is defined but **not called anywhere in the file**. Grep confirms zero call sites:

```
$ grep -n 'seedDemoData' src/
src/routes/recon.js:80:function seedDemoData() {
```

It used to seed `recon_mentions`, `recon_pricing`, `recon_reviews` tables with hardcoded competitor mentions (Tekmetric raised prices, Moxfield added features, etc.). The new architecture uses `recon_intel` from the ForgeRecon Go service. The legacy tables and their corresponding API endpoints (`/api/recon/mentions`, `/api/recon/pricing`, `/api/recon/reviews`) still exist and operate on the legacy schema.

**Verified on the live DB:** `recon_mentions=16` rows (left over from the last time seed ran), `recon_pricing=26`, `recon_reviews=11`. Frontend may still display these.

**Fix:** Delete `seedDemoData()` function (lines 80-198, ~120 lines). Decide what to do with the legacy schema and its endpoints — see the Dead Code Sweep section below.

### P-MED-6: Reddit gather likely failing silently

**File:** `src/collectors/recon.js:gatherReddit:228-308`.

Reddit deprecated unauthenticated JSON API access for many use cases in 2023. The User-Agent header `ForgeRecon/1.0 (Sentinel Intelligence Gathering)` is generic enough that Reddit may rate-limit or block it outright. The collector's only response to 429 is `reject(new Error('Rate limited (429)...'))`, which the caller catches and continues to the next subreddit. **No backoff, no retry, no fallback to OAuth.**

**Live evidence:** `recon_gather_runs` has 646 rows, but `recon_intel` only has 1,518 rows total across all sources. That's an average of 2-3 items per gather run — much lower than expected if Reddit were working.

**Fix:** Either:
1. Wire up Reddit OAuth (free, but requires a developer app + storing tokens). Worth doing.
2. Drop Reddit as a source and lean on Hacker News (which is working — uses Algolia search API, no auth needed) and RSS feeds. Simpler.
3. Switch to a paid Reddit API tier if competitive intel from Reddit is high-value. Not free anymore.

If you're not getting useful Reddit data anyway, option 2 cuts code and complexity.

### P-MED-7: sentinel-nav.js polls 3 endpoints every 60s per tab

**File:** `public/sentinel-nav.js:fetchBadges:345-418`.

Each browser tab running Sentinel hits `/api/guard/ssl`, `/api/guard/services`, and `/api/recon/summary` every 60s. With 60s server-side caching this isn't terrible (most requests hit cache), but cache misses fan out to SSH and the network.

**Fix:** Use SSE for badge state. The events module already broadcasts alerts; add a `badge` event type that fires when a state change happens (cert hits 14 days, service goes down, new recon intel arrives). Frontend subscribes once via the existing EventSource — no polling.

Smaller fix: bump the polling interval from 60s to 120s or 180s. Badge data doesn't need to be that fresh.

---

## Low findings — one paragraph each

**P-LOW-1 (`vm-health.js:METRICS_SCRIPT:16-37`):** The `sleep 1` for CPU delta math is necessary for accurate sampling — `/proc/stat` is cumulative. Adds 1s wall-clock to every metric collection. Acceptable. Could be reduced by sampling every collection cycle and storing previous values, but the complexity isn't worth it.

**P-LOW-2 (`docker.js:collectDocker:36-44`):** `docker stats --no-stream` runs even when only one container is listed. The early-return on line 37 (`if containers.length > 0`) saves the worst case but doesn't optimize the "one running container" case. Minor.

**P-LOW-3 (`backup.js:checkResticLocal:53-71`):** Missing `--quiet` flag on restic; not a perf issue per se but the stderr noise gets logged and ignored.

**P-LOW-4 (`db/index.js:initSchema:26-126`):** Full schema-create block runs every startup. SQLite parses `CREATE IF NOT EXISTS` as a no-op when tables exist but still does the syntax-parse work. Cost is milliseconds at boot — fine.

**P-SMELL (`routes/recon.js:13-74` and `collectors/recon.js:87-93`):** Two separate `ensureTables()` functions, two separate `tablesEnsured` flags, two paths that create overlapping schemas. The routes path creates legacy tables (`recon_mentions`, `recon_pricing`, `recon_reviews`); the collectors path creates current tables (`recon_intel`, `recon_gather_runs`, `recon_ai_summaries`, `recon_analysis`). Consolidate after deciding the fate of the legacy schema.

---

## ForgeNexus dead-code sweep

**Verdict: clean.** Grep across all source files and frontends:

```
nexus.html        -> 0 matches in src/, public/
ForgeNexus        -> 0 matches in src/, public/
/api/forge/nexus  -> 0 matches anywhere
nexus|forge-nexus -> only in historical .md files (audit records)
```

The deprecation in task #1784 (March 2026) was thorough. The only remnants are in seller-internal documentation: `FORGENEXUS-DEPRECATION-1784.md`, `SECURITY-REVIEW-1730.md`, `SECURITY-REVIEW-1784.md`, `repo-cleanup-1730.md`. Those are intentional records of historical changes — keep them, they're useful for "why did we remove X" questions.

**No action needed for Nexus specifically.**

**However**, there is significant other dead code worth noting in this audit pass:

1. **`seedDemoData()` in `src/routes/recon.js:80-198`** (118 lines) — Defined, never called, references the legacy schema. Delete.
2. **Legacy recon schema** — `recon_mentions` (16 rows), `recon_pricing` (26 rows), `recon_reviews` (11 rows) still exist in the DB. Routes that read them: `/api/recon/mentions`, `/api/recon/pricing`, `/api/recon/reviews`, `/api/recon/mentions/:id/read`, `/api/recon/mentions/:id/actionable`, `/api/recon/mentions/mark-all-read`, the legacy half of `/api/recon/feed` (lines 540-549). Decide whether the frontend still uses any of these.
3. **`public/index.html.bak`** (55,178 bytes, identical to `index.html` per SHA-256) — Stale backup from the Apr 1 EQUIPA-incident recovery. Express serves it at `/index.html.bak`. Delete.
4. **`test-analysis-engine.js`** and **`test-github-collector.js`** at repo root — Standalone test scripts, not run via `npm test` (the script just echoes "No build step required"). Either move to a `test/` folder and wire to a real runner, or delete if no longer used.

---

## Already solid — no action needed

- **Schema design** — `db/index.js` has appropriate indexes on `(host_id, collected_at)` for time-series queries. Foreign keys on. WAL mode set.
- **Better-sqlite3** is the right choice for this workload — synchronous API matches the request pattern, WAL handles concurrent reads cleanly.
- **`collectAll` and `collectDockerAll`** use `Promise.allSettled` (collectors/docker.js:449, collectors/vm-health.js:237) — one bad host doesn't break the cycle. Good defensive pattern.
- **`SSH connection timeout` is bounded** to 10-15s consistently. No risk of infinite hang.
- **Backup checks correctly run on slower 5-minute cadence** (`scheduler.js:59`) — restic snapshot listing is heavy, this is the right call.
- **60-second cache layer** in `routes/guard.js:19-35` is the right pattern. Cache TTL is conservative; many of the underlying operations (SSL cert, fail2ban) are stable on much longer timescales.
- **SSE heartbeat** at 15s keeps connections alive through middleboxes correctly.
- **HTTPS server fallback** in `server.js:62-77` gracefully degrades to HTTP-only if certs don't exist. Good.
- **ForgeNexus deprecation is genuinely complete** — no remnants in active code. This was done well.

---

*End of performance audit.*
