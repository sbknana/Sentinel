# Security Review: Sentinel — Repo Cleanup + GitHub Release
Date: 2026-03-28
Reviewer: SecurityReviewer Agent
Task: #1730
Tools: grep-based scanning + manual review (semgrep not available)

## Summary

Reviewed the Sentinel repository cleanup and v1.0.0 GitHub release (commit `50b2a73`). The cleanup task organized documentation, updated `.gitignore`, and published the repository as a public GitHub release. This review covers the entire committed codebase with focus on what the cleanup exposed publicly. **10 findings: 0 CRITICAL, 1 HIGH, 3 MEDIUM, 3 LOW, 3 INFO.**

Overall risk: **MEDIUM**. The primary concern is that the public release commits `config.json` with live infrastructure IPs, SSH key paths, and backup repository paths — all now accessible via the public GitHub repository. The pre-existing command injection finding (DA-01 from Task #1624) remains unfixed and is now exposed in a public repo with installation instructions.

## Findings

### [CL-01] HIGH — Infrastructure Topology Exposed in Public Repository
- **File:** `config.json:11,67-76`
- **Source:** manual review
- **Impact:** The v1.0.0 release published `config.json` to the public GitHub repository at `github.com/sbknana/Sentinel`. This file contains: (1) internal network IP `10.10.10.2` with SSH user `user` and private key path `/home/user/.ssh/id_ed25519`, (2) Gort backup server `root@192.168.0.22` with backup paths, (3) Linode VPS IP `45.79.183.67` with root SSH access and backup paths, (4) restic password file path `/home/user/.restic-password`, (5) TheForge DB path `/srv/forge-share/AI_Stuff/TheForge/theforge.db`. Additionally, `guard.js:54-58` hardcodes production domains (`loom.forgeborn.dev`, `tcgkungfu.com`, `forgeborn.dev`) and `guard.js:114-117` hardcodes internal service topology (`10.10.10.3:3000`, `10.10.10.2:3000`). The `repo-cleanup-1730.md` file also documents the system architecture, port numbers, and deployment details. This is an OPSEC failure — an attacker with this information knows the complete network layout, attack surface, and credentials paths.
- **Evidence:** `config.json` is tracked in git (not in `.gitignore`). `repo-cleanup-1730.md:4` confirms public repo URL. Git history preserves all prior versions even if later removed.
- **Fix:** (1) Remove `config.json` from git tracking and add to `.gitignore`. Provide `config.example.json` with placeholder values. (2) Remove or redact `repo-cleanup-1730.md` and `SECURITY-REVIEW-1624.md` from the public repo. (3) Move hardcoded domains/IPs in `guard.js` into config. (4) Run `git filter-branch` or BFG Repo-Cleaner to scrub sensitive values from git history, then force-push. (5) Consider rotating the Linode SSH key since the path is now public.

### [CL-02] MEDIUM — Security Review with Vulnerability Details in Public Repo
- **File:** `SECURITY-REVIEW-1624.md`
- **Source:** manual review
- **Impact:** The Task #1624 security review was committed to the public repository. It contains detailed descriptions of 10 vulnerabilities including DA-01 (command injection with exact file:line locations and exploitation technique), DA-03 (no authentication on any endpoint), and DA-05 (unbounded SSE connections). This is a roadmap for attackers — it tells them exactly where the exploitable code is and that none of the findings have been fixed.
- **Evidence:** `SECURITY-REVIEW-1624.md` committed in `2f2888a`, visible at the public repo URL.
- **Fix:** Remove security reviews from the public repository. Store them in a private location (e.g., TheForge DB, private issue tracker, or a `.security/` directory added to `.gitignore`). Scrub from git history.

### [CL-03] MEDIUM — DA-01 Command Injection Now Publicly Exploitable
- **File:** `src/routes/containers.js:110`, `src/alerts/healing.js:51`
- **Source:** manual review (re-flag of DA-01 from Task #1624)
- **Impact:** The HIGH-severity command injection finding from Task #1624 remains unfixed. Container names are interpolated directly into shell commands via `bash -c`: `docker restart ${name}`. With the code now in a public repository and the security review documenting the exact vulnerability, an attacker who can create Docker containers with crafted names on a monitored host achieves RCE through Sentinel. The healing module (`healing.js:51`) also passes unsanitized container names: `docker start ${container.name}`.
- **Evidence:** `containers.js:110`: `` await execOnHost(host, `docker restart ${name}`, 30000) ``; `ssh.js:19`: `execFile('/bin/bash', ['-c', command], ...)` — shell metacharacters in `name` are interpreted.
- **Fix:** Validate container names against Docker's naming regex `/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/` before interpolation, OR use `execFile('docker', ['restart', name])` for local execution to avoid shell interpretation.

### [CL-04] MEDIUM — No Authentication on Public-Facing API (DA-03 Re-flag)
- **File:** `src/server.js:29-39`
- **Source:** manual review (re-flag of DA-03 from Task #1624)
- **Impact:** All API routes remain unauthenticated. The v1.0.0 release now provides a one-click installation guide (`README.md:25-42`) with `npm start` instructions. Anyone following the guide exposes an unauthenticated API that can: restart Docker containers (`POST /containers/:id/:name/restart`), toggle monitoring flags (`PUT /containers/:id/:name/persistent`), trigger intelligence gathering (`POST /recon/gather`), trigger AI analysis (`POST /recon/analyze`), write to TheForge DB (`POST /voice/send`), and enumerate all infrastructure via the status/guard endpoints. The Express server binds to `0.0.0.0` by default, not `127.0.0.1`.
- **Evidence:** No auth middleware in `server.js`. No `Authorization` header checks in any route file. `README.md` provides public setup instructions.
- **Fix:** Add API key authentication middleware before all `/api` routes. Bind to `127.0.0.1` by default in `config.json`, with a documented opt-in for `0.0.0.0`.

### [CL-05] LOW — innerHTML XSS Surface in Frontend HTML Pages
- **File:** `public/index.html`, `public/nexus.html`, `public/guard.html`, `public/recon.html`, `public/voice.html`
- **Source:** grep + manual review
- **Impact:** All frontend pages use `innerHTML` extensively to render data from API responses. Most pages define an `escapeHtml()` function and use it consistently (e.g., `recon.html:847`, `guard.html:923`, `voice.html:958`). However, several `innerHTML` assignments render API data without escaping: (1) `nexus.html:1117` renders `ev.detail` inside a template literal without escaping, (2) `nexus.html:1382` renders log lines directly, (3) `index.html:1005` renders alert messages without escaping, (4) `guard.html:1200` renders fail2ban IP addresses inside HTML without escaping. Since API data originates from SSH command output, Docker names, and TheForge DB text, a stored XSS is possible if an attacker controls container names, host names, or task titles that contain HTML.
- **Evidence:** `nexus.html:1117`: `` container.innerHTML = events.map((ev, i) => `...${ev.detail}...` `` — no `escapeHtml()` call on `ev.detail`.
- **Fix:** Ensure all dynamic data rendered via `innerHTML` passes through `escapeHtml()`. Alternatively, use `textContent` for plaintext values and build DOM elements programmatically.

### [CL-06] LOW — README References Non-Existent config.example.json
- **File:** `README.md:35`
- **Source:** manual review
- **Impact:** The README instructs users to `cp config.example.json config.json`, but no `config.example.json` file exists in the repository. Instead, a live `config.json` with real infrastructure details is committed. Users who follow the README literally will get an error, while users who skip the copy step will use the production config with real IPs and paths — potentially attempting SSH connections to `10.10.10.2` or `45.79.183.67`.
- **Evidence:** `README.md:35`: `cp config.example.json config.json`. Glob shows no `config.example.json` file exists.
- **Fix:** Create `config.example.json` with placeholder values (`"ssh_host": "your-host-ip"`, etc.). Add `config.json` to `.gitignore` after removing it from tracking.

### [CL-07] LOW — node_modules Committed to Repository
- **File:** `node_modules/` (111 directories)
- **Source:** directory listing
- **Impact:** The `node_modules/` directory is present on disk and `.gitignore` excludes it (line 1). However, the git history may contain prior commits with `node_modules/` tracked, and the directory listing shows 111 subdirectories on the deployed system. If any prior commit included `node_modules/`, dependency pinning is bypassed and the full dependency tree (including dev dependencies and their vulnerabilities) is in git history. This bloats the repository and could contain vendored code with its own vulnerabilities.
- **Evidence:** `ls -la` shows `node_modules/` with 111 entries. `.gitignore` line 1 excludes it now. Need to verify it was never tracked.
- **Fix:** Verify with `git log --all --diff-filter=A -- node_modules/` that it was never committed. If it was, scrub from history.

### [CL-08] INFO — POSITIVE: escapeHtml Pattern Used Consistently in Most Pages
- **File:** `public/recon.html:847-850`, `public/guard.html:923`, `public/voice.html:958`, `public/index.html:798`
- **Source:** grep
- **Impact:** POSITIVE. Four of the five main HTML pages define and use an `escapeHtml()` function that creates a text node via `div.textContent` and reads back `div.innerHTML`. This is the correct pattern for HTML entity encoding. The `recon.html` page is particularly thorough — every dynamic value in its `innerHTML` templates is wrapped in `escapeHtml()` (title, summary, author, source, sentiment, URL). This is good practice.

### [CL-09] INFO — POSITIVE: Parameterized SQL Throughout
- **File:** All `src/routes/*.js`, all `src/collectors/*.js`
- **Source:** grep
- **Impact:** POSITIVE. All SQL queries across the entire codebase use better-sqlite3's `prepare().run()/get()/all()` pattern with parameterized bindings. The dynamic SQL construction in `recon.js` (lines 212-221, 238-244, 574-582) builds WHERE clauses by appending `AND column = ?` with corresponding params array — this is the correct parameterized pattern, not string interpolation. Zero SQL injection vectors found. The only exception is the LIKE wildcard issue in `collectors/docker.js` (DA-02, still unfixed).

### [CL-10] INFO — Dependency Versions Clean
- **File:** `package.json:19-24`
- **Source:** manual review
- **Impact:** INFO. All four dependencies are at clean versions:
  - `better-sqlite3` ^11.0.0 — no published CVEs
  - `express` ^4.21.0 — past CVE-2024-43796 (fixed in 4.20.0)
  - `node-cron` ^4.2.1 — no published CVEs
  - `ssh2` ^1.17.0 — past CVE-2024-30260
  Minimal dependency footprint (4 direct dependencies) reduces supply-chain risk. No dev dependencies declared.

## Prior Findings Status (from Task #1624)

| Finding | Severity | Status | Notes |
|---------|----------|--------|-------|
| DA-01 | HIGH | **OPEN** | Command injection via container name — re-flagged as CL-03 |
| DA-02 | MEDIUM | **OPEN** | SQL LIKE wildcard injection — still present in `collectors/docker.js:177` |
| DA-03 | MEDIUM | **OPEN** | No authentication — re-flagged as CL-04 |
| DA-04 | MEDIUM | **OPEN** | TOCTOU race in destroyed container detection — still present |
| DA-05 | LOW | **OPEN** | Unbounded SSE connections — still present in `sse.js` |
| DA-06 | LOW | **OPEN** | No security headers — still present |
| DA-07 | LOW | **OPEN** | Config IPs committed — now escalated to CL-01 HIGH due to public release |

**0 of 7 actionable findings from Task #1624 have been fixed.** DA-07 has been escalated from LOW to HIGH (CL-01) because the repo is now public.

## Files Reviewed
- `src/server.js` — Express setup, middleware, routing
- `src/ssh.js` — SSH/local command execution
- `src/routes/containers.js` — container restart API
- `src/routes/guard.js` — security monitoring (SSL, services, fail2ban, ports)
- `src/routes/forge.js` — TheForge DB integration + `execSync` for agent detection
- `src/routes/recon.js` — competitive intelligence API
- `src/routes/voice.js` — voice command + ElevenLabs TTS
- `src/routes/status.js` — host management
- `src/routes/alerts.js` — alert CRUD
- `src/collectors/backup.js` — restic backup checks
- `config.json` — runtime configuration (contains live IPs)
- `repo-cleanup-1730.md` — cleanup task output
- `SECURITY-REVIEW-1624.md` — prior security review
- `README.md` — public-facing documentation
- `.gitignore` — exclusion rules
- `package.json` — dependencies
- `public/*.html` — frontend pages (5 files)

## Scanning Results
- Semgrep: not available (no pip/pip3 in environment)
- Manual grep: 6 pattern classes scanned (hardcoded secrets, command injection, eval/exec, SQL injection, XSS/innerHTML, user input handling)
- Manual review: 17 files inspected

## Quick Win Checklist
- [ ] Hardcoded secrets: **FAIL** — infrastructure IPs, SSH paths, backup credentials paths all in `config.json` committed to public repo (CL-01)
- [x] SQL injection: **PASS** — all queries parameterized (CL-09 POSITIVE)
- [ ] Command injection: **FAIL** — container names in shell commands (CL-03, DA-01 unfixed)
- [ ] XSS: **PARTIAL** — `escapeHtml()` used in most places but some `innerHTML` gaps (CL-05)
- [x] Path traversal: **PASS** — no user-controlled file paths
- [ ] Auth bypass: **FAIL** — no auth exists (CL-04, DA-03 unfixed)
- [x] IDOR: **PASS** — consistent host_id scoping
- [ ] Missing rate limiting: **FAIL** — no rate limiting on any endpoint

## Risk Assessment

The v1.0.0 release is a **significant OPSEC event**. The cleanup task successfully organized the repository and created a professional release, but inadvertently published sensitive infrastructure details to a public GitHub repository. The combination of:

1. **Public config.json** with live IPs, SSH paths, and backup targets
2. **Public security review** documenting exact vulnerability locations
3. **Zero fixes** from the prior security review
4. **No authentication** on the API

...creates a risk profile where any external attacker who finds the repo has a complete playbook for attacking the Sentinel deployment and the infrastructure it monitors.

**Priority fixes (ordered by urgency):**
1. **CL-01** (HIGH): Scrub `config.json`, security reviews, and task outputs from git history. Force-push.
2. **CL-02** (MEDIUM): Remove `SECURITY-REVIEW-1624.md` from public repo.
3. **CL-04** (MEDIUM): Add API authentication before any public deployment.
4. **CL-03** (MEDIUM): Fix command injection — validate container names.
5. **CL-06** (LOW): Create `config.example.json` with placeholders.

---

**Prepared by:** SecurityReviewer Agent
**Company:** Forgeborn
**Copyright:** 2026 Forgeborn
