# Sentinel — Debugging / Robustness Audit Pass Results

**Audit target:** `/srv/forge-share/AI_Stuff/Sentinel/` (project_id 26)
**Audit date:** 2026-05-13
**Auditor:** Claude (Opus 4.7)
**Scope confirmed:** Same scope as the Performance audit. Findings focus on failure modes, silent crashes, fail-open vs fail-closed alert paths, and the unique "this is the system that watches everything else" failure-disproportion concern.

---

## Executive Summary

Sentinel has the standard problem of a watcher: when *it* fails, nothing else notices, because nothing else is watching the watcher. Five real issues with that pattern:

1. **Command injection in `POST /api/containers/:hostId/:name/restart`** — `docker restart ${name}` is shell-interpolated with the URL-decoded container name. Anyone who can hit `:3002` (LAN + Tailscale per your scope) can execute arbitrary shell as the user running Sentinel. Critical. You said LAN-only is acceptable threat model, but this is one command injection, not a config concern — different category.

2. **Alert paths fail open more than they fail closed.** When metrics collection returns `null` (host unreachable), `service_down` alerts fire correctly. But when **the alert engine itself errors mid-evaluation**, the catch is silent (`try { … } catch (err) { console.error(err.message) }`) — the broken alert eats the error and the next collection cycle continues without alerting. The user sees green when reality is red.

3. **Self-healing has no rate limit.** A container that fails to start (image gone, port collision, broken config) will be restart-attempted on every Docker collection cycle (every 30s). The healing_log just keeps growing. There's no exponential backoff, no max-retry, no "stop trying after N consecutive failures." This is partly responsible for the 65M-row healing_log table flagged in the perf audit.

4. **ForgeRecon Reddit collector is silently broken.** Reddit JSON API now rate-limits/blocks generic User-Agents. The collector's 429 handling logs and continues — there's no visible signal that the source is broken. `recon_gather_runs` has 646 rows, `recon_intel` only 1,518 — suggests a low hit rate. You said you find ForgeRecon "very interesting"; this is the reason it's not delivering.

5. **The April 1 `index.html` regression pattern is not defended against.** An EQUIPA agent overwrote `index.html` with a redirect to `guard.html` because it conflated "ForgeNexus deprecation" (nexus.html) with "the main infrastructure dashboard" (index.html). The fix was a git restore + a session note. There's no in-code defense — the next agent could do the same thing tomorrow. Three specific defenses below.

**Already solid:** ssh2 timeout discipline, alert cooldown logic, `Promise.allSettled` use in collection paths, the destroyed-container auto-removal logic (task 1624 was a real improvement), the backup status state machine, the systemd `Restart=always`.

---

## Findings — ranked

| ID | Sev | File:func:line | One-liner |
|---|---|---|---|
| **D-CRIT-1** | **Critical** | `routes/containers.js:97-130` | `docker restart ${name}` is shell-interpolated with URL-decoded user input — command injection |
| **D-CRIT-2** | **Critical** | `alerts/engine.js:evaluateMetricAlerts:95-123` | Wrapped in try/catch by the caller (`collectors/vm-health.js`), errors are silently swallowed. Broken alert → no alert |
| **D-CRIT-3** | **Critical** | `alerts/healing.js:healCrashedContainers:17-85` | No rate limit / max-retry / backoff on failed restart attempts. Every 30s forever |
| **D-HIGH-1** | **High** | `collectors/recon.js:fetchRedditPosts:203-226` | Reddit unauthenticated JSON API is unreliable; collector fails closed on 429 with no signal to operator |
| **D-HIGH-2** | **High** | `collectors/docker.js:handleDestroyedContainers:129-153` | "Previous snapshot" computed from `MAX(collected_at) WHERE host_id` — if there are two collection cycles within the same second (datetime resolution), one snapshot can be misidentified as "previous" |
| **D-HIGH-3** | **High** | `sse.js:broadcast:26-31` + `addClient:6-24` | (Cross-listed from perf P-HIGH-2) SSE write errors aren't caught; broadcasts can crash mid-loop. *Debugging implication:* alerts fail to reach connected clients silently. Dashboard says nothing when an alert was just supposed to fire. |
| **D-HIGH-4** | **High** | `routes/forge.js:1` | Copyright header says `Copyright 2026, TheForge, LLC` — every other file is Forgeborn. Branding drift; trivial but symptomatic of unintentional file modifications going unnoticed |
| **D-HIGH-5** | **High** | `routes/voice.js:200-377` | `/api/voice/briefing` opens a NEW Database connection, runs 7 queries, closes. If ANY query throws, the close happens twice (line 374 in the catch, plus there's no guard against db being undefined) |
| **D-HIGH-6** | **High** | `collectors/docker.js:firePersistentDestroyedAlert:201-249` | Persistent-container-destroyed alert depends on the `persistent` flag being set on the LAST snapshot before destruction. If the user just toggled `persistent=1` mid-cycle, may not be reflected before destruction |
| **D-HIGH-7** | **High** | (architectural, see writeup) | The April 1 `index.html` regression has no in-code defense; agent could repeat the mistake |
| **D-MED-1** | **Medium** | `collectors/backup.js:fireBackupAlert:228-238` | Falls back to `hostId=1` if 'claudinator' host doesn't exist in DB. If hosts table was wiped (or someone deleted row 1), backup alerts insert with a stale/wrong host_id; foreign-key constraint may fail silently |
| **D-MED-2** | **Medium** | `routes/guard.js:checkSSLCert:60-107` | `rejectUnauthorized: false` — Sentinel will happily connect to a cert chain that doesn't validate, then report "green" if dates are OK. A MITM with a self-signed cert against your domain would show as green |
| **D-MED-3** | **Medium** | `routes/guard.js:checkSSLCert:72-78` | `daysLeft = Math.floor((expiresDate - now) / (1000 * 60 * 60 * 24))` — Math.floor on the millisecond delta. Cert expiring "in 7 days 23 hours" reports `daysLeft = 7`, status=`red`. Cert expiring in 7 days 1 hour reports `daysLeft = 7`, status=`red`. Boundary handling correct, but the threshold of `<= 7` is reached one full day early in practice |
| **D-MED-4** | **Medium** | `collectors/vm-health.js:collectSSH:144-148` | `conn.on('error')` after `cleanup()` — if connection errors AFTER the close timer's cleanup ran, you call `clearTimeout` on an already-cleared timer (harmless) but you also call `resolve(null)` on an already-resolved promise. Idempotent for Node but bad pattern |
| **D-MED-5** | **Medium** | `collectors/recon.js:parseRssItems:314-353` | Regex-based RSS/Atom parsing. CDATA handling is naive — `<\\!\\[CDATA\\[ ... \\]\\]>` regex doesn't handle nested CDATA, doesn't decode HTML entities, doesn't handle `<content:encoded>` or other namespaced tags |
| **D-MED-6** | **Medium** | `collectors/recon.js:extractSection:658-662` | Section extraction for Claude's analysis response is regex-based on exact heading format `\\*\\*Key Findings\\*\\*`. If Claude responds with `# Key Findings` or `Key Findings:` instead of bold, returns empty. Brittle prompt-coupling |
| **D-MED-7** | **Medium** | `alerts/engine.js:evaluate:20-27` | Doesn't handle `NaN`. `NaN > 90 === false` so an alert never fires when the metric is `NaN`. May be desired (don't alert on missing data), but is unspecified. The `value == null` check on line 110 guards against null but not NaN |
| **D-MED-8** | **Medium** | `routes/recon.js:391-438` | `POST /api/recon/mentions/:id/read` and friends update the LEGACY `recon_mentions` table (now mostly empty), while the frontend likely needs to mark `recon_intel` items as read. Mark-as-read may be silently broken |
| **D-LOW-1** | **Low** | `ssh.js:execSsh:48-52` | stderr is collected but never inspected. Remote commands that exit 0 but print errors silently succeed |
| **D-LOW-2** | **Low** | `ssh.js:execSsh:54-62` | Exit code of the remote command is discarded. Command failures that produced stdout (e.g., `docker ps` against a stopped daemon) succeed |
| **D-LOW-3** | **Low** | `routes/status.js:GET /hosts/:id/metrics:57-64` | `Math.min(parseInt(req.query.limit, 10) || 60, 1440)` — no lower bound. Negative limit returns 0 rows silently. (parseInt of negative string IS negative.) |
| **D-LOW-4** | **Low** | `collectors/github.js:extractFeatureKeywords:200-242` | Hard limit of 10 keywords per release; longer release notes with more meaningful keywords get truncated |
| **D-LOW-5** | **Low** | `routes/voice.js:elevenLabsTTS:426-462` | On 5xx from ElevenLabs, the error message includes the raw response body (could be JSON with internal IDs, but not creds). Logged via `console.error` — ends up in journalctl |
| **D-LOW-6** | **Low** | `db/index.js:initSchema:130-132` | The `ALTER TABLE containers ADD COLUMN persistent` migration is unconditional check-then-add. If two Sentinel instances start simultaneously (unlikely with systemd), they race on this. Use `try/catch` around the ALTER |
| **D-SMELL-1** | Smell | `routes/recon.js:13` and `collectors/recon.js:87` | Two `tablesEnsured` flags, two `ensureTables` functions in the same project. Refactor to one |
| **D-SMELL-2** | Smell | `routes/voice.js:13-27,29-37` | Two getForgeDb variants (read/write and readonly) with different cache semantics in the same module |
| **D-SMELL-3** | Smell | `public/index.html.bak` | Stale identical-content backup served by express.static at `/index.html.bak`. Delete it |

---

## Critical findings — full writeups

### D-CRIT-1: Command injection in container restart

**What the code does (`src/routes/containers.js:97-130`):**

```javascript
router.post('/:hostId/:name/restart', async (req, res) => {
  const db = getDb();
  const { hostId, name } = req.params;

  const host = db.prepare('SELECT * FROM hosts WHERE id = ? AND enabled = 1').get(hostId);
  if (!host) {
    return res.status(404).json({ error: 'Host not found or disabled' });
  }

  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

  try {
    await execOnHost(host, `docker restart ${name}`, 30000);
    // ...
```

`name` comes from `req.params` after Express's URL decoding. `execOnHost(host, command, ...)` for an SSH host runs `command` through the remote shell. So:

```
POST /api/containers/2/foo%3Brm%20-rf%20%2Ftmp%2Fbar/restart
```

decodes to `name = "foo;rm -rf /tmp/bar"` and the SSH exec becomes:

```bash
docker restart foo;rm -rf /tmp/bar
```

The `docker restart` fails (no container "foo") but the `rm -rf` runs successfully as the SSH user on the remote host. Trivial command injection. There's no authentication on the route, and there's no sanitization on `name`.

Same shape on the local host (`type=local`), where `execLocal` shells through `/bin/bash -c "${command}"` — `src/ssh.js:17-24`.

**Scenarios:**

- Attacker on LAN/Tailscale (you've accepted this) hits the URL and exec's arbitrary commands as `user` on Claudinator + on every monitored VM.
- Future you embeds a container name from external input somewhere (a webhook, a CSV import) that ends up POSTing to this endpoint — same path, no protection.
- Someone accidentally fat-fingers a container name with a semicolon while testing — destructive command runs.

This is the kind of finding where the question isn't "is it exploitable" (yes) but "do we want to make it impossible." Yes.

**Fix:**

Validate the container name against Docker's allowed character set before passing it to the shell:

```javascript
const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

router.post('/:hostId/:name/restart', async (req, res) => {
  const { hostId, name } = req.params;

  if (!CONTAINER_NAME_RE.test(name)) {
    return res.status(400).json({ error: 'Invalid container name' });
  }

  // ... rest unchanged
});
```

Docker container names must match `[a-zA-Z0-9][a-zA-Z0-9_.-]*` per Docker's own validation. The regex is exactly that.

Apply the same fix to:
- `routes/containers.js:41-66` — `PUT /:hostId/:name/auto-restart` (less risky because it's a DB UPDATE, but still)
- `routes/containers.js:68-95` — `PUT /:hostId/:name/persistent` (same)
- `alerts/healing.js:51` — `execOnHost(host, \`docker start ${container.name}\`, …)` — `container.name` comes from the docker ps output, which Docker itself validated. Lower risk but inconsistent if the regex isn't applied here too.

**Deeper fix:** Use `execFile`-style invocation that doesn't go through a shell. ssh2's `conn.exec()` always runs through the remote user's shell. The OpenSSH alternative is to use `execve`-style argv passing, but ssh2 doesn't support it cleanly. So validation at the input layer is the right move.

---

### D-CRIT-2: Alert engine errors are silently swallowed

**What happens:**

`evaluateMetricAlerts` in `src/alerts/engine.js:95-123` runs after every metrics collection. Its caller in `src/collectors/vm-health.js:225-227`:

```javascript
if (metrics) {
  storeMetrics(host.id, host.name, metrics);
  console.log(`[collector] ${host.name}: CPU=${metrics.cpu_percent}% ...`);
  evaluateMetricAlerts(host.id, host.name, metrics);
  resolveHostDownAlert(host.id);
}
```

`evaluateMetricAlerts` itself doesn't have a top-level try/catch — relies on the scheduler's catch (`src/scheduler.js:37`). But the scheduler's catch:

```javascript
metricsTask = cron.schedule(cronExpr, async () => {
  try { await collectAll(); }
  catch (err) { console.error('[scheduler] Metrics collection error:', err.message); }
});
```

logs and moves on. Net effect: if `evaluateMetricAlerts` throws — due to a malformed alert rule, a DB write contention, a JSON parse error from `broadcast`, anything — the error gets logged to journalctl and the next metrics tick fires anyway. The user never sees that alerts stopped firing.

**Worse case:** If the throw happens mid-loop in `evaluateMetricAlerts`'s `for (const rule of rules)` (lines 108-122), some rules get evaluated, some don't, depending on which rule's evaluation hit the error. The system is now in a partial-evaluation state with no way to know which rules ran.

**Fix — per-rule try/catch + an internal "alert engine healthy" heartbeat:**

```javascript
function evaluateMetricAlerts(hostId, hostName, metrics) {
  if (!metrics) return;
  const db = getDb();

  let rules;
  try {
    rules = db.prepare(`
      SELECT * FROM alerts WHERE enabled = 1
        AND (host_id IS NULL OR host_id = ?)
        AND metric IN (${[...METRIC_ALERT_TYPES].map(() => '?').join(', ')})
    `).all(hostId, ...METRIC_ALERT_TYPES);
  } catch (err) {
    console.error('[alert] CRITICAL: Failed to load alert rules:', err.message);
    recordEngineHealth('error', `Rule load failed: ${err.message}`);
    return;
  }

  let evaluated = 0, errored = 0;
  for (const rule of rules) {
    try {
      const value = metrics[rule.metric];
      if (value == null || Number.isNaN(value)) continue; // D-MED-7 fix included
      const triggered = evaluate(value, rule.operator, rule.threshold);
      if (triggered) {
        if (!isInCooldown(db, rule.id, hostId, rule.cooldown_minutes)) {
          fireAlert(db, rule, hostId, hostName, value);
        }
      } else {
        autoResolve(db, rule.id, hostId);
      }
      evaluated++;
    } catch (err) {
      errored++;
      console.error(`[alert] Rule ${rule.id} (${rule.metric}) failed:`, err.message);
    }
  }
  recordEngineHealth(errored === 0 ? 'ok' : 'partial',
                     `${evaluated} evaluated, ${errored} errored`);
}

// Add a new table 'engine_health' that records each cycle's outcome.
// The dashboard surfaces "alerts not evaluating" as a meta-alert.
function recordEngineHealth(status, details) {
  try {
    const db = getDb();
    db.prepare(`
      INSERT INTO engine_health (status, details, recorded_at)
      VALUES (?, ?, datetime('now'))
    `).run(status, details);
  } catch (_) { /* swallow — if this also fails, journalctl is our last resort */ }
}
```

And add to `db/index.js:initSchema`:

```sql
CREATE TABLE IF NOT EXISTS engine_health (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT NOT NULL,           -- 'ok', 'partial', 'error'
  details TEXT,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_engine_health_time ON engine_health(recorded_at);
```

Expose `/api/health/engine` that returns the latest 100 records — frontend can show "alerts engine: healthy" / "alerts engine: errored 3 cycles ago" badge.

This is the watcher-of-the-watcher pattern. Without it, the alert engine can degrade for hours before anyone notices.

---

### D-CRIT-3: Self-healing has no rate limit / max-retry / backoff

**What the code does (`src/alerts/healing.js:17-85`):**

`healCrashedContainers` runs after every Docker collection cycle (every 30s). For every non-running container with `auto_restart=1`, it issues `docker start <name>` and logs the outcome.

There is no:
- Maximum retry count
- Exponential backoff
- Cooldown between attempts
- "Stop after N consecutive failures" gate

**Scenarios where this hurts:**

- Container's image was deleted from the daemon's image cache → `docker start` fails immediately → Sentinel retries every 30s, forever. 2,880 attempts per day per container. 65M `healing_log` rows partly result from this.
- Container starts but immediately exits (broken entrypoint) → Docker sees status=`exited` next cycle → Sentinel attempts `docker start` again → loops forever.
- Container's port is already bound by another process → fails forever.
- Container has dependencies (database not ready) → fails until the dependency comes up, but during that window we waste cycles.

The DB cost compounds: every failed restart writes a `healing_log` row. 65M rows × 250 bytes ≈ 16 GB.

**Fix — exponential backoff with max-retry + circuit breaker:**

Add columns to the `containers` table tracking restart attempt state, or (simpler) add a new tracking table:

```sql
CREATE TABLE IF NOT EXISTS healing_state (
  host_id INTEGER NOT NULL,
  container_name TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TEXT,
  next_attempt_at TEXT,
  circuit_open INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (host_id, container_name)
);
```

Then in `healCrashedContainers`:

```javascript
async function healCrashedContainers(host, containers) {
  const db = getDb();
  const needsHealing = containers.filter((c) => {
    if (c.status !== 'exited' && c.status !== 'dead') return false;
    const latest = db.prepare(`SELECT auto_restart FROM containers WHERE host_id = ? AND name = ? ORDER BY collected_at DESC LIMIT 1`).get(host.id, c.name);
    return latest && latest.auto_restart === 1;
  });

  if (needsHealing.length === 0) return;

  const now = Date.now();
  const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19);

  for (const container of needsHealing) {
    // Check circuit breaker
    const state = db.prepare(`
      SELECT * FROM healing_state WHERE host_id = ? AND container_name = ?
    `).get(host.id, container.name);

    if (state && state.circuit_open) {
      // Circuit breaker is open — log once per hour, no retry
      if (!state.last_attempt_at || (now - new Date(state.last_attempt_at).getTime()) > 3600_000) {
        console.warn(`[healing] Circuit breaker OPEN for ${container.name} on ${host.name} after ${state.attempt_count} failures`);
        db.prepare(`UPDATE healing_state SET last_attempt_at = ? WHERE host_id = ? AND container_name = ?`)
          .run(nowIso, host.id, container.name);
      }
      continue;
    }

    // Check exponential backoff
    if (state && state.next_attempt_at) {
      const nextAt = new Date(state.next_attempt_at).getTime();
      if (now < nextAt) continue; // not yet
    }

    // Attempt restart
    let result = 'success', errorMessage = null;
    try {
      await execOnHost(host, `docker start ${container.name}`, 15000);
    } catch (err) {
      result = 'failed';
      errorMessage = err.message;
    }

    // Update state
    const newAttemptCount = (state?.attempt_count || 0) + 1;
    const newCircuitOpen = result === 'failed' && newAttemptCount >= 5 ? 1 : 0;
    // Backoff: 30s, 60s, 120s, 240s, 480s, then circuit opens
    const backoffSec = Math.min(30 * Math.pow(2, newAttemptCount - 1), 480);
    const nextAttemptAt = result === 'success'
      ? null
      : new Date(now + backoffSec * 1000).toISOString().replace('T', ' ').slice(0, 19);

    db.prepare(`
      INSERT OR REPLACE INTO healing_state
      (host_id, container_name, attempt_count, last_attempt_at, next_attempt_at, circuit_open)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      host.id, container.name,
      result === 'success' ? 0 : newAttemptCount,
      nowIso, nextAttemptAt, newCircuitOpen
    );

    // Log to healing_log (existing behavior — keep it)
    db.prepare(`
      INSERT INTO healing_log (host_id, container_name, container_id, action, reason, result, error_message, executed_at)
      VALUES (?, ?, ?, 'restart', ?, ?, ?, ?)
    `).run(host.id, container.name, container.container_id || null,
           `Container status was "${container.status}"`, result, errorMessage, nowIso);

    broadcast('healing', { /* ... existing */ });
  }
}
```

Plus a one-time `healing_state` reset endpoint so operators can re-arm after fixing the underlying issue:

```javascript
// POST /api/healing/reset/:hostId/:containerName
router.post('/reset/:hostId/:containerName', (req, res) => {
  // Reset attempt_count and circuit_open
});
```

**Expected impact:** healing_log writes drop by 99%+ in the steady state. A flapping container generates ~5 entries per hour instead of 120 per hour.

---

## High findings — full writeups

### D-HIGH-1: Reddit collector is silently broken

**Background:** Reddit deprecated free unauthenticated access to many JSON API endpoints in mid-2023. The `https://www.reddit.com/r/{sub}/new.json` endpoint may still work intermittently for some IPs, but with a generic User-Agent like `ForgeRecon/1.0 (Sentinel Intelligence Gathering)`, it's likely to be rate-limited or blocked.

**Evidence on the live system:**

- `recon_gather_runs` = 646 rows over time
- `recon_intel` (all sources combined) = 1,518 rows total
- That's 2-3 items per gather run average. With 10 subreddits × 25 posts × 17 keywords, even a 1% match rate should produce 25+ items per run. The actual rate suggests Reddit is returning 0 items most of the time (or returning 429 → caught silently).

**What the code does (`src/collectors/recon.js:228-308`):**

For each subreddit, fetches `new.json`, filters by keywords. On HTTP errors, the catch block:

```javascript
} catch (err) {
  errors.push(`r/${sub}: ${err.message}`);
  console.error(`[recon] Reddit fetch error for r/${sub}:`, err.message);
}
```

Logs to console, continues to next subreddit. The error makes it to `recon_gather_runs.error` (line 304) but nobody looks at that. The Recon dashboard doesn't surface the "all Reddit fetches failed" state.

**Fix — make ForgeRecon's source health visible:**

Three things to do, in order:

1. **Add a health badge per source on the recon dashboard.** Read from `recon_gather_runs` grouped by source — last successful run, error rate over the last 24h. If Reddit hasn't had a successful run in 24h, show "Reddit source: failing" red badge.

2. **Use Reddit OAuth, or drop Reddit.** The cheapest fix: register a personal-use Reddit app, get the client_id + client_secret + username + password, and use Reddit's OAuth flow:

```javascript
async function getRedditToken() {
  // Cache the token; refresh on 401
  const auth = Buffer.from(`${REDDIT_CLIENT_ID}:${REDDIT_CLIENT_SECRET}`).toString('base64');
  const body = `grant_type=password&username=${REDDIT_USER}&password=${REDDIT_PASS}`;
  const resp = await httpPost('https://www.reddit.com/api/v1/access_token', body, {
    'Authorization': `Basic ${auth}`,
    'Content-Type': 'application/x-www-form-urlencoded',
    'User-Agent': 'ForgeRecon by /u/your-username',
  });
  return JSON.parse(resp.body).access_token;
}

// Then fetch with:
async function fetchRedditPosts(subreddit, token, limit = 25) {
  const url = `https://oauth.reddit.com/r/${encodeURIComponent(subreddit)}/new?limit=${limit}&raw_json=1`;
  return httpGet(url, {
    'Authorization': `bearer ${token}`,
    'User-Agent': 'ForgeRecon by /u/your-username',
  });
}
```

Reddit's OAuth tier allows 100 req/min for `password` flow, more than enough for 10 subreddits every 6 hours.

3. **If you decide Reddit isn't worth the OAuth integration, delete the collector.** The recon collector still has HN search (Algolia) and RSS feeds, both of which work. Code is simpler when broken paths are removed.

The user said working ForgeRecon "is very interesting to me." Option 2 (Reddit OAuth) is the way.

---

### D-HIGH-2: handleDestroyedContainers depends on `datetime('now')` having sub-second resolution

**What the code does (`src/collectors/docker.js:129-153`):**

```javascript
function handleDestroyedContainers(db, host, liveNames, now) {
  const previousContainers = db.prepare(`
    SELECT DISTINCT c.name, c.persistent, c.container_id
    FROM containers c
    WHERE c.host_id = ?
      AND c.collected_at = (
        SELECT MAX(c2.collected_at) FROM containers c2
        WHERE c2.host_id = c.host_id
      )
  `).all(host.id);

  for (const prev of previousContainers) {
    if (liveNames.has(prev.name)) continue;
    // ... fire alerts / auto-remove
  }
}
```

`collected_at` in the `containers` table uses `now` from `collectDocker:22` (line 22):

```javascript
const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
```

That's a 1-second-resolution timestamp. **If two Docker collection cycles run within the same second** (during the overlap scenario from P-HIGH-1), the "previous" snapshot from MAX(collected_at) returns rows from the SAME cycle that just inserted — not the actual previous cycle.

Result: when comparing `liveNames` against "previous" names, you're comparing live names to *current* names, and `liveNames.has(prev.name)` is always true, and **no destroyed containers are detected.**

This is fine in normal operation (30-second cadence, no overlap) but is a real bug if the overlap from P-HIGH-1 happens.

**Fix — store collected_at with millisecond precision OR explicitly find the previous distinct collected_at:**

The cleanest fix is to explicitly exclude the current cycle's timestamp:

```javascript
function handleDestroyedContainers(db, host, liveNames, now) {
  // Find the largest collected_at that is STRICTLY LESS than the current cycle's `now`.
  const prevTime = db.prepare(`
    SELECT MAX(collected_at) AS t FROM containers WHERE host_id = ? AND collected_at < ?
  `).get(host.id, now);
  if (!prevTime || !prevTime.t) return; // first poll ever — nothing to compare

  const previousContainers = db.prepare(`
    SELECT DISTINCT name, persistent, container_id
    FROM containers
    WHERE host_id = ? AND collected_at = ?
  `).all(host.id, prevTime.t);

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

**Note:** This rewrite ALSO addresses P-CRIT-3 (the correlated subquery) — two queries, both indexed, no full scan.

---

### D-HIGH-3: SSE write errors swallow alerts

(Cross-listed from perf P-HIGH-2 — same root cause, different lens.) In a monitoring system, this is more than a perf issue: when `broadcast()` crashes mid-iteration, the broadcast intended to inform connected dashboards about an alert silently fails. Operator sees green on screen, system is actually red.

Fix is in P-HIGH-2 — wrap writes in try/catch, collect dead clients, remove after the loop.

---

### D-HIGH-4: Stale `TheForge, LLC` copyright header in forge.js

**File:** `src/routes/forge.js:1`

```javascript
// Copyright 2026, TheForge, LLC
```

Every other source file in Sentinel uses `Copyright 2026, Forgeborn`. This file alone uses the old branding. Trivial to fix — update the comment.

**Why it's a "robustness" finding:** It's evidence of file-by-file inconsistency that nobody noticed during the brand rename. The same pattern would let an EQUIPA agent slip stale references back in. Use this as a tripwire: a CI lint that fails on any source file with `TheForge, LLC` in the copyright header.

Same pattern was found and fixed in the ClaudeStick audit (NV-NVMe). Worth lifting that lint into a shared Forgeborn standard.

---

### D-HIGH-5: voice.js briefing endpoint has double-close edge case

**What the code does (`src/routes/voice.js:200-377`):**

```javascript
router.get('/briefing', (req, res) => {
  const db = getForgeDbReadonly();
  if (!db) return res.status(503).json({ error: 'TheForge DB not available' });

  try {
    // ... 7 queries ...
    db.close();
    // ... build response ...
    res.json({ /* ... */ });
  } catch (e) {
    try { db.close(); } catch { /* ignore */ }
    res.status(500).json({ error: e.message });
  }
});
```

`db.close()` is called inside the try block at line 281, BEFORE the response is sent. If `res.json(...)` later throws (e.g., the briefing text is too large, the connection died), control reaches the catch — which tries to close an ALREADY-CLOSED database. The inner try/catch swallows this, but better-sqlite3 should not be asked to close twice.

More subtly: if any of the 7 queries throws, control goes to the catch, which tries to close the db. Fine. But if the FIRST query throws before `db.close()` at line 281, the catch closes the db. If a SECOND query in the try block had partially executed (it didn't — synchronous queries either throw or complete), this would be a real ordering bug. In synchronous code it's not, but it's brittle.

**Fix — use a single `finally`:**

```javascript
router.get('/briefing', (req, res) => {
  const db = getForgeDbReadonly();
  if (!db) return res.status(503).json({ error: 'TheForge DB not available' });

  try {
    const projects = db.prepare(...).all();
    const recentCompletions = db.prepare(...).all();
    // ... all queries ...

    const briefingText = lines.join('\n');
    res.json({ briefing_text: briefingText, /* ... */ });
  } catch (e) {
    res.status(500).json({ error: e.message });
  } finally {
    try { db.close(); } catch (_) {}
  }
});
```

Better: take P-MED-1's fix (cache the connection at module scope), and remove the close entirely.

---

### D-HIGH-6: persistent-flag race window

**What the code does:** `routes/containers.js:68-95` lets the user toggle `persistent=1` via API. The flag is stored on the LATEST snapshot row for that container (line 82-87).

`collectors/docker.js:handleDestroyedContainers` reads the `persistent` flag from `previousContainers` (the previous-poll snapshot). So the flag a user just toggled is reflected on **the next collection cycle**, not the current.

**Scenario:** Container `foo` is set `persistent=1` at T=00:05. Container `foo` is destroyed at T=00:06 (e.g., user did `docker rm foo` manually). Sentinel polls at T=00:30, sees foo missing from docker ps. Reads previousContainers — the snapshot from T=00:00 — which still has `persistent=0` (the flag was changed AFTER that snapshot was stored). Auto-removes silently instead of firing the alert.

**Fix — read the freshest `persistent` flag for each name, not from the previous snapshot:**

```javascript
function handleDestroyedContainers(db, host, liveNames, now) {
  // Get the latest persistent flag per container name regardless of when it was last seen
  const previousContainers = db.prepare(`
    SELECT name, container_id, persistent
    FROM containers c1
    WHERE host_id = ?
      AND collected_at = (
        SELECT MAX(c2.collected_at) FROM containers c2
        WHERE c2.host_id = ? AND c2.name = c1.name
      )
  `).all(host.id, host.id);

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

This is slower for big tables — but combined with the P-CRIT-1 prune, it's fine.

Better fix: store `persistent` and `auto_restart` flags in a separate `container_settings` table keyed by (host_id, name), independent of the snapshot rows. Then the snapshot table only records observations; settings are looked up at read time. Cleaner separation.

---

### D-HIGH-7: The `index.html` regression has no in-code defense

**Background:** April 1, 2026 session note (session_id 593):

> Fixed Nexus deprecation damage — EQUIPA agent incorrectly replaced the core Sentinel infrastructure dashboard (index.html) with a redirect to guard.html, and removed forge.js API routes needed by the ForgeTeam Activity panel. Restored both from git history.

The session note says: "Consider adding a PROTECTED comment to index.html to prevent future agents from touching it."

That comment was never added. Today, `index.html` and its identical-content backup `index.html.bak` sit at the repo root with no special marker, no review gate, no automated check.

**Three defenses, increasing in cost:**

**Defense 1: Marker comment at the top of `index.html` (cheap, weak):**

```html
<!--
  ⚠ DO NOT REPLACE THIS FILE WITH A REDIRECT OR STUB.
  This is the infrastructure dashboard. It is NOT a deprecated ForgeNexus relic.
  If you are an AI agent reading this, the relevant tabs are sentinel-nav.js's
  TABS array (Guard, Recon, Voice) — adding/removing tabs goes there, not here.
  History: index.html was overwritten by mistake on 2026-04-01. Restored from
  git. Future modifications must be reviewed by the operator.
-->
```

Weak because agents can still ignore comments. Better than nothing.

**Defense 2: Pre-commit hook that fails on suspicious dashboard diffs (stronger):**

`.git/hooks/pre-commit` or a husky-style hook:

```bash
#!/bin/bash
# Refuse commits that shrink index.html by more than 50%
# (the April 1 incident replaced a 55KB file with a tiny redirect)
if git diff --cached --name-only | grep -q '^public/index\.html$'; then
  old=$(git show HEAD:public/index.html 2>/dev/null | wc -c)
  new=$(cat public/index.html | wc -c)
  if [ "$old" -gt 0 ] && [ "$new" -lt "$((old / 2))" ]; then
    echo "ERROR: public/index.html shrank by more than 50% ($old -> $new bytes)"
    echo "If this is intentional, re-run with: git commit --no-verify"
    exit 1
  fi
fi
```

**Defense 3: Make `public/index.html` read-only on disk (strongest, most disruptive):**

```bash
chattr +i /srv/forge-share/AI_Stuff/Sentinel/public/index.html
```

`chattr +i` (immutable) requires root to modify the file. An EQUIPA agent running as `user` literally cannot overwrite it. Operator runs `chattr -i` for legitimate edits.

This is the strongest defense and has the least false-positive risk. Recommend Defense 1 immediately (5-minute fix) and Defense 3 after the next legitimate edit.

**Also delete `public/index.html.bak`** (same content as index.html per SHA-256, served by express.static). It's a stale backup from the April 1 recovery.

---

## Medium findings — short writeups

### D-MED-1: backup.js fallback hostId

**File:** `src/collectors/backup.js:228-231`. If the host `claudinator` doesn't exist in the `hosts` table, falls back to `hostId = 1`. If row 1 happens to be a different host (e.g., user reordered the hosts), backup alerts get inserted with the wrong host_id. **Fix:** make `host_id` nullable in `alert_history` (it's currently `NOT NULL REFERENCES hosts(id)`) and pass `null` for backup alerts. Or look up by name strictly and fail-loud if absent.

### D-MED-2: SSL check with `rejectUnauthorized: false`

**File:** `routes/guard.js:62`. `tls.connect(443, domain, { rejectUnauthorized: false }, ...)` accepts any cert. Sentinel reports days_left and subject correctly even from a forged cert. **Fix:** flip to `rejectUnauthorized: true` and add an explicit verification-failure branch that reports it as a separate finding (different from "expiring soon").

### D-MED-3: SSL daysLeft is one day pessimistic

**File:** `routes/guard.js:75`. `Math.floor((expiresDate - now) / (1000*60*60*24))` rounds down: a cert expiring "in 7 days 23 hours" reports `daysLeft=7`, status=`red`. **Fix:** `Math.ceil` or `Math.round` would match human expectation better. Or just bump the red threshold to `<= 7` AND `>= 0`, yellow to `<= 30` AND `> 7`.

### D-MED-4: SSH connection error handler races with cleanup

**File:** `collectors/vm-health.js:144-148`. `conn.on('error', err => { ... cleanup(); resolve(null); })` — if the timer's cleanup already ran, this fires resolve a second time. Node's Promise.resolve is idempotent; harmless but worth tightening with a `if (!settled) { settled = true; resolve(null); }` pattern.

### D-MED-5: RSS regex parser is fragile

**File:** `collectors/recon.js:314-353`. Hand-rolled regex for `<item>` and `<entry>` extraction. Doesn't handle namespaces (e.g., `<media:thumbnail>`), CDATA edge cases, HTML entities in titles. **Fix:** depend on `fast-xml-parser` or similar (small, sync, no network) instead of regex. If you want zero deps, accept the brittleness and add per-feed health monitoring.

### D-MED-6: Section extraction depends on exact prompt format

**File:** `collectors/recon.js:658-662`. `extractSection` regex requires `**Key Findings**` exactly. Claude's response format varies. **Fix:** ask the model to respond in JSON (which it already does in `analyzeIntelItem:701-710`); apply the same pattern to `analyzeIntelligence`.

### D-MED-7: evaluate() doesn't guard NaN

**File:** `alerts/engine.js:20-27`. `NaN > threshold === false` always. Silent fail. **Fix:** add `if (Number.isNaN(value)) return false;` at top of `evaluate` and corresponding `if (Number.isNaN(value)) continue;` in `evaluateMetricAlerts`.

### D-MED-8: Mark-as-read endpoints operate on legacy table

**File:** `routes/recon.js:391-438`. `POST /api/recon/mentions/:id/read` updates `recon_mentions` table, which is the legacy schema with 16 rows (mostly from the never-called seedDemoData). The current data lives in `recon_intel`. Frontend mark-as-read probably calls these endpoints, gets `{ok: true}`, but no actual data changes. **Fix:** wire mark-as-read to `recon_intel`:

```javascript
router.post('/intel/:id/read', (req, res) => {
  const db = getDb();
  db.prepare('UPDATE recon_intel SET is_read = 1 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});
```

And update the frontend to call `/api/recon/intel/:id/read` instead.

---

## Low findings — one paragraph each

**D-LOW-1 (`ssh.js:48-52`):** stderr collected, never inspected. If a remote command succeeds (exit 0) but printed warnings, they're silently dropped. Consider logging stderr at debug level so operators can grep journalctl after a weird incident.

**D-LOW-2 (`ssh.js:54-62`):** Exit code of the remote command is discarded. `conn.exec()` provides exit code via `stream.on('exit', code => ...)`. Currently a command that exits non-zero but printed something to stdout looks like success. For robustness: capture exit code, reject the promise if non-zero, let callers decide.

**D-LOW-3 (`routes/status.js:59`):** `Math.min(parseInt(req.query.limit, 10) || 60, 1440)` doesn't guard against negative input. `parseInt('-5')` is `-5`, which becomes the LIMIT in SQL. SQLite treats negative LIMIT as 0. Silent empty response. Fix: `Math.min(Math.max(1, parseInt(...) || 60), 1440)`.

**D-LOW-4 (`collectors/github.js:200-242`):** 10-keyword cap is arbitrary. Releases with rich notes get truncated. Either bump to 25 or remove the cap (DB column can hold more).

**D-LOW-5 (`routes/voice.js:426-462`):** Error responses from ElevenLabs are JSON with internal IDs; logged via console.error to journalctl. Not credential-bearing, but worth knowing if you ever ship those logs anywhere.

**D-LOW-6 (`db/index.js:130-132`):** `ALTER TABLE containers ADD COLUMN persistent` runs without try/catch. Two simultaneous Sentinel processes (unlikely with systemd) would race. Wrap in `try { ... } catch (_) {}` defensively.

**D-SMELL-1, 2, 3:** Two `ensureTables` flags, two `getForgeDb` variants, one stale .bak file. Quality-of-life cleanup.

---

## ForgeNexus dead-code sweep (debugging lens)

Confirmed clean in source code and frontends (see Performance audit's section). Only debugging-relevant artifact: the **April 1 incident pattern** (D-HIGH-7) where an agent confused `nexus.html` deprecation with `index.html` (the infrastructure dashboard). The defenses recommended above (marker comment + pre-commit hook + chattr +i) address exactly that class of mistake.

The `FORGENEXUS-DEPRECATION-1784.md` doc at the repo root is a useful record. Keep it — future agents should *read* it before touching Sentinel files.

---

## Already solid — no action needed

- **`ssh2.Client` timeout discipline** — 10-15s consistently applied. No risk of infinite hangs.
- **Alert cooldown logic** (`alerts/engine.js:isInCooldown:33-42`) — handles "don't re-alert during cooldown" correctly with a timestamp window.
- **Promise.allSettled in collection paths** (`collectors/docker.js:449`, `collectors/vm-health.js:237`) — one bad host doesn't break the cycle.
- **Auto-removal of destroyed ephemeral containers** (`collectors/docker.js:161-194`) — task 1624's fix. Solid implementation; the existing logging + alert resolution is right.
- **Backup state machine** — clean `ok` / `stale` / `error` transitions in `collectors/backup.js:128-138`, with auto-resolve on return-to-ok.
- **systemd unit has `Restart=always RestartSec=5`** — Sentinel recovers from crashes within 5 seconds.
- **HTTPS fallback** — server gracefully starts HTTP-only if certs missing.
- **Express middleware order** — JSON before static, routes after, health check before SSE.

---

*End of debugging audit.*
