# Security Review: ForgeRecon Scheduler + systemd service + CLI
Date: 2026-03-31
Reviewer: SecurityReviewer Agent
Task: #1782 (Sentinel project_id: 26)
Tools: grep-based scanning (semgrep not available)

## Summary

Security review of the ForgeRecon Go service (`/srv/forge-share/AI_Stuff/ForgeRecon/`): a competitive intelligence daemon with CLI subcommands (run/serve/status), scheduled collectors (Reddit, GitHub, RSS), health check HTTP server, and systemd service file. 10 findings: 0 CRITICAL, 1 HIGH, 3 MEDIUM, 3 LOW, 3 INFO. The codebase is well-structured with parameterized SQL, proper timeouts, graceful shutdown, and read-only TheForge access. The primary concern is the unauthenticated health check HTTP server binding to all interfaces, extending the FR-01 pattern from prior Sentinel reviews.

## Findings

### [SC-01] HIGH — Health check binds to 0.0.0.0 with no authentication

- **File:** `cmd/forgerecon/main.go:276-293`
- **Source:** manual review
- **Impact:** The health check HTTP server binds to `:<port>` (all interfaces) with no authentication, no path restriction beyond `/health`, and uses the default `http.DefaultServeMux`. Any network-reachable attacker can probe the service. Worse, because `http.DefaultServeMux` is global, any future handler registered on the default mux (by this code or imported packages) will also be exposed on this port. This extends **FR-01** from Task #1780 — zero authentication on Sentinel endpoints.
- **Evidence:**
  ```go
  // main.go:288 — binds to all interfaces
  addr := fmt.Sprintf(":%d", port)
  // main.go:277 — registers on default mux
  http.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
  ```
- **Fix:** (1) Bind to `127.0.0.1:<port>` or make bind address configurable. (2) Create a dedicated `http.ServeMux` instead of using `http.DefaultServeMux`. (3) If the health check must be network-accessible (e.g., for load balancer probes), add an allowlist or shared secret header check.

### [SC-02] MEDIUM — GitHub API URL path injection via unescaped owner/repo

- **File:** `internal/collectors/github.go:200,237,166`
- **Source:** manual review (extends GH-02 from Task #1778)
- **Impact:** `fetchReleases` and `fetchTags` interpolate `owner` and `repo` directly into the GitHub API URL path via `fmt.Sprintf` without URL-encoding. If a competitor's domain field in TheForge contains crafted path segments (e.g., `github.com/../../admin/repos`), the constructed URL could target unintended API endpoints. The values come from `extractGitHubRepo` which splits on `/` after URL parsing, providing some implicit sanitization, but does not reject path-traversal characters, empty segments, or URL-encoded sequences.
- **Evidence:**
  ```go
  // github.go:200 — owner/repo not url.PathEscape'd
  url := fmt.Sprintf("https://api.github.com/repos/%s/%s/releases", owner, repo)
  // github.go:237
  url := fmt.Sprintf("https://api.github.com/repos/%s/%s/tags", owner, repo)
  // github.go:166 — also in tag-to-release conversion
  HTMLURL: fmt.Sprintf("https://github.com/%s/%s/releases/tag/%s", owner, repo, tag.Name)
  ```
- **Fix:** Apply `url.PathEscape()` to `owner`, `repo`, and `tag.Name` before interpolation. Additionally validate that owner/repo match `^[a-zA-Z0-9._-]+$`.

### [SC-03] MEDIUM — Unbounded HTTP response body on error paths

- **File:** `internal/collectors/github.go:223-224`, `internal/collectors/github.go:254-255`, `internal/collectors/reddit.go:133-134`
- **Source:** manual review (extends FR-04/GH-03 from Tasks #1780/#1778)
- **Impact:** Error-path `io.ReadAll(resp.Body)` reads the entire response body into memory with no size limit. A malicious or misbehaving upstream (GitHub/Reddit) could return a multi-gigabyte response body on error status codes, causing OOM. The happy-path JSON decoders stream the body, so this only affects error responses.
- **Evidence:**
  ```go
  // github.go:223 — unbounded read on non-200
  body, _ := io.ReadAll(resp.Body)
  return nil, fmt.Errorf("github API returned status %d: %s", resp.StatusCode, string(body))
  ```
- **Fix:** Use `io.LimitReader(resp.Body, 4096)` on error paths, or truncate the body before logging:
  ```go
  body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
  ```

### [SC-04] MEDIUM — Graceful shutdown uses fixed sleep instead of sync.WaitGroup

- **File:** `cmd/forgerecon/main.go:141-146`
- **Source:** manual review
- **Impact:** On SIGTERM, the service closes `stopChan` then sleeps 2 seconds before exiting. Workers may still be mid-HTTP-request or mid-database-write when the process exits. If a worker's HTTP request takes longer than 2 seconds (the client timeout is 30s), data could be partially written or connections left in an inconsistent state. Additionally, the health check HTTP server is never shut down gracefully — `http.ListenAndServe` has no `Shutdown()` call.
- **Evidence:**
  ```go
  // main.go:142-146 — fixed sleep instead of WaitGroup
  close(stopChan)
  time.Sleep(2 * time.Second)
  log.Printf("ForgeRecon service stopped")
  ```
- **Fix:** Use `sync.WaitGroup` for worker goroutines so the main goroutine blocks until all workers confirm exit. Use `http.Server.Shutdown(ctx)` for the health check server with a context deadline (e.g., 30s to match the HTTP client timeout).

### [SC-05] LOW — Config path defaults to relative CWD path

- **File:** `cmd/forgerecon/main.go:75,90,152`
- **Source:** manual review
- **Impact:** The default config path `forgerecon.yaml` is relative to CWD. If the binary is invoked from a different directory than expected (e.g., by cron, a test harness, or manual invocation), it will either fail to find the config or load a different config file from the attacker-controlled CWD. The systemd service file correctly passes an absolute path, so this only matters for non-systemd invocations.
- **Evidence:**
  ```go
  // main.go:75 — relative default
  configPath := fs.String("config", "forgerecon.yaml", "Path to configuration file")
  ```
- **Fix:** Default to an absolute path like `/srv/forge-share/AI_Stuff/ForgeRecon/forgerecon.yaml` or resolve the path relative to the binary location at startup using `os.Executable()`.

### [SC-06] LOW — seenPostIDs grows without bound across daemon lifetime

- **File:** `internal/collectors/reddit.go:47,67,179`
- **Source:** manual review
- **Impact:** The `seenPostIDs` map is an in-memory dedup set that grows indefinitely across the daemon's lifetime. With 8 subreddits fetching 100 posts each every 2 hours, this accumulates ~9,600 entries/day (~96 entries/cycle). Over weeks/months this becomes a slow memory leak. Each entry is a string key (~20 bytes) + bool, so ~30 bytes per entry, reaching ~10MB/year. Not critical but indicates missing lifecycle management.
- **Evidence:**
  ```go
  // reddit.go:47 — map never pruned
  seenPostIDs: make(map[string]bool),
  // reddit.go:179 — only adds, never removes
  rc.seenPostIDs[postData.ID] = true
  ```
- **Fix:** Periodically prune entries older than 24 hours, or use a fixed-size LRU cache (e.g., `hashicorp/golang-lru`), or clear the map each collection cycle since the DB already provides dedup via source_url uniqueness.

### [SC-07] LOW — Tag SHA slice without bounds check

- **File:** `internal/collectors/github.go:165`
- **Source:** manual review
- **Impact:** When converting tags to release-like structures, the code slices `tag.Commit.SHA[:7]` without checking the string length. If the GitHub API returns an empty or short SHA (e.g., on a malformed tag or API change), this will panic with an index-out-of-range runtime error, crashing the entire service.
- **Evidence:**
  ```go
  // github.go:165 — no bounds check on SHA length
  Body: fmt.Sprintf("Tag %s (commit: %s)", tag.Name, tag.Commit.SHA[:7]),
  ```
- **Fix:** Guard the slice: `sha := tag.Commit.SHA; if len(sha) > 7 { sha = sha[:7] }`.

### [SC-08] INFO — systemd service has empty ANTHROPIC_API_KEY

- **File:** `deploy/forgerecon.service:14`
- **Source:** manual review
- **Impact:** The service file ships with `Environment="ANTHROPIC_API_KEY="` as a template placeholder. If deployed without modification, the service will start with AI analysis enabled (per the YAML config) but the key will be empty. The code handles this gracefully (logs a warning), but the pattern of shipping empty-valued secrets in service files risks confusion and potential git commits of actual keys if someone fills in the value and commits.
- **Evidence:**
  ```ini
  Environment="ANTHROPIC_API_KEY="
  ```
- **Fix:** Remove the API key from the service file entirely and use `EnvironmentFile=/etc/forgerecon/env` or systemd credential management instead. Add `/etc/forgerecon/env` to `.gitignore`.

### [SC-09] INFO — No dedup constraint on recon_intel table

- **File:** `internal/db/migrations.go:13-33`
- **Source:** manual review
- **Impact:** The `recon_intel` table has no UNIQUE constraint on (source, source_url) or similar dedup key. While the Reddit collector has in-memory dedup (`seenPostIDs`) and the GitHub collector checks `getLastKnownRelease`, these are best-effort and non-durable — a service restart clears in-memory state, and `getLastKnownRelease` only compares the most recent version string. Duplicate entries are possible after restarts, especially for GitHub releases where `isNewRelease` does simple string comparison.
- **Evidence:**
  ```sql
  -- migrations.go:13 — no UNIQUE constraint
  CREATE TABLE IF NOT EXISTS recon_intel (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL ...
      -- no UNIQUE(source, source_url)
  ```
- **Fix:** Add `UNIQUE(source, source_url)` to the table definition and use `INSERT OR IGNORE` / `ON CONFLICT` in the insert statement. This provides durable dedup across restarts.

### [SC-10] INFO — Subreddit list hardcoded in source

- **File:** `internal/collectors/reddit.go:54-63`
- **Source:** manual review
- **Impact:** The list of monitored subreddits is hardcoded in the Go source rather than loaded from the YAML configuration. Adding or removing subreddits requires recompiling the binary. This is a maintainability concern rather than a security vulnerability, but it means any subreddit changes require a code change and rebuild rather than a config-only deployment.
- **Evidence:**
  ```go
  // reddit.go:54-63 — hardcoded list
  subreddits: []string{
      "ClaudeAI", "LocalLLaMA", "programming",
      "AutoRepair", "MechanicAdvice",
      "mtgfinance", "magicTCG", "mtg",
  },
  ```
- **Fix:** Move the subreddit list to `forgerecon.yaml` under a `reddit:` section and load it from config.

## Positive Observations

1. **SQL fully parameterized.** All database queries use `?` placeholders — zero SQL injection risk. (Verified in db.go:135-144, db.go:79-83, db.go:107-111, db.go:160-167)
2. **HTTP client timeouts.** Both Reddit and GitHub collectors create `http.Client` with 30-second timeout. No unbounded HTTP requests.
3. **Read-only TheForge access.** The TheForge database is opened with `?mode=ro`, preventing accidental writes to the shared database.
4. **Graceful shutdown on SIGTERM/SIGINT.** Signal handling with channel close pattern ensures workers stop on service termination.
5. **WAL mode on recon DB.** `PRAGMA journal_mode=WAL` enables concurrent reads during writes.
6. **CHECK constraints.** The `recon_intel` table enforces valid `source`, `threat_level`, and `confidence` ranges at the database level.
7. **systemd security hardening.** The service file includes `NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectSystem=strict`, `ProtectHome=read-only`, and `ReadWritePaths` scoping.

## Files Reviewed

| File | Lines | Purpose |
|------|-------|---------|
| `cmd/forgerecon/main.go` | 396 | CLI entry point, scheduler workers, health check |
| `internal/config/config.go` | 88 | YAML config loading, interval getters |
| `internal/db/db.go` | 251 | Database operations (TheForge RO + Recon RW) |
| `internal/db/migrations.go` | 47 | Schema creation with CHECK constraints |
| `internal/collectors/github.go` | 428 | GitHub release/tag monitoring |
| `internal/collectors/reddit.go` | 246 | Reddit subreddit scraping |
| `internal/models/models.go` | 56 | Data structure definitions |
| `deploy/forgerecon.service` | 38 | systemd unit file |
| `forgerecon.yaml` | 27 | Runtime configuration |
| `go.mod` | 25 | Go module dependencies |

## Scanning Results

- **Semgrep:** Not available in this environment
- **Manual grep:** 6 pattern scans (secrets, SQL injection, command injection, eval/exec, path traversal, format strings)
- **Manual review:** 10 files inspected (all Go source, config, service file, module definition)

## Dependency Status

| Dependency | Version | Status |
|-----------|---------|--------|
| Go | 1.26 | CLEAN |
| gopkg.in/yaml.v3 | v3.0.1 | CLEAN |
| modernc.org/sqlite | v1.34.2 | CLEAN |
| golang.org/x/sys | v0.22.0 | CLEAN |

No known CVEs in direct or transitive dependencies as of 2026-03-31.

## Quick Win Checklist

- [x] Hardcoded secrets: **PASS** (API key loaded from env var, template placeholder in service file is empty)
- [x] SQL injection: **PASS** (all queries parameterized)
- [x] Command injection: **PASS** (no shell/exec calls)
- [x] XSS: **N/A** (health check returns JSON with Content-Type header)
- [x] Path traversal: **PASS** (file paths from config, not user input)
- [ ] Auth bypass: **FAIL** (SC-01: health check unauthenticated on all interfaces)
- [x] IDOR: **N/A** (no user-facing API beyond health check)
- [ ] Missing rate limiting: **PARTIAL** (GitHub has rate limiting, Reddit has 1s sleep, but no rate limiting on health check endpoint)

## Cross-References to Prior Reviews

| Finding | Prior Finding | Status |
|---------|--------------|--------|
| SC-01 | FR-01 HIGH (Task #1780) | Re-flag: new endpoint same pattern |
| SC-02 | GH-02 MEDIUM (Task #1778) | Re-flag: Go code has same issue |
| SC-03 | FR-04/GH-03 MEDIUM (Tasks #1780/#1778) | Re-flag: same pattern in new code |

## Risk Assessment

**Overall Risk: LOW-MEDIUM.** The ForgeRecon Go service is well-architected with strong database security (parameterized SQL, read-only TheForge, CHECK constraints) and good systemd hardening. The primary risk is the unauthenticated health check binding to all interfaces (SC-01), which extends the FR-01 pattern of zero auth on Sentinel endpoints. The GitHub URL path injection (SC-02) and unbounded error response bodies (SC-03) are inherited patterns from the earlier JS implementation. All findings are fixable with straightforward code changes.
