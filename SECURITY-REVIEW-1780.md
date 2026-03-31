# Security Review: ForgeRecon — RSS/News Aggregator Collector (Go Codebase)
Date: 2026-03-31
Reviewer: SecurityReviewer Agent
Task: #1780 (project_id: 26)
Repo: /srv/forge-share/AI_Stuff/ForgeRecon/
Tools: grep-based scanning (semgrep not available in this environment)

## Summary

Security review of the ForgeRecon Go-based competitive intelligence collector. The codebase includes Reddit scraping (`internal/collectors/reddit.go`), GitHub release monitoring (`internal/collectors/github.go`), database layer (`internal/db/`), configuration (`internal/config/config.go`), and daemon entry point (`cmd/forgerecon/main.go`). Found **10 findings (0 Critical, 1 High, 3 Medium, 3 Low, 3 Info)**. The primary concern is the unauthenticated health check endpoint that binds to all interfaces, and SSRF-adjacent issues with competitor URLs from the database being used unvalidated in outbound HTTP requests.

## Findings

### [FR-01] HIGH — Health check HTTP server binds to all interfaces with no authentication

- **File:** `cmd/forgerecon/main.go:288` (`http.ListenAndServe(addr, nil)`)
- **Source:** manual review
- **Impact:** The health check endpoint binds to `:<port>` (all interfaces) with zero authentication. While `/health` itself is low-risk, `http.DefaultServeMux` is used (via `http.HandleFunc`), which means any other code that registers handlers on `DefaultServeMux` (including Go's built-in `pprof` if imported anywhere) would also be exposed. More critically, this server has **no timeouts** — no `ReadTimeout`, `WriteTimeout`, or `IdleTimeout` — making it vulnerable to Slowloris-style denial of service attacks. An attacker can open connections and hold them indefinitely, exhausting file descriptors (even with the 65536 limit in the systemd service file).
- **Evidence:** `main.go:288`: `http.ListenAndServe(addr, nil)` — uses `DefaultServeMux`, no timeouts. The systemd service file binds to port 3003 with no firewall rules visible. `http.HandleFunc("/health", ...)` at line 277.
- **Fix:** Use `http.Server` with explicit timeouts and a dedicated `ServeMux`:
```go
mux := http.NewServeMux()
mux.HandleFunc("/health", healthHandler)
srv := &http.Server{
    Addr:         addr,
    Handler:      mux,
    ReadTimeout:  5 * time.Second,
    WriteTimeout: 5 * time.Second,
    IdleTimeout:  30 * time.Second,
}
```
Bind to `127.0.0.1:<port>` if external access is not required.

### [FR-02] MEDIUM — GitHub API URL constructed with unescaped owner/repo from database

- **File:** `internal/collectors/github.go:200,237`
- **Source:** manual review
- **Impact:** `fetchReleases` and `fetchTags` construct API URLs via `fmt.Sprintf("https://api.github.com/repos/%s/%s/releases", owner, repo)`. The `owner` and `repo` values come from `extractGitHubRepo()` which splits the URL path — they are not URL-encoded. If a competitor's domain field in TheForge contains a crafted path (e.g., `github.com/owner/repo%2F..%2F..%2Forgs%2Fvictim`), the resulting URL could target an unintended API endpoint. While `url.Parse()` in `extractGitHubRepo` does decode percent-encoding, the split on `/` happens *after* parsing, so a `%2F` in the original URL would survive as a `/` in the path parts, causing `parts[1]` to be just `repo` (the `%2F` becomes a real slash creating extra path segments). However, an attacker controlling the `competitors` table in TheForge could inject arbitrary GitHub API paths.
- **Evidence:** `github.go:200`: `url := fmt.Sprintf("https://api.github.com/repos/%s/%s/releases", owner, repo)` — no `url.PathEscape()` on owner/repo. `github.go:132`: `parts := strings.Split(strings.Trim(parsed.Path, "/"), "/")` — splits decoded path.
- **Fix:** Apply `url.PathEscape()` to both `owner` and `repo` before constructing API URLs, or validate that they match `^[a-zA-Z0-9._-]+$`.

### [FR-03] MEDIUM — Unbounded HTTP response body consumption in all collectors

- **File:** `internal/collectors/github.go:223-224,254-255`, `internal/collectors/reddit.go:133-134`
- **Source:** manual review
- **Impact:** Error paths use `io.ReadAll(resp.Body)` to read error response bodies with no size limit. A malicious or compromised upstream (GitHub API, Reddit API) could return a multi-gigabyte error response body, causing OOM. The JSON decoding paths (`json.NewDecoder(resp.Body).Decode(...)`) are also unbounded — a malicious response with a massive JSON payload will be fully loaded into memory. The 30-second timeout on the HTTP client limits time but not data volume.
- **Evidence:** `github.go:223`: `body, _ := io.ReadAll(resp.Body)` — no limit. `github.go:254`: same pattern. `reddit.go:133`: `body, _ := io.ReadAll(resp.Body)` — same. `json.NewDecoder` at `reddit.go:138`, `github.go:228`, `github.go:259` — all unbounded.
- **Fix:** Use `io.LimitReader(resp.Body, maxSize)` before `io.ReadAll` calls and wrap `resp.Body` with `io.LimitReader` before passing to `json.NewDecoder`:
```go
limitedBody := io.LimitReader(resp.Body, 10*1024*1024) // 10MB max
if err := json.NewDecoder(limitedBody).Decode(&result); err != nil { ... }
```

### [FR-04] MEDIUM — In-memory seenPostIDs map grows unboundedly across daemon lifecycle

- **File:** `internal/collectors/reddit.go:47,67,179`
- **Source:** manual review
- **Impact:** `RedditCollector.seenPostIDs` is a `map[string]bool` that grows with every Reddit post stored. In `serveCommand()` (daemon mode), the same `RedditCollector` instance is reused across all runs (created once at `main.go:303`). Over weeks/months of operation, this map will accumulate every post ID ever seen, consuming increasing memory. With 8 subreddits × 100 posts × runs every 2 hours, this grows by ~2.3K entries/day, ~850K entries/year. Each entry is ~50 bytes (string + bool + map overhead) = ~40MB/year. Not critical, but a slow leak that will eventually degrade performance.
- **Evidence:** `reddit.go:67`: `seenPostIDs: make(map[string]bool)` — never pruned. `reddit.go:179`: `rc.seenPostIDs[postData.ID] = true` — only ever adds, never removes.
- **Fix:** Implement a bounded cache (LRU or time-based eviction). Since dedup also happens in the database via INSERT (the schema has no UNIQUE constraint on source_url, but duplicate inserts would create duplicate records), the in-memory dedup is the only layer. Add a max capacity or periodic pruning:
```go
if len(rc.seenPostIDs) > 50000 {
    rc.seenPostIDs = make(map[string]bool)
}
```

### [FR-05] LOW — Tag SHA truncation in GitHub tag-to-release conversion may panic

- **File:** `internal/collectors/github.go:165`
- **Source:** manual review
- **Impact:** `tag.Commit.SHA[:7]` will panic with an index-out-of-range if the SHA field is empty or shorter than 7 characters. The GitHub Tags API should always return a full 40-character SHA, but defensive code should handle edge cases (e.g., API response truncation, future API changes).
- **Evidence:** `github.go:165`: `Body: fmt.Sprintf("Tag %s (commit: %s)", tag.Name, tag.Commit.SHA[:7])` — no length check.
- **Fix:** Add a bounds check: `sha := tag.Commit.SHA; if len(sha) > 7 { sha = sha[:7] }`.

### [FR-06] LOW — isNewRelease uses naive string comparison for version detection

- **File:** `internal/collectors/github.go:290-298`
- **Source:** manual review
- **Impact:** `isNewRelease` compares the current release's `TagName` against the last known tag name with simple string equality (`release.TagName != lastKnown`). This means: (1) if releases are returned out of order, the "first different" one is treated as new even if it's older; (2) all releases whose tag differs from `lastKnown` are treated as new, not just those published after. The `getLastKnownRelease` function at line 267 fetches 100 recent items to find the last known version, which is a reasonable approach, but the comparison logic means multiple older releases will be re-stored as "new" on each run until the database is populated.
- **Evidence:** `github.go:297`: `return release.TagName != lastKnown` — no date comparison, no semantic version comparison.
- **Fix:** Compare `PublishedAt` timestamps or use the `created_at` from the database to skip releases older than the last known one.

### [FR-07] LOW — Systemd service file has empty ANTHROPIC_API_KEY placeholder

- **File:** `deploy/forgerecon.service:14`
- **Source:** manual review
- **Impact:** `Environment="ANTHROPIC_API_KEY="` sets the key to an empty string. The code at `config.go:62-63` checks `os.Getenv("ANTHROPIC_API_KEY")` and returns an error if empty, so AI analysis will always be skipped with this default. This is a deployment footgun — the service file template should either use `EnvironmentFile=` pointing to a secrets file, or include a clear comment that the value must be filled in. Committing even an empty key pattern to git normalizes the practice of putting secrets in service files.
- **Evidence:** `forgerecon.service:14`: `Environment="ANTHROPIC_API_KEY="` — empty value committed to git.
- **Fix:** Replace with `EnvironmentFile=/etc/forgerecon/env` and document that the env file should contain `ANTHROPIC_API_KEY=sk-...`. Remove the `Environment=` line from the committed service file.

### [FR-08] INFO — No deduplication constraint on recon_intel table

- **File:** `internal/db/migrations.go:13-27`
- **Source:** manual review
- **Impact:** The `recon_intel` table has no UNIQUE constraint on `(source, source_url)` or any other dedup key. While the Reddit collector uses an in-memory `seenPostIDs` map, this only deduplicates within a single daemon process lifetime (resets on restart). The GitHub collector uses `isNewRelease` logic that compares against the last 100 records, but concurrent runs or restarts could produce duplicate entries. The RSS collector (when implemented) would need its own dedup.
- **Evidence:** `migrations.go:13-27`: CREATE TABLE has no UNIQUE constraints beyond the `id` primary key.
- **Fix:** Add `UNIQUE(source, source_url)` or a separate dedup column with a unique index. Use `INSERT OR IGNORE` or `ON CONFLICT` to handle duplicates gracefully.

### [FR-09] INFO — Go 1.26 and all dependencies appear clean

- **File:** `go.mod`
- **Source:** manual review
- **Impact:** Go 1.26 is current. `modernc.org/sqlite v1.34.2` is a pure-Go SQLite implementation with no known CVEs. `gopkg.in/yaml.v3 v3.0.1` is past the CVE-2022-28948 fix. All indirect dependencies are at reasonable versions. No `govulncheck` available to confirm, but manual review shows no known vulnerable versions.
- **Evidence:** `go.mod`: Go 1.26, modernc.org/sqlite v1.34.2, gopkg.in/yaml.v3 v3.0.1. All indirect deps are transitive from these two.
- **Fix:** None required. Periodically run `govulncheck` when available.

### [FR-10] INFO — Database file stored in world-readable path with no encryption

- **File:** `forgerecon.yaml:8`, `deploy/forgerecon.service:30`
- **Source:** manual review
- **Impact:** The ForgeRecon SQLite database is at `/srv/forge-share/AI_Stuff/ForgeRecon/data/forgerecon.db`. The systemd service grants `ReadWritePaths` to this directory. The parent path `/srv/forge-share` suggests a shared filesystem. If other users or services on the same system can access this path, they can read all gathered competitive intelligence data. The TheForge database at `/srv/forge-share/AI_Stuff/TheForge/theforge.db` is opened read-only, but its contents (competitors, projects) are accessible to anyone who can read the file.
- **Evidence:** `forgerecon.yaml:5`: `theforge_db: "/srv/forge-share/AI_Stuff/TheForge/theforge.db"`. `forgerecon.yaml:8`: `recon_db: "/srv/forge-share/AI_Stuff/ForgeRecon/data/forgerecon.db"`. Both on a shared filesystem.
- **Fix:** Ensure directory permissions are `0750` or stricter. Consider using `0600` for the database files. If the shared filesystem is intentionally shared, document the access model.

## Files Reviewed

- `cmd/forgerecon/main.go` (396 lines — full read)
- `internal/collectors/reddit.go` (246 lines — full read)
- `internal/collectors/github.go` (428 lines — full read)
- `internal/config/config.go` (88 lines — full read)
- `internal/db/db.go` (251 lines — full read)
- `internal/db/migrations.go` (47 lines — full read)
- `internal/models/models.go` (56 lines — full read)
- `forgerecon.yaml` (27 lines — full read)
- `deploy/forgerecon.service` (38 lines — full read)
- `go.mod` (25 lines — full read)

## Scanning Results

- Semgrep: not available in this environment (no pip/pip3)
- govulncheck: not available in this environment
- Manual grep: pattern scans for hardcoded secrets, SQL injection, command injection, eval/exec, path traversal
- Manual review: 10 files inspected (entire Go codebase)

## Positive Observations

1. **SQL is fully parameterized** — all `db.Exec()` and `db.Query()` calls use `?` placeholders, zero string interpolation in SQL. PASS.
2. **TheForge database opened read-only** — `sql.Open("sqlite", fmt.Sprintf("file:%s?mode=ro", ...))` at `db.go:24` prevents accidental writes. PASS.
3. **DB CHECK constraints** — `recon_intel` has CHECK constraints on `source` (enum), `threat_level` (enum), and `confidence` (range 0.0-1.0). PASS.
4. **Proper resource cleanup** — `defer rows.Close()`, `defer resp.Body.Close()`, `defer database.Close()` throughout. PASS.
5. **HTTP client timeouts** — all HTTP clients have 30s timeouts (`reddit.go:64-66`, `github.go:53`). PASS.
6. **Graceful shutdown** — SIGINT/SIGTERM handling with `stopChan` propagation to all workers. PASS.
7. **Rate limiting** — Reddit collector sleeps 1s between subreddits; GitHub collector implements 60 req/hr rate limiting. PASS.
8. **Systemd security hardening** — `NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=strict`, `ProtectHome=read-only`, `ReadWritePaths` scoping. PASS.
9. **WAL mode enabled** — `PRAGMA journal_mode=WAL` for concurrent read performance. PASS.
10. **Proper error propagation** — errors wrapped with `fmt.Errorf("context: %w", err)` throughout. PASS.

## Quick Win Checklist

- [x] Hardcoded secrets: **PASS** (API key from env var, not hardcoded)
- [x] SQL injection: **PASS** (all parameterized)
- [x] Command injection: **PASS** (no shell exec anywhere)
- [x] XSS: **N/A** (no web UI served by this binary; health check returns JSON)
- [x] Path traversal: **PASS** (config paths are from YAML config file, not user input)
- [ ] Auth bypass: **FAIL** (FR-01 — health check on all interfaces, no auth)
- [x] IDOR: **N/A** (single-tenant local tool)
- [ ] SSRF-adjacent: **FAIL** (FR-02 — unescaped owner/repo in GitHub API URLs)
- [ ] DoS: **FAIL** (FR-01 — no HTTP server timeouts; FR-03 — unbounded response bodies)
- [x] ReDoS: **PASS** (no regex used; XML parsing via encoding/xml stdlib, not regex)

## Risk Assessment

**Overall Risk: LOW-MEDIUM.** This is a well-structured Go service with strong positive security patterns (parameterized SQL, read-only DB access, systemd hardening, proper timeouts on HTTP clients). The most impactful finding is FR-01 (health check server without timeouts on all interfaces), which could be used for Slowloris DoS. FR-02 and FR-03 are defense-in-depth concerns — they require either database compromise or upstream API compromise to exploit. The RSS collector is marked as "not yet implemented" (placeholder in `main.go:252`), so no RSS-specific findings apply yet. The systemd hardening (`ProtectSystem=strict`, `NoNewPrivileges`) significantly reduces post-exploitation impact. Run `govulncheck` when available to confirm dependency safety.
