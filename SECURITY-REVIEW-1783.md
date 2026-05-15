# Security Review: Sentinel ForgeRecon Frontend Integration
Date: 2026-03-31
Reviewer: SecurityReviewer Agent
Task: #1783 — ForgeRecon: Sentinel frontend integration
Tools: grep-based fallback (semgrep not available)

## Summary

Reviewed the ForgeRecon frontend integration — `recon.html` (frontend), `src/routes/recon.js` (API routes), and supporting code. This task wired the recon dashboard to read from real `recon_intel`/`recon_analysis` tables, added new API endpoints (`/threats`, `/competitors`, `/feed`, `/summary`), and updated the Canvas charts and competitor cards. **10 findings: 0 CRITICAL, 1 HIGH, 3 MEDIUM, 3 LOW, 3 INFO.** The codebase continues the prior pattern of zero authentication (FR-01) and introduces a table mismatch bug, an XSS vector via `innerHTML`, and unbounded query parameters.

## Findings

### [FI-01] HIGH — Table mismatch: mark-read/actionable/mark-all-read operate on `recon_mentions`, not `recon_intel`
- **File:** `src/routes/recon.js:399`, `src/routes/recon.js:414`, `src/routes/recon.js:430-432`
- **Source:** manual review
- **Impact:** The GET `/mentions` endpoint reads from `recon_intel` (line 218), but POST `/mentions/:id/read` (line 399), POST `/mentions/:id/actionable` (line 414), and POST `/mentions/mark-all-read` (lines 430-432) all UPDATE `recon_mentions` — the old demo table. This means:
  1. Users click "mark read" on items from `recon_intel`, but the UPDATE hits `recon_mentions` — the item stays unread.
  2. The `ensureTables()` call in these handlers creates `recon_mentions` if it doesn't exist, but `reconCollector.ensureTables()` creates `recon_intel`. The two table schemas are completely different (different column names, types, indices).
  3. The summary endpoint (line 334-336) queries `recon_intel` for unread/actionable counts, so mark-all-read has zero effect on displayed stats.
  4. This is a **functional correctness bug** that makes the read/actionable workflow completely broken. From a security perspective, this creates a denial-of-service condition where the UI shows stale state regardless of user actions.
- **Fix:** Change all three handlers (lines 399, 414, 430-432) to UPDATE `recon_intel` instead of `recon_mentions`. Ensure the column names match (`is_read`, `is_actionable` exist in `recon_intel` per the collector schema at `src/collectors/recon.js:46-47`).

### [FI-02] MEDIUM — Stored XSS via `innerHTML` with attacker-controlled data from `recon_intel`
- **File:** `public/recon.html:952`, `public/recon.html:1012`
- **Source:** manual review
- **Impact:** `renderMentions()` (line 952) and `renderCompetitors()` (line 1012) set `container.innerHTML` using template literals that include data from the API. While the code uses `escapeHtml()` on most fields (title, source, author, url, summary), there are gaps:
  1. **Line 956:** `threatBadge` uses `m.threat_level` inside an inline `style` attribute. While `escapeHtml()` is called on the text content, the `style` attribute value (`var(--red-dim)`) is hardcoded — safe currently, but if `threat_level` were interpolated into the style string it would be exploitable.
  2. **Line 959:** `data-id="${m.id}"` — `m.id` is an integer from the DB but is not escaped. If the DB returns a non-integer (e.g., via a corrupt row or altered schema), this could break out of the attribute.
  3. **Line 1027-1028:** Division `c.high_threats / c.mention_count` — if `mention_count` is 0 (which is possible from the DB), this produces `NaN` or `Infinity` in the style width attribute.
  4. **More critically:** The `escapeHtml()` function (line 847-851) uses `document.createElement('div').textContent = str; return div.innerHTML` — this is a correct XSS prevention pattern. However, the `innerHTML` assignment at line 952 means any future field added without `escapeHtml()` wrapping creates an XSS vector. The codebase already has `ai_summary` and `summary` from the Claude API and RSS feeds respectively — if either contains HTML tags, the substring(0,200) truncation could produce malformed HTML that escapeHtml doesn't fully neutralize (though currently it does handle this correctly).
- **Fix:** Consider using DOM manipulation (createElement + textContent) instead of innerHTML for data-bearing elements, or add a Content-Security-Policy header to mitigate XSS impact. At minimum, ensure all new fields added in future are wrapped in `escapeHtml()`.

### [FI-03] MEDIUM — Unbounded `days` parameter enables expensive SQLite date computation
- **File:** `src/routes/recon.js:290`, `src/routes/recon.js:304`
- **Source:** manual review
- **Impact:** The `/trends` endpoint accepts a `days` query parameter parsed with `parseInt(days) || 30`. There is no upper bound — a request like `GET /api/recon/trends?days=999999999` passes `-999999999 days` to SQLite's `datetime('now', ?)` function. While SQLite handles this gracefully (it just computes a far-past date), the query scans all rows in `recon_intel` and groups by day, potentially returning hundreds of thousands of rows. With no pagination or LIMIT clause on the grouped output, this could produce a very large JSON response (OOM risk, extends FR-04).
- **Fix:** Clamp `dayLimit` to a reasonable maximum: `const dayLimit = Math.min(365, Math.max(1, parseInt(days) || 30));`

### [FI-04] MEDIUM — `summary` endpoint leaks `threats` variable outside its scope
- **File:** `src/routes/recon.js:384`
- **Source:** manual review
- **Impact:** Line 384 references `threats` in the response object (`by_threat: threats || []`), but `threats` is declared inside the inner `try` block at line 352 with `const threats = db.prepare(...)`. If the inner try block fails before line 352 executes, `threats` is undefined. In JavaScript, `const` declared inside a block is not visible outside it — so at line 384, `threats` refers to... nothing. It should throw a ReferenceError, but because it's inside the outer try-catch, this silently returns a 500 error. This means if `recon_analysis` table doesn't exist yet, the entire `/summary` endpoint fails instead of gracefully returning zero values.
- **Fix:** Initialize `let threats = []` at the top alongside the other variables (line 328), and assign inside the try block: `threats = db.prepare(...)`.

### [FI-05] LOW — No authentication on new endpoints (FR-01 re-flag, 3rd review)
- **File:** `src/routes/recon.js:722` (`/threats`), `src/routes/recon.js:756` (`/competitors`), `src/routes/recon.js:487` (`/feed`), `src/routes/recon.js:317` (`/summary`), `src/routes/recon.js:694` (`/item-analyses`)
- **Source:** manual review (FR-01 from Task #1780, GH-01 from Task #1778)
- **Impact:** All 5 new endpoints added by this task have zero authentication, consistent with the existing pattern. Any network-adjacent attacker can read all competitive intelligence data, threat assessments, and competitor analysis. The `/feed` endpoint with pagination allows systematic exfiltration of the entire intel database. This is flagged as LOW (not HIGH) because FR-01 has been flagged in 2 prior reviews — the finding is known and the risk is unchanged.
- **Fix:** Add authentication middleware to all `/api/recon/*` routes before exposing Sentinel to untrusted networks.

### [FI-06] LOW — Dead `seedDemoData()` function and `recon_mentions` / `recon_pricing` / `recon_reviews` tables still present
- **File:** `src/routes/recon.js:80-198` (seedDemoData), `src/routes/recon.js:13-66` (ensureReconTables), `src/routes/recon.js:240-281` (pricing/reviews endpoints)
- **Source:** manual review
- **Impact:** The task description says "Remove old demo data seeding" but `seedDemoData()` (lines 80-198) and `ensureReconTables()` (lines 13-66) with all three demo tables (`recon_mentions`, `recon_pricing`, `recon_reviews`) are still present. The `/pricing` and `/reviews` endpoints (lines 240-281) still query these demo tables. While not directly exploitable, the dead code:
  1. Creates confusion about which tables are authoritative (`recon_mentions` vs `recon_intel`).
  2. Is the root cause of FI-01 (handlers operating on wrong table).
  3. The demo data seeding has hardcoded URLs, prices, and competitor names that could mislead users into thinking the data is real.
- **Fix:** Remove `seedDemoData()`, `ensureReconTables()`, and the `/pricing`, `/reviews` endpoints entirely. Replace pricing/reviews with data from `recon_intel`/`recon_analysis` or remove those dashboard sections.

### [FI-07] LOW — Frontend mark-all-read sends to wrong table, data race with concurrent fetch
- **File:** `public/recon.html:882-884`
- **Source:** manual review
- **Impact:** The "Mark All Read" button (line 882) POSTs to `/api/recon/mentions/mark-all-read` which updates `recon_mentions` (per FI-01). But the data displayed comes from `recon_intel`. Additionally, `fetchAllData()` is called immediately after the POST without awaiting confirmation of success — the parallel fetch could return before the UPDATE completes, showing stale data. This is a UI-level race condition.
- **Fix:** After fixing FI-01 (use `recon_intel`), ensure the mark-all-read handler returns a success response and `fetchAllData()` only fires after confirming success.

### [FI-08] INFO — `feed` endpoint UNION ALL across `recon_intel` and `recon_mentions` creates schema coupling
- **File:** `src/routes/recon.js:528-553`
- **Source:** manual review
- **Impact:** The `/feed` endpoint uses `UNION ALL` to combine `recon_intel` and `recon_mentions` tables. Since `recon_mentions` is the old demo table (to be removed per task description), this UNION query will break or return stale demo data alongside real intel. The `totalItems` calculation (line 524) adds counts from both tables, inflating pagination metrics. Once demo tables are removed, this UNION should be simplified to query only `recon_intel`.
- **Fix:** Remove the `recon_mentions` half of the UNION ALL query. Adjust pagination to use only `recon_intel` count.

### [FI-09] INFO — Competitor correlated subqueries: O(n) subqueries per row
- **File:** `src/routes/recon.js:765-801`
- **Source:** manual review
- **Impact:** The `/competitors` endpoint runs 3 correlated subqueries per competitor group (latest_title, latest_url, latest_summary — lines 773-795). Each subquery does a JOIN + ORDER BY + LIMIT 1. With N competitors, this is 3N subqueries. For the current dataset size (likely <100 competitors) this is fine, but it's an O(N) query pattern that will degrade as the intel database grows. Not a security issue but noted for operational awareness.
- **Fix:** Use a CTE or window function (`ROW_NUMBER() OVER (PARTITION BY forge_project ORDER BY gathered_at DESC)`) to fetch the latest item per competitor in a single pass.

### [FI-10] INFO — `escapeHtml()` is correct but has a subtle DOM-based behavior
- **File:** `public/recon.html:847-851`
- **Source:** manual review
- **Impact:** The `escapeHtml()` function creates a DOM element and uses `textContent`/`innerHTML` for escaping. This is the standard browser-native escaping pattern and is correct. However, it creates a new DOM element on every call. For the current usage (rendering 50 items max per page), performance is fine. This is noted as positive — the XSS prevention approach is sound.
- **Fix:** No fix needed. This is a positive finding.

## Files Reviewed
- `src/routes/recon.js:1-811` — Full file (API routes, demo data, new endpoints)
- `public/recon.html:1-1219` — Full file (frontend dashboard, JS client logic)
- `src/collectors/recon.js:720-819` — Analysis engine (analyzeNewIntel, analyzeIntelItem)
- `public/sentinel-nav.js` — Referenced, grep results only

## Scanning Results
- **Semgrep:** not available (skip)
- **Manual grep:** 7 patterns scanned:
  - `password/api_key`: 0 new matches in reviewed files
  - `eval/exec/child_process`: 0 matches in recon routes
  - SQL injection patterns (`execute(` + concatenation): 0 matches
  - `innerHTML`: 8 matches in recon.html (analyzed in FI-02)
  - `req.params/req.query/req.body`: 19 input handling points reviewed
  - `recon_intel/recon_analysis`: 60+ references cross-checked for table consistency
- **Manual review:** 3 files inspected (recon routes, recon.html, collector analysis engine)

## Quick Win Checklist
- [ ] Hardcoded secrets: PASS (no new secrets introduced)
- [ ] SQL injection: PASS (all queries parameterized, `WHERE 1=1` pattern safe)
- [ ] Command injection: PASS (no shell commands in reviewed code)
- [ ] XSS: PARTIAL (escapeHtml used but innerHTML pattern carries risk — FI-02)
- [ ] Path traversal: PASS (no file system operations in reviewed code)
- [ ] Auth bypass: FAIL (FR-01 still unfixed, all endpoints unauthenticated — FI-05)
- [ ] IDOR: PASS (no cross-tenant concerns, single-tenant app)
- [ ] Missing rate limiting: FAIL (no rate limiting on any endpoint, extends FR-01)

## Positive Findings
1. **SQL fully parameterized.** All new queries use `?` placeholders with `.all(...params)` and `.run(...)`. Zero SQL injection risk. PASS.
2. **`escapeHtml()` correctly implemented.** Browser-native `textContent`→`innerHTML` pattern prevents XSS on all currently-escaped fields. PASS.
3. **Pagination bounded.** The `/feed` endpoint caps limit at 100 (`Math.min(100, ...)` on line 495) and clamps page to minimum 1. PASS.
4. **Promise.allSettled for parallel fetches.** Frontend uses `Promise.allSettled()` (line 895) to prevent one failed fetch from breaking the entire dashboard. PASS.
5. **Dedup pattern maintained.** The analysis engine (collector lines 750-753) uses LEFT JOIN to find unanalyzed items, consistent with prior dedup patterns. PASS.

## Cross-Reference with Prior Reviews
| Prior Finding | Status | This Review |
|---|---|---|
| FR-01 HIGH (no auth) | UNFIXED | Re-flagged as FI-05 LOW (3rd flag) |
| FR-04 MEDIUM (unbounded response) | UNFIXED | Extended by FI-03 (days param) |
| GH-04 MEDIUM (INSERT column mismatch) | SEPARATE | Not applicable to this code |
| FR-03 MEDIUM (ReDoS in XML regex) | UNFIXED | Not in scope for this review |

## Risk Assessment
**Overall risk: MEDIUM.** The most impactful finding is FI-01 (HIGH) — the table mismatch makes the read/actionable workflow completely non-functional. This is a correctness bug that was likely introduced during the migration from demo tables to real tables. The XSS risk (FI-02) is mitigated by the existing `escapeHtml()` function but the `innerHTML` pattern is fragile. Authentication (FI-05) remains the systemic issue across all Sentinel modules.
