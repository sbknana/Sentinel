# Security Review: ForgeRecon GitHub Release Monitor Collector
Date: 2026-03-31
Reviewer: SecurityReviewer Agent
Task: #1778
Tools: grep-based scanning (semgrep not available)

## Scope

Two implementations of the GitHub release monitor collector:
1. **Sentinel JS** — `src/collectors/github.js` (Node.js, better-sqlite3, integrated into Sentinel)
2. **ForgeRecon Go** — `internal/collectors/github.go` (Go, modernc.org/sqlite, standalone service)

Both fetch GitHub releases/tags for competitors in TheForge DB and store intelligence results.

## Summary

10 findings: **0 Critical, 1 High, 3 Medium, 3 Low, 3 Info**. The collector code is generally well-written — SQL is fully parameterized in both implementations, URL path components are encoded (JS) or come from DB data only (Go), and rate limiting is implemented. The HIGH finding is an inherited systemic issue (no authentication on Sentinel endpoints, which includes the gather trigger). The medium findings cover SSRF via DB-controlled URLs, unbounded response body accumulation, and the INSERT parameter mismatch bug in the JS version.

## Findings

### [GH-01] HIGH — No authentication on GitHub gather trigger (inherits FR-01)

- **File:** `src/collectors/recon.js:654` (runFullGather), `src/collectors/github.js:252` (gatherGitHubReleases)
- **Source:** manual review / prior finding FR-01
- **Impact:** The `gatherGitHubReleases()` function is invoked via `runFullGather()` which is triggered by the Sentinel scheduler and exposed through unauthenticated HTTP endpoints. Any network-adjacent attacker can trigger GitHub API calls on demand, consuming the 60 req/hr unauthenticated rate limit (denial of service to the collector), and can read gathered intelligence from the recon_intel table via other unauthenticated endpoints.
- **Fix:** Implement authentication on all Sentinel endpoints (FR-01 from Task #1780, still unfixed). At minimum, add an API key check on gather trigger routes.

### [GH-02] MEDIUM — SSRF via DB-controlled GitHub URLs (JS)

- **File:** `src/collectors/github.js:97-108` (parseGitHubUrl), `src/collectors/github.js:122` (fetchLatestRelease)
- **Source:** manual review
- **Impact:** The `parseGitHubUrl` regex `/github\.com[\/:]([^\/]+)\/([^\/\.]+)/` extracts owner/repo from DB-stored `github_url` values. The extracted owner/repo are then URL-encoded and used to construct `api.github.com` paths. While this limits SSRF to github.com API calls only (the hostname is hardcoded), a malicious DB entry could craft paths to access any public GitHub repo, including private-looking repos if the URL includes auth tokens in other fields. More critically, the Go version at `github.go:200` uses `fmt.Sprintf` with unescaped owner/repo directly into the URL string without `url.PathEscape()`, allowing path traversal within the GitHub API.
- **Fix:** (JS) Already uses `encodeURIComponent` — low residual risk. (Go) Use `url.PathEscape(owner)` and `url.PathEscape(repo)` in `fetchReleases` (line 200) and `fetchTags` (line 237) instead of raw string interpolation. Also validate that owner/repo contain only `[a-zA-Z0-9._-]` characters.

### [GH-03] MEDIUM — Unbounded response body accumulation (JS)

- **File:** `src/collectors/github.js:48-53` (githubApiGet)
- **Source:** manual review / extends FR-04
- **Impact:** The `githubApiGet` function accumulates the entire response body into a string (`data += chunk`) with no size limit. A malicious or compromised GitHub API response (or MITM if TLS is stripped) could send a multi-gigabyte response, causing OOM. The GitHub releases API can return large payloads with many releases, each containing potentially large `body` fields (release notes).
- **Fix:** Add a maximum response size check (e.g., 5MB) and abort the request if exceeded: `if (data.length > 5 * 1024 * 1024) { req.destroy(); reject(new Error('Response too large')); }`. The Go version correctly uses `json.NewDecoder(resp.Body).Decode()` which streams, though it also has unbounded `io.ReadAll` on error paths (lines 223, 254).

### [GH-04] MEDIUM — INSERT parameter order mismatch (JS, potential data corruption)

- **File:** `src/collectors/github.js:293-366` (insertIntel.run)
- **Source:** manual review
- **Impact:** The prepared statement column list at line 293 is: `source, source_id, industry, title, url, body, author, keywords_matched, published_at, run_id` (10 columns). But the `insertIntel.run()` call at line 356 passes parameters in order: `sourceId, industry, title, release.url, release.body.slice(0,2000), release.author, keywords.join(', '), publishedAt, runId` — only **9 parameters** for 10 placeholders. The first column `source` is missing entirely. This means `sourceId` (e.g., `github_owner_repo_v1.0.0`) gets stored in the `source` column instead of `'github'`, and every subsequent column shifts left by one, with `runId` landing in `published_at` and `run_id` getting NULL. **Every GitHub release insert is silently storing corrupted data.**
- **Fix:** Add `'github'` as the first parameter: `insertIntel.run('github', sourceId, industry, title, ...)`

### [GH-05] LOW — Go URL construction without path escaping

- **File:** `/srv/forge-share/AI_Stuff/ForgeRecon/internal/collectors/github.go:200`, `:237`, `:166`
- **Source:** manual review
- **Impact:** `fmt.Sprintf("https://api.github.com/repos/%s/%s/releases", owner, repo)` injects owner/repo from DB without URL path escaping. If a competitor's domain field contains characters like `../` or URL-encoded sequences, the resulting URL could hit unintended GitHub API endpoints. The `extractGitHubRepo` function at line 132 does basic path splitting but no character validation. Low severity because GitHub's API would likely reject malformed paths, but defense-in-depth requires escaping.
- **Fix:** Use `url.PathEscape(owner)` and `url.PathEscape(repo)`.

### [GH-06] LOW — Tag SHA slice panic risk (Go)

- **File:** `/srv/forge-share/AI_Stuff/ForgeRecon/internal/collectors/github.go:165`
- **Source:** manual review
- **Impact:** `tag.Commit.SHA[:7]` will panic with `runtime error: slice bounds out of range` if the SHA string is shorter than 7 characters. The GitHub API should always return a 40-character SHA, but a malformed response or future API change could cause a crash. Since this runs in a goroutine within `githubWorker`, the panic would crash the entire ForgeRecon process.
- **Fix:** Guard with: `sha := tag.Commit.SHA; if len(sha) > 7 { sha = sha[:7] }`.

### [GH-07] LOW — Rate limiting only counts per-competitor, not per-request (JS)

- **File:** `src/collectors/github.js:371-376`
- **Source:** manual review
- **Impact:** The JS rate limiter uses `totalFound < competitors.length` as the condition to wait. But each competitor can trigger up to 3 API requests (releases, tags fallback, commit date for tag). With 20 competitors, the collector makes up to 60 requests but only rate-limits between competitors, not between individual requests. This can exceed GitHub's 60 req/hr unauthenticated limit and trigger 429 responses. The Go version is better — it calls `rateLimitWait()` once per competitor but also makes multiple requests per competitor without intermediate rate limiting.
- **Fix:** Track actual HTTP request count (not competitor count) and apply rate limiting per request. Add rate limit tracking inside `githubApiGet` itself.

### [GH-08] INFO — Go `io.ReadAll` on error responses unbounded

- **File:** `/srv/forge-share/AI_Stuff/ForgeRecon/internal/collectors/github.go:223`, `:254`
- **Source:** manual review
- **Impact:** On non-200 responses, the Go code does `io.ReadAll(resp.Body)` to include the error body in the error message. This reads the entire response into memory with no size limit. A malicious/compromised response could cause OOM. Low practical risk since it only happens on error paths from api.github.com.
- **Fix:** Use `io.LimitReader(resp.Body, 1024)` to cap error body reads.

### [GH-09] INFO — TheForge DB path hardcoded as fallback (JS)

- **File:** `src/collectors/github.js:25`
- **Source:** manual review
- **Impact:** `config.theforge_db_path || '/srv/forge-share/AI_Stuff/TheForge/theforge.db'` hardcodes the absolute path as a fallback. This is an operational concern — if the config is misconfigured, the collector silently falls back to a potentially stale or wrong DB instead of failing loudly. The Go version requires explicit config and fails on missing path.
- **Fix:** Remove the fallback — require `theforge_db_path` in config and fail if not set.

### [GH-10] INFO — Concurrent duplicate release detection gap

- **File:** `src/collectors/github.js:327-334` (JS), `/srv/forge-share/AI_Stuff/ForgeRecon/internal/collectors/github.go:172-176` (Go)
- **Source:** manual review
- **Impact:** (JS) The dedup check `SELECT id FROM recon_intel WHERE source = 'github' AND source_id = ?` followed by INSERT is a classic TOCTOU race. If two gather runs execute concurrently (e.g., manual trigger + scheduled run), both could pass the check and insert the same release. The `recon_intel` table has no UNIQUE constraint on `(source, source_id)`. (Go) Similar issue — `getLastKnownRelease` fetches recent intel but `InsertReconIntel` has no uniqueness check.
- **Fix:** Add `UNIQUE(source, source_id)` constraint to `recon_intel` table, or use `INSERT ... ON CONFLICT DO NOTHING`.

## Positive Observations

1. **SQL fully parameterized** — Both JS and Go use parameterized queries throughout. No SQL injection vectors found.
2. **URL encoding on API paths (JS)** — `encodeURIComponent` used for owner/repo in API paths (lines 122, 155, 167).
3. **HTTP timeout configured** — JS: 15s timeout. Go: 30s timeout via `http.Client`.
4. **TheForge opened read-only** — Both implementations open TheForge DB as read-only (JS: `{ readonly: true }`, Go: `mode=ro`).
5. **Draft releases filtered** — Go version skips draft releases (line 181).
6. **Release body truncated** — JS truncates to 2000 chars before storage (line 361).
7. **Graceful shutdown** — Go version uses signal handling with stop channel.

## Files Reviewed

- `/srv/forge-share/AI_Stuff/Sentinel/src/collectors/github.js` (416 lines — full)
- `/srv/forge-share/AI_Stuff/ForgeRecon/internal/collectors/github.go` (428 lines — full)
- `/srv/forge-share/AI_Stuff/ForgeRecon/internal/db/db.go` (201 lines — full)
- `/srv/forge-share/AI_Stuff/ForgeRecon/internal/db/migrations.go` (47 lines — full)
- `/srv/forge-share/AI_Stuff/ForgeRecon/internal/models/models.go` (56 lines — full)
- `/srv/forge-share/AI_Stuff/ForgeRecon/internal/config/config.go` (88 lines — full)
- `/srv/forge-share/AI_Stuff/ForgeRecon/cmd/forgerecon/main.go` (228 lines — full)
- `/srv/forge-share/AI_Stuff/ForgeRecon/go.mod` (25 lines — full)
- `/srv/forge-share/AI_Stuff/ForgeRecon/forgerecon.yaml` (27 lines — full)
- `/srv/forge-share/AI_Stuff/Sentinel/src/collectors/recon.js` (lines 1-70, 650-694)
- `/srv/forge-share/AI_Stuff/Sentinel/src/collectors/index.js` (22 lines — full)
- `/srv/forge-share/AI_Stuff/Sentinel/test-github-collector.js` (50 lines — full)

## Scanning Results

- **Semgrep:** Not available in this environment
- **Manual grep:** eval/exec/child_process: 0 matches. SQL injection patterns: 0 matches. Hardcoded secrets: 0 matches.
- **Manual review:** 12 files inspected across both Sentinel (JS) and ForgeRecon (Go) codebases

## Dependency Analysis

### ForgeRecon Go (`go.mod`)
- **Go 1.26** — Current, clean.
- **modernc.org/sqlite v1.34.2** — Pure-Go SQLite. No known CVEs at this version.
- **gopkg.in/yaml.v3 v3.0.1** — Clean (past CVE-2022-28948).
- **All transitive deps** — No known vulnerabilities.

### Sentinel JS (inherits parent)
- **better-sqlite3** — Inherits Sentinel dependency. Check parent `npm audit`.
- **Express 4.21.0** — Known vulnerable transitive deps (path-to-regexp HIGH ReDoS, qs LOW) per prior review.

## Quick Win Checklist

- [x] Hardcoded secrets: **PASS** — API keys from env vars only
- [x] SQL injection: **PASS** — All queries parameterized
- [ ] Command injection: **N/A** — No shell execution
- [ ] XSS: **N/A** — No HTML rendering
- [x] Path traversal: **PASS** — No file system paths from user input
- [ ] Auth bypass: **FAIL** — GH-01: No authentication on gather endpoints (FR-01 re-flag)
- [ ] IDOR: **N/A** — No user-facing resource access
- [ ] Missing rate limiting: **PARTIAL** — Rate limiting exists but undercounts (GH-07)

## Risk Assessment

**Overall risk: LOW-MEDIUM.** The collector code is competently written with good defensive practices (parameterized SQL, URL encoding, timeouts, read-only DB). The highest-risk item is the inherited lack of authentication (GH-01/FR-01) which is a systemic Sentinel issue. The INSERT parameter mismatch (GH-04) is a functional bug causing silent data corruption that should be fixed immediately. The Go implementation is cleaner architecturally but needs URL path escaping and the SHA bounds check.
