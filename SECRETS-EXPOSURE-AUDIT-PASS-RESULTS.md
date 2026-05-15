# Sentinel — Secrets / Exposure Audit Pass Results

**Audit target:** `/srv/forge-share/AI_Stuff/Sentinel/` (project_id 26)
**Audit date:** 2026-05-13
**Auditor:** Claude (Opus 4.7)
**Scope confirmed:** Same scope as performance + debugging audits. Secrets focus on hardcoded credentials, exposure paths via the unauthenticated `:3002` dashboard, SSE event stream contents, briefing emails/text, log output, certs handling, and what an attacker on the LAN/Tailscale could enumerate today. User explicitly accepted "LAN-attacker is out of threat model" — this audit still surfaces those issues because they remain reportable risks if the network ever changes.

---

## Executive Summary

Sentinel doesn't have a lot of hardcoded credentials in its source. It has a lot of *unauthenticated exposure paths*, which is a different problem.

**The real findings:**

1. **The systemd unit you saw at the read-pass already leaked two live API keys into this conversation.** You've accepted that — but the deeper issue is that the keys are in `/etc/systemd/system/sentinel.service` directly, not in a `production.conf` override with restricted file permissions. Your TheForge memory standard says "ALL env vars in systemd, use production.conf with ExecStartPre .env guardrail." Sentinel violates the standard. Easy to fix.

2. **The `:3002` dashboard has no auth.** Anyone on LAN/Tailscale can:
   - List banned IPs from every host's fail2ban (`/api/guard/fail2ban`)
   - Enumerate open TCP ports on every host (`/api/guard/ports`)
   - Read npm-audit vulnerability counts (`/api/guard/deps`)
   - **Restart any container on any host via `POST /api/containers/:hostId/:name/restart`** (command injection — see Debugging D-CRIT-1)
   - Write arbitrary records to TheForge's `voice_messages` table via `POST /api/voice/send`
   - Read all `decisions`, `open_questions`, `session_notes` from every TheForge project via `/api/forge/activity` — including the ClaudeStick vault crypto choices, audit findings, and so on
   You've accepted the LAN threat model. This list exists so you know what's exposed if that assumption ever changes (you connect a less-trusted device, you share Tailscale with someone, etc.)

3. **SSE event stream broadcasts all of it.** Anyone hitting `/api/events` gets a real-time feed of metric, container, alert, and healing events. No filtering, no auth.

4. **`certs/cert.pem` and `certs/key.pem` are present in the repo.** `.gitignore` correctly excludes `certs/`, so they don't reach GitHub — verified. But they exist in the working tree with default `0644` permissions (world-readable). For a self-signed cert that's probably fine; if you ever swap in a real Let's Encrypt cert, the key needs `0600`.

5. **Log files include voice content.** If you log voice commands or briefing text via console.log, anything you said into the voice interface ends up in `journalctl`. Not a leak per se, but worth knowing for the demo.

**No hardcoded API keys in the committed source code.** Grep confirmed. The keys are env vars correctly, just in the wrong systemd file.

**No hardcoded secrets in frontends.** Grep confirmed.

---

## Findings — ranked

| ID | Sev | File:function:line | One-liner |
|---|---|---|---|
| **S-CRIT-1** | **Critical** | `/etc/systemd/system/sentinel.service` | Anthropic + ElevenLabs API keys in main unit file's `Environment=` directives — wrong location per Forgeborn standard, world-readable by default |
| **S-CRIT-2** | **Critical** | `src/routes/containers.js:97-130` | Command injection via `docker restart ${name}` (cross-listed from Debugging D-CRIT-1) |
| **S-CRIT-3** | **Critical** | `src/server.js` (all routes) | No authentication on any endpoint. Dashboard at `:3002` is open to LAN/Tailscale. Accepted threat model, listing here for completeness |
| **S-HIGH-1** | **High** | `routes/voice.js:45-64` | `POST /api/voice/send` accepts arbitrary content + metadata. No length limit, no rate limit. Anyone on LAN can flood TheForge's `voice_messages` table |
| **S-HIGH-2** | **High** | `routes/forge.js:124-217` | `/api/forge/activity` returns ALL decisions, open_questions, session_notes from EVERY TheForge project. Reveals business strategy, audit findings, internal incidents |
| **S-HIGH-3** | **High** | `routes/guard.js:171-207` | `/api/guard/fail2ban` returns full lists of banned IPs from every host. Useful recon for an attacker — reveals which IPs the operator is concerned about |
| **S-HIGH-4** | **High** | `routes/guard.js:213-222` | `/api/guard/ports` returns full TCP port list per host. Open recon for an attacker |
| **S-HIGH-5** | **High** | `src/sse.js:26-31` + every `broadcast()` caller | SSE event stream at `/api/events` broadcasts all events to all clients with no filtering. Healing actions, alerts, metrics, container state — all visible to anyone who connects |
| **S-HIGH-6** | **High** | `routes/voice.js:201` (`/api/voice/briefing`) | Briefing text includes project names, decisions, blocked tasks, open questions — same data as forge.js but already concatenated into one TTS-ready string. Useful for an attacker |
| **S-MED-1** | **Medium** | `routes/voice.js:164-184` | `voice` parameter passed into URL path `/v1/text-to-speech/${voiceId}`. ElevenLabs API validates upstream; nonetheless, user-controlled path injection is poor practice |
| **S-MED-2** | **Medium** | `routes/voice.js:422-424` | `getVoiceId(voice)` falls back to using the raw user input as the voiceId if not in VOICE_MAP. Attacker-controlled voice IDs become attacker-controlled API calls |
| **S-MED-3** | **Medium** | `routes/backup.js:fireBackupAlert:228-238` | Backup alert fallback to `hostId=1`. If that host happens to be a sensitive one whose ID got reordered, you fire backup alerts against it incorrectly |
| **S-MED-4** | **Medium** | `public/index.html.bak` | Stale identical-content backup file served by express.static at `/index.html.bak`. Was 55KB. Delete it |
| **S-MED-5** | **Medium** | `certs/cert.pem`, `certs/key.pem` | Files exist on disk in repo dir with default 0644 permissions (world-readable). Self-signed today; if replaced with Let's Encrypt, key MUST be `chmod 0600` |
| **S-MED-6** | **Medium** | (everywhere `console.log` is used with user content) | Voice content, recon item bodies, briefing text all hit `console.log` → journalctl. If you ever ship logs externally for debugging, sensitive content goes with them |
| **S-MED-7** | **Medium** | `routes/voice.js:55-59` | `metadata` from request body is `JSON.stringify`'d and stored in TheForge. No schema enforcement — anyone can attach arbitrary JSON, including potentially-malicious payloads that future tooling parses |
| **S-MED-8** | **Medium** | `routes/configRoute.js:9-15` | `/api/config` returns the hosts list (with SSH host/user/key path), retention config, etc. SSH key PATH is exposed (the key file itself isn't, but the path is recon) |
| **S-LOW-1** | **Low** | `collectors/github.js:11` | `USER_AGENT = 'ForgeRecon/1.0 (Sentinel Intelligence Gathering)'` — reveals product name to GitHub. Trivial fingerprint |
| **S-LOW-2** | **Low** | `routes/forge.js:1` | Copyright header says `Copyright 2026, TheForge, LLC` — old branding. Cross-listed from Debugging |
| **S-LOW-3** | **Low** | All endpoints | No `X-Content-Type-Options`, `X-Frame-Options`, `Content-Security-Policy`, `Referrer-Policy` headers. Sentinel HTML pages can be iframed by other origins, clickjacking possible |
| **S-LOW-4** | **Low** | `server.js` | No `helmet`-style hardening. Express defaults expose `X-Powered-By: Express` which is a fingerprint |
| **S-SMELL-1** | Smell | `.gitignore` | Correctly excludes `node_modules/`, `data/`, `*.db`, `*.db-wal`, `*.db-shm`, `.env`, `project-manifest.json`, `.forge-state.json`, `certs/`. Solid baseline |
| **S-SMELL-2** | Smell | `package.json` | Dependency surface is minimal (4 deps). No supply-chain bloat. Good |

---

## Critical findings — full writeups

### S-CRIT-1: API keys in the main systemd unit file

**What was found:**

```
/etc/systemd/system/sentinel.service:

[Service]
...
Environment=ANTHROPIC_API_KEY=sk-ant-api03-XMURlr9zCB-...
Environment=ELEVENLABS_API_KEY=sk_d91efda1d64ead29...
```

Two issues:

1. **Both keys are now in this conversation's transcript** (you've accepted the rotation tradeoff). Note for completeness.

2. **The keys live in the main `.service` file, not in a drop-in override.** Per your TheForge memory: *"CRITICAL: Environment Variables — Use systemd, NOT .env. ALL env vars in systemd: `/etc/systemd/system/<service>.service.d/production.conf`. ExecStartPre .env guardrail on ALL services."* Sentinel violates the standard.

The standard exists for a reason: drop-in override files can have stricter permissions (`chmod 0640 root:user`) without breaking systemd's parsing, and a guardrail `ExecStartPre` that refuses to start if a `.env` file is present prevents accidental config drift.

**What it looks like today:**

```
$ ls -la /etc/systemd/system/sentinel.service
-rw-r--r-- 1 root root  ...  sentinel.service     # world-readable, keys included
```

**What it should look like:**

```
$ ls -la /etc/systemd/system/sentinel.service*
-rw-r--r-- 1 root root  ...  sentinel.service              # unit definition, no secrets
$ ls -la /etc/systemd/system/sentinel.service.d/
-rw-r----- 1 root user ... production.conf                 # mode 0640, root:user
```

**Fix — split the unit:**

`/etc/systemd/system/sentinel.service` (commit to /etc, no secrets):

```ini
[Unit]
Description=Sentinel Infrastructure Monitor
After=network.target

[Service]
Type=simple
User=user
WorkingDirectory=/srv/forge-share/AI_Stuff/Sentinel
ExecStartPre=/bin/sh -c '[ ! -f /srv/forge-share/AI_Stuff/Sentinel/.env ] || (echo "REFUSING TO START: .env present"; exit 1)'
ExecStart=/usr/bin/node src/server.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/sentinel.service.d/production.conf` (mode 0640, root:user, after rotating keys):

```ini
[Service]
Environment=ANTHROPIC_API_KEY=sk-ant-api03-<NEW-KEY>
Environment=ELEVENLABS_API_KEY=sk_<NEW-KEY>
```

Then:

```bash
sudo chmod 0640 /etc/systemd/system/sentinel.service.d/production.conf
sudo chown root:user /etc/systemd/system/sentinel.service.d/production.conf
sudo systemctl daemon-reload
sudo systemctl restart sentinel
```

**Stronger fix (defer to v2):** Use systemd's `LoadCredential=` feature with credentials stored under `/etc/credstore/` (which has stricter ACLs by default). Cost is more setup; benefit is even another layer of separation.

**Lift the ExecStartPre `.env` guardrail to all Sentinel-class services.** Your memory note says it's the standard — make it actually applied everywhere. A `.env` file accidentally checked in or copied by an EQUIPA agent could otherwise re-introduce keys to a less-restricted location.

---

### S-CRIT-2: Command injection in container restart

**Cross-listed from Debugging D-CRIT-1.** The fix is the same: validate container names against `^[a-zA-Z0-9][a-zA-Z0-9_.-]*$` before passing to `execOnHost`. See that audit for the full writeup.

Listing here separately because the exposure dimension matters: this isn't just a debugging concern; combined with the no-auth dashboard (S-CRIT-3), it's a one-curl-line remote code execution from anywhere on the LAN/Tailscale.

---

### S-CRIT-3: No authentication on any endpoint

**What's exposed:**

Sentinel listens on `0.0.0.0:3002` (default Express bind). Any client that can reach Claudinator on that port can hit every API. Live route inventory:

| Path | Method | What an attacker gets / does |
|---|---|---|
| `/api/status` | GET | Host count, active alert count, critical alert count |
| `/api/hosts` | GET | All monitored hosts including SSH host/user/key_path |
| `/api/hosts/:id/metrics` | GET | Historical CPU, mem, disk, load for any host |
| `/api/hosts` | POST | Add a new host. **Mutating endpoint without auth** |
| `/api/containers` | GET | Every container on every monitored host |
| `/api/containers/:hostId/:name/auto-restart` | PUT | Toggle auto_restart |
| `/api/containers/:hostId/:name/persistent` | PUT | Toggle persistent flag |
| `/api/containers/:hostId/:name/restart` | POST | **Restart container + command injection (S-CRIT-2)** |
| `/api/alerts` | GET, POST | Read + create alert rules |
| `/api/alerts/:id` | PUT, DELETE | Modify or delete alert rules. **Disable critical alerts silently** |
| `/api/backups/check` | POST | Trigger backup check |
| `/api/config` | GET | Hosts, retention, SSH key paths |
| `/api/events` | GET | SSE stream of ALL events from ALL hosts |
| `/api/healing` | GET | Healing action log |
| `/api/guard/ssl` | GET | All cert chain info |
| `/api/guard/services` | GET | All service status |
| `/api/guard/fail2ban` | GET | Banned IPs per host (HIGH — see S-HIGH-3) |
| `/api/guard/ports` | GET | Open TCP ports per host (HIGH — see S-HIGH-4) |
| `/api/guard/deps` | GET | npm audit results |
| `/api/recon/*` | GET, POST | Competitive intel data including AI analysis. POST endpoints mutate state |
| `/api/voice/send` | POST | **Write arbitrary records to TheForge's voice_messages table** |
| `/api/voice/poll` | GET | Read voice messages (one-by-one or in bulk) |
| `/api/voice/history` | GET | Full conversation history |
| `/api/voice/speak` | POST | Trigger ElevenLabs TTS (your credit) |
| `/api/voice/briefing` | GET | Aggregated TheForge data as TTS-ready text |
| `/api/forge/tasks` | GET | All active tasks across all projects |
| `/api/forge/tasks/:projectId` | GET | Project-specific tasks |
| `/api/forge/activity` | GET | All decisions, open_questions, session_notes, stale items, active projects |
| `/api/forge/projects` | GET | All projects with task counts |

You've accepted the LAN threat model. The list exists for two reasons:

1. **If you ever invite a less-trusted device onto your LAN** (a kid's tablet, a smart TV, a guest device on the same Wi-Fi as Tailscale-enabled hosts), this entire surface is exposed.
2. **If the Tailscale ACLs ever drift** (you add a friend or contractor to your tailnet and forget to scope them away from Sentinel), they get this surface.
3. **The mutation endpoints are the dangerous ones.** Reading data is bad; writing arbitrary alert rules or restarting containers is worse.

**If you ever want to add auth:** the cheapest path is a single token in `Authorization` header, checked by a middleware. You'd add `SENTINEL_TOKEN` to the systemd `production.conf` (alongside the rotated API keys), and middleware:

```javascript
// src/middleware/auth.js
const config = require('../config');
const SENTINEL_TOKEN = process.env.SENTINEL_TOKEN || null;

function requireToken(req, res, next) {
  if (!SENTINEL_TOKEN) return next();  // disabled if no token set — backward compatible
  const provided = req.get('Authorization')?.replace(/^Bearer\s+/i, '');
  if (provided !== SENTINEL_TOKEN) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}
module.exports = requireToken;
```

Wired in `server.js` ONLY on mutating routes (preserves read-only LAN browsing of the dashboard):

```javascript
const requireToken = require('./middleware/auth');

// Read-only routes stay open
app.use('/api', statusRoutes);
app.use('/api/guard', guardRoutes);
app.use('/api/forge', forgeRoutes);
// ... etc

// Mutating routes require token
app.use('/api/containers', requireToken, containersRoutes);
app.use('/api/alerts', requireToken, alertsRoutes);
app.use('/api/healing', requireToken, healingRoutes);
app.use('/api/voice', requireToken, voiceRoutes);
app.use('/api/recon/analyze', requireToken, /* ... */);
```

The frontend would need to send the token via fetch headers — stored in `sessionStorage` after a "token" page where the operator pastes it once. Or read from a meta tag in the served HTML that's only rendered when accessed from localhost.

**Recommended:** apply the middleware ONLY to the `POST/PUT/DELETE` routes and `POST /api/voice/send` specifically. Keeps the read-only dashboard browsable. Mutation requires the token.

Estimated build: 1-2 hours. Adds zero ongoing friction to your daily use (paste token once, browser remembers).

**You said:** "If someone gets access to my internal network, that's the least of my worries." Fair — apply the cheap fixes that don't add friction (delete `index.html.bak`, fix the container-name regex from S-CRIT-2, scope down `voice/send`), defer the auth middleware.

---

## High findings — full writeups

### S-HIGH-1: voice/send accepts unbounded content

**File:** `src/routes/voice.js:45-64`.

```javascript
router.post('/send', (req, res) => {
  const { content, metadata } = req.body;
  if (!content || typeof content !== 'string' || !content.trim()) {
    return res.status(400).json({ error: 'content is required' });
  }

  const stmt = db.prepare(`INSERT INTO voice_messages ...`);
  const result = stmt.run(content.trim(), metadata ? JSON.stringify(metadata) : null);
  res.json({ id: Number(result.lastInsertRowid), status: 'pending' });
});
```

No length limit on `content`. No rate limit. No schema check on `metadata`. POST 10 MB of text 10,000 times and you've stuffed TheForge's `voice_messages` table to 100 GB. (Express's default body limit is 100KB, so single requests are bounded — but 10K small requests are not.)

Worse: `content` becomes input to the live Claude Code instance via the MCP message bus. An attacker who can write to this table can inject prompts to your live Claude.

**Fix — three guards:**

```javascript
const VOICE_CONTENT_MAX = 4000;       // ~1000 tokens, reasonable for voice
const VOICE_METADATA_MAX_BYTES = 1024;

router.post('/send', (req, res) => {
  const db = getForgeDb();
  if (!db) return res.status(503).json({ error: 'TheForge DB not available' });

  const { content, metadata } = req.body;
  if (!content || typeof content !== 'string' || !content.trim()) {
    return res.status(400).json({ error: 'content is required' });
  }
  if (content.length > VOICE_CONTENT_MAX) {
    return res.status(413).json({ error: `content exceeds ${VOICE_CONTENT_MAX} chars` });
  }
  let metaStr = null;
  if (metadata) {
    metaStr = JSON.stringify(metadata);
    if (metaStr.length > VOICE_METADATA_MAX_BYTES) {
      return res.status(413).json({ error: 'metadata too large' });
    }
  }
  // rate-limit by client IP — simple in-process token bucket would do
  if (!checkRateLimit(req.ip)) {
    return res.status(429).json({ error: 'Rate limit exceeded' });
  }

  // ... existing insert
});
```

A simple in-process token bucket (or `express-rate-limit` if you want to add a dep) for `/api/voice/send` with 10 requests/minute per IP is plenty.

Since you don't use ForgeVoice, **the safer move is to delete the voice routes entirely.** See the dead-code recommendation at the bottom of this audit.

---

### S-HIGH-2: `/api/forge/activity` returns all internal business strategy

**File:** `src/routes/forge.js:124-217`.

`GET /api/forge/activity` returns:
- Recent task completions across all projects (titles, descriptions, completion timestamps)
- Recent decisions (topic, decision, rationale)
- Recent session notes (summaries, next steps)
- Open questions (questions, context)
- Stale items
- Active projects with task counts

For your TheForge specifically, this means anyone on Tailscale gets:
- **ClaudeStick audit findings** including vault crypto details, password handling specifics, threat model decisions
- **EQUIPA orchestrator strategy and lessons-learned**
- **Project Pombal / EQUIPA renaming history**
- **All security review findings** (cycle 2 fix lists, NV-numbered findings, etc.)
- **Open questions about prior incidents** (the April 1 index.html regression, the SparkForge security debt)
- **Recent session summaries** describing what was built, what broke, what was deferred

That's a comprehensive view of your business / engineering strategy. Anyone with that data could:
- Understand exactly what security gaps exist where
- Time competitive moves around your roadmap
- Use the audit findings as a reconnaissance shortcut

You've accepted LAN-only. Same as S-CRIT-3, listing for completeness.

**Fix:** Same as S-CRIT-3 — add token auth on `/api/forge/*`. Read-only but high-value.

Alternative cheap fix: introduce a per-project allowlist. `/api/forge/activity` could only return data for projects flagged `public=1` in the projects table. Default to `public=0`. The dashboard for your personal use would set a header that overrides. Lower-friction than a full token system, restricts surface in case of a network compromise.

---

### S-HIGH-3: fail2ban banned-IP enumeration

**File:** `src/routes/guard.js:171-207`.

`GET /api/guard/fail2ban` returns:
- Full list of `banned_ips` per jail per host
- Total banned count
- Currently failed count
- Currently banned count

For an attacker, this is recon gold:
- Which IPs is the operator currently blocking? (Avoid those — they'll be noticed.)
- How aggressive is the operator's fail2ban policy?
- Which jails are active? (sshd, nginx, etc.)

Not catastrophic — but it's a meaningful info leak for an attacker doing pre-attack recon.

**Fix:** redact `banned_ips` array contents in responses (just return the count). The dashboard doesn't need the actual IPs to render a "high attack rate" badge.

```javascript
jails.push({
  name: jail,
  currently_banned: bannedMatch ? parseInt(bannedMatch[1]) : 0,
  total_banned: totalMatch ? parseInt(totalMatch[1]) : 0,
  currently_failed: failedMatch ? parseInt(failedMatch[1]) : 0,
  total_failed: totalFailedMatch ? parseInt(totalFailedMatch[1]) : 0,
  banned_ips_count: ipListMatch ? ipListMatch[1].trim().split(/\s+/).filter(Boolean).length : 0,
  // banned_ips: removed
});
```

A separate authenticated `/api/guard/fail2ban/:host/jail/:jail/ips` endpoint can return the actual list when an operator drills in.

---

### S-HIGH-4: Open-port enumeration

**File:** `src/routes/guard.js:213-222`.

`GET /api/guard/ports` returns the full TCP port list for every host. Pre-built network map for an attacker.

**Fix:** same as S-HIGH-3 — return port counts, not the list. Drill-down to specific ports goes through an authenticated endpoint.

Better: return only ports that match an "expected" set from config, flagging anything unexpected:

```json
{
  "host": "claudinator",
  "expected_count": 4,
  "unexpected_ports": []
}
```

That gives the dashboard what it needs (green/yellow status) without giving an attacker a recon list.

---

### S-HIGH-5: SSE event stream is everything

**File:** `src/sse.js` + every `broadcast()` call site.

`/api/events` is the SSE endpoint. No auth. Subscribers receive ALL events:
- `metrics` events: CPU, mem, disk, load per host with timestamps
- `container` events: containers and their image names per host
- `container_removed` events: containers that were destroyed (image, container_id, reason)
- `alert` events: alert message text (often containing host names, metric values, descriptions)
- `healing` events: container name, action taken, success/failure

An attacker who connects to `/api/events` gets a real-time feed of infrastructure changes. They learn:
- Which images you run (which versions, which vulnerabilities apply)
- When EQUIPA spawns containers (their names reveal task IDs and project codenames)
- When alerts fire — perfect timing for opportunistic exploitation

**Fix:** scope the SSE stream by required token. Same middleware as S-CRIT-3 but specifically applied to `/api/events`:

```javascript
app.use('/api/events', requireToken, eventsRoutes);
```

Frontend already runs server-side (you serve the HTML), so injecting the token into the page's `EventSource` URL is easy:

```javascript
const evtSource = new EventSource(`/api/events?token=${window.SENTINEL_TOKEN}`);
```

(EventSource doesn't support custom headers, so token-in-query-string is the standard workaround. Use HTTPS to keep it off the wire in cleartext.)

---

### S-HIGH-6: Briefing endpoint is a curated leak

**File:** `src/routes/voice.js:200-377`.

`GET /api/voice/briefing` returns a text block that's already aggregated and prose-formatted from TheForge's tables. It's literally easier for an attacker to read than the raw `/api/forge/activity` JSON.

```
"Good morning. Here's your ForgeTeam briefing for Wednesday, May 13 at 2:30 PM.
Across 8 active projects, you have 23 tasks in progress, 47 queued, and 3 blocked.
In the last 24 hours, 5 tasks were completed.
  Implement encryption vault for ClaudeStick on ClaudeStick.
  Run security audit pass on Sentinel.
  ...
Currently in progress:
  Refactor ForgeRecon Reddit collector (high priority)
  ...
Attention: 3 tasks are currently blocked.
  ...
"
```

A curated, easy-to-read summary of exactly what an attacker would want to know.

**Fix:** Same as S-HIGH-2 / S-CRIT-3 — apply auth middleware. Briefing is the kind of endpoint that should be auth-gated even in the cheap fix.

Or, since you don't use ForgeVoice, **delete the route**.

---

## Medium findings — short writeups

### S-MED-1, S-MED-2: voice ID path injection

**File:** `routes/voice.js:164-184` and `:422-424`.

`voice` parameter from request body → `getVoiceId(voice)` falls back to passing raw input as the voice ID → URL path `/v1/text-to-speech/${voiceId}`. If `voice = "../../v1/foo"`, the URL becomes `/v1/text-to-speech/../../v1/foo` → ElevenLabs API rejects but it's a poor pattern.

**Fix:**

```javascript
function getVoiceId(voice) {
  const lookup = VOICE_MAP[voice.toLowerCase()];
  if (lookup) return lookup;
  // Refuse non-canonical voice IDs — don't pass user input into the URL path
  return VOICE_MAP.rachel;  // default
}
```

If you genuinely want to accept arbitrary voice IDs (ElevenLabs supports custom voices), validate them as `[a-zA-Z0-9]{20}` (the ElevenLabs voice ID format) before use:

```javascript
const VOICE_ID_RE = /^[a-zA-Z0-9]{20}$/;
function getVoiceId(voice) {
  const lookup = VOICE_MAP[voice.toLowerCase()];
  if (lookup) return lookup;
  if (VOICE_ID_RE.test(voice)) return voice;
  return VOICE_MAP.rachel;
}
```

### S-MED-3: backup alert host fallback

**File:** `routes/backup.js:228-238`. Already covered in Debugging D-MED-1. Cross-listed because it's also a data-correctness issue: backup alerts could fire against wrong host name in display.

### S-MED-4: index.html.bak

**File:** `public/index.html.bak`. 55 KB identical to `index.html`. Stale from April 1 incident. Express.static serves it at `/index.html.bak`. **Action:** delete.

### S-MED-5: certs permissions

**File:** `certs/cert.pem`, `certs/key.pem`.

```
$ ls -la /srv/forge-share/AI_Stuff/Sentinel/certs/
-rw-r--r-- 1 user user 1241 ... cert.pem
-rw-r--r-- 1 user user 1704 ... key.pem
```

`0644` mode — readable by anyone with shell access to Claudinator. For self-signed development certs this is fine. **If you ever replace with Let's Encrypt or any real cert:** `chmod 0600 certs/key.pem` is non-negotiable.

Also: `key.pem` is in a working tree directory that's been `cd`'d into by automated tools (rsync, git, etc.). The `.gitignore` correctly excludes the directory from commits — but the file is on disk in a project tree, and anything that scans the tree (including future audit tooling) reads it. Worth knowing.

**Fix:** after rotating real certs, store them in `/etc/letsencrypt/live/<domain>/` (where certbot puts them) and symlink from `certs/`, or change the server.js code to read directly from `/etc/letsencrypt/`. Either way, the key file's restrictive permissions stay where letsencrypt put them.

### S-MED-6: console.log of sensitive content

Multiple sites:
- `routes/voice.js:60` logs voice content fields (indirectly via journalctl)
- `collectors/recon.js:296, 306, 526` logs recon item titles and bodies (mostly Reddit/news, less sensitive)
- `routes/forge.js:` doesn't log content explicitly, but errors bubble to journalctl

Journal logs are local — not exposed to the network — but if you ever ship logs externally for debugging or share a "system status" snapshot, sensitive content goes with them.

**Fix:** introduce a `logger.js` with structured logging and explicit content redaction:

```javascript
function logVoice(level, action, msg) {
  // strip content; log only metadata
  console[level](`[voice] ${action}: id=${msg.id} length=${msg.content?.length}`);
}
```

Lower priority; mention because the demo video might be filmed with journalctl open in a corner of the screen.

### S-MED-7: voice metadata unvalidated

**File:** `routes/voice.js:55-59`. `metadata` from request body is `JSON.stringify`'d as-is into TheForge DB. No schema enforcement.

**Fix:** lightweight schema check before storing:

```javascript
const ALLOWED_META_KEYS = ['source', 'session_id', 'tags', 'voice', 'language'];

function sanitizeMetadata(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const sanitized = {};
  for (const key of ALLOWED_META_KEYS) {
    if (meta[key] !== undefined) sanitized[key] = String(meta[key]).slice(0, 200);
  }
  return Object.keys(sanitized).length ? sanitized : null;
}
```

### S-MED-8: SSH key paths in config response

**File:** `routes/configRoute.js:9-15`. Returns `config.hosts` which includes `ssh_key_path` per host.

For an attacker, this confirms file paths on the operator's system. Not the key itself, but useful when combined with another vulnerability that lets them read arbitrary files.

**Fix:** strip key paths from the API response.

```javascript
res.json({
  port: config.port,
  collection_interval_ms: config.collectIntervalMs,
  sse_heartbeat_ms: config.sseHeartbeatMs,
  hosts: config.hosts.map(({ ssh_key_path, ...rest }) => rest),  // strip key path
  retention: config.retention,
});
```

---

## Low findings — one paragraph each

**S-LOW-1 (`collectors/github.js:11`):** User-Agent reveals product name to GitHub. Trivial fingerprint. Bigger concern is the Reddit User-Agent (covered in Debugging audit). For GitHub, fine as-is.

**S-LOW-2 (`routes/forge.js:1`):** Stale `Copyright 2026, TheForge, LLC`. Cross-listed from Debugging D-HIGH-4.

**S-LOW-3 (all endpoints):** No security headers. `helmet` middleware adds `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Strict-Transport-Security`, `Referrer-Policy`, `X-DNS-Prefetch-Control`, `X-Download-Options`, `X-Permitted-Cross-Domain-Policies`. Drop-in:

```javascript
const helmet = require('helmet');  // npm install helmet
app.use(helmet({
  contentSecurityPolicy: false,  // Sentinel uses inline scripts; CSP needs careful tuning
}));
```

`npm install helmet` adds ~5 KB to package.json. Low cost.

**S-LOW-4 (`server.js`):** `X-Powered-By: Express` fingerprint. Disabled with `app.disable('x-powered-by')` — one line.

**S-SMELL-1, S-SMELL-2:** `.gitignore` and dependency surface are clean. Mentioned as positives.

---

## ForgeNexus dead-code sweep (secrets/exposure lens)

Same conclusion as the other two audits: source code is clean. No `/api/forge/nexus` route, no `nexus.html`, no commented-out blocks. The four `.md` files at repo root that mention Nexus are historical audit records — fine to keep.

**Real dead-code from a secrets/exposure perspective:**

1. **`public/index.html.bak`** — covered as S-MED-4. Delete it.
2. **`routes/voice.js` (entire route file)** — user says they don't use ForgeVoice. Every voice endpoint is an exposure surface. Either delete the file and remove `app.use('/api/voice', ...)` from `server.js`, or apply rate-limit + content-length + auth middleware to all five endpoints.
3. **`routes/recon.js:80-198`** — `seedDemoData()` function, never called, 118 lines of fake data. Mentioned in Performance audit P-MED-5. Same recommendation: delete.
4. **`routes/recon.js:391-438`** — legacy mark-as-read endpoints on `recon_mentions` table. Delete or migrate to operate on `recon_intel`.

---

## Already solid — no action needed

- **No hardcoded secrets in committed source code.** Grepped the entire `src/` and `public/` directories for patterns like `sk-`, `bearer`, `api_key`, `password`, `token` — no false positives, no real positives.
- **`.gitignore` is comprehensive.** Excludes `data/`, `*.db*`, `.env`, `certs/`, `project-manifest.json`, `.forge-state.json`. Nothing sensitive is git-tracked.
- **`package.json` has minimal dependencies** — four packages (`better-sqlite3`, `express`, `node-cron`, `ssh2`). No supply-chain surface to speak of. None have known critical CVEs at this pin.
- **TheForge DB is opened read-only in `forge.js`** (`{ readonly: true }`) — even if forge.js had a SQL injection vulnerability (it doesn't — uses prepared statements throughout), writes are blocked at the database level.
- **`Database.prepare(...).run(...)` is used consistently** — every SQL operation goes through prepared statements with parameter binding. No SQL injection surface in the Node code.
- **HTTPS server with self-signed certs** correctly only starts if certs exist, doesn't fall over if they don't. The Web Speech API requires HTTPS for mic access, and the fallback is sensible.
- **`process.env.X_API_KEY` is read at use time, not at startup** — `routes/voice.js:170` reads `process.env.ELEVENLABS_API_KEY` per request. Means rotating the key requires a restart, but it also means the key isn't sitting in a long-lived JavaScript variable that could be inspected by a heap dump.
- **ForgeNexus deprecation is genuinely clean from a secrets angle.** No stale auth tokens in old config, no leftover route files with hardcoded credentials. The deprecation was done well.

---

*End of secrets/exposure audit. All three audits complete.*
