# Security Review: Sentinel — ForgeRecon RSS/News Aggregator Collector
Date: 2026-03-31
Reviewer: SecurityReviewer Agent
Task: #1780 (project_id: 26)
Tools: grep-based scanning (semgrep not available in this environment)

## Summary

Security review of the ForgeRecon RSS/news aggregator collector (`src/collectors/recon.js`) and its API route layer (`src/routes/recon.js`). Found **10 findings (0 Critical, 1 High, 3 Medium, 3 Low, 3 Info)**. The primary concern is the complete absence of authentication on all API endpoints, including the `/api/recon/gather` endpoint that triggers outbound HTTP requests (SSRF potential) and the `/api/recon/analyze` endpoint that invokes the Anthropic API using a server-side API key.

## Findings

### [FR-01] HIGH — No authentication on any Sentinel endpoint including gather/analyze triggers

- **File:** `src/server.js:28-39`
- **Source:** manual review
- **Impact:** Any network-accessible client can trigger intelligence gathering (`POST /api/recon/gather`), which makes outbound HTTP requests to Reddit, Hacker News Algolia, and user-configured RSS feeds using the server's IP. Any client can trigger AI analysis (`POST /api/recon/analyze`), consuming the ANTHROPIC_API_KEY budget. Any client can read all gathered intelligence, competitive pricing data, and AI summaries. Combined: unauthenticated SSRF trigger + API cost exhaustion + competitive intelligence exfiltration.
- **Evidence:** `server.js` mounts all route handlers with zero middleware. No auth check exists anywhere in the codebase (grep for `auth|middleware|session|login|token|bearer` returns zero auth-related hits outside data field names).
- **Fix:** Add authentication middleware (API key, session, or IP allowlist) to all `/api/recon/*` endpoints. At minimum, restrict `POST /gather` and `POST /analyze` to localhost or authenticated users.

### [FR-02] MEDIUM — SSRF via config-controlled RSS feed URLs with no URL validation

- **File:** `src/collectors/recon.js:342-346` (fetchNewsFeed), `src/collectors/recon.js:454` (feed iteration)
- **Source:** manual review
- **Impact:** RSS feed URLs from `config.json` (`recon.news.rss_feeds` array) are fetched without any validation against internal/private IP ranges. If an attacker can modify config.json (file-level access or via a config API if one exists), they can point feeds at `http://169.254.169.254/latest/meta-data/` (cloud metadata), `http://localhost:3000/api/...` (internal APIs), or other internal services. The `httpGet` function at line 85 follows whatever URL is given, and line 344 only upgrades `http://` to `https://` — it does not validate the hostname.
- **Evidence:** `fetchNewsFeed(feedUrl)` at line 342 accepts any URL. `httpGet(url)` at line 85 creates an HTTPS request to whatever hostname is provided. No blocklist for private IP ranges (10.x, 172.16-31.x, 192.168.x, 127.x, 169.254.x, fd00::/8).
- **Fix:** Validate all outbound URLs against a private-IP blocklist before making HTTP requests. Resolve hostnames and check the resolved IP is not in RFC 1918/link-local/loopback ranges.

### [FR-03] MEDIUM — ReDoS risk in XML parsing regex

- **File:** `src/collectors/recon.js:308` (getTag inner function), `src/collectors/recon.js:325` (Atom getTag)
- **Source:** manual review
- **Impact:** The `getTag` function constructs a regex dynamically: `new RegExp('<${tag}[^>]*>(?:<!\[CDATA\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>', 'i')`. The `([\\s\\S]*?)` with the optional `(?:\\]\\]>)?` creates a pattern where on malformed XML (e.g., an opening CDATA but no closing bracket), the regex engine may backtrack extensively. Additionally, `tag` comes from hardcoded strings so there's no injection risk there, but the overall pattern applied to large malicious XML payloads from external RSS feeds (attacker-controlled content) could cause CPU exhaustion.
- **Evidence:** The HTML strip regex at line 314 `/<[^>]+>/g` is safe (non-backtracking), but the CDATA regex is the concern. A 500KB feed body with pathological CDATA fragments could stall the event loop.
- **Fix:** Use a streaming XML parser or add a response body size limit to `httpGet`. Alternatively, limit RSS response size to a reasonable maximum (e.g., 1MB) and add a regex timeout or pre-strip CDATA before tag extraction.

### [FR-04] MEDIUM — Unbounded response body accumulation in httpGet/httpPost

- **File:** `src/collectors/recon.js:101-102` (httpGet data accumulation), `src/collectors/recon.js:142-143` (httpPost)
- **Source:** manual review
- **Impact:** `httpGet` accumulates the entire HTTP response body as a string in memory with `data += chunk` (line 102) with no size limit. A malicious or misconfigured RSS feed could return a multi-gigabyte response, causing OOM on the Sentinel process. The 15-second timeout at line 98 limits time but not data volume — a fast server could push hundreds of MB within the timeout.
- **Evidence:** No `maxContentLength`, no check on `res.headers['content-length']`, no incremental size tracking on the `data` variable.
- **Fix:** Add a response body size limit (e.g., 2MB). Track accumulated size in the `data` handler and destroy the request if it exceeds the limit:
```js
let size = 0;
res.on('data', (chunk) => {
  size += chunk.length;
  if (size > MAX_RESPONSE_SIZE) { req.destroy(); reject(new Error('Response too large')); return; }
  data += chunk;
});
```

### [FR-05] LOW — Weak deduplication for RSS items uses truncated base64 of URL

- **File:** `src/collectors/recon.js:468`
- **Source:** manual review
- **Impact:** RSS feed items are deduplicated by `Buffer.from(item.url || item.title).toString('base64').slice(0, 40)`. Base64-encoding a URL and truncating to 40 chars creates collision risk: two different URLs that share a common prefix (up to ~30 decoded bytes) would produce the same `source_id`, causing one to be silently dropped. For example, `https://example.com/article/12345` and `https://example.com/article/12346` would produce identical 40-char base64 prefixes.
- **Evidence:** `const sourceId = Buffer.from(item.url || item.title).toString('base64').slice(0, 40);` — base64 encoding of 30 bytes = 40 chars, so any URL sharing the first 30 bytes produces a collision.
- **Fix:** Use a proper hash function for deduplication: `crypto.createHash('sha256').update(item.url || item.title).digest('hex').slice(0, 40)`. SHA-256 prefix collision at 40 hex chars (160 bits) is astronomically unlikely.

### [FR-06] LOW — Atom feed author extraction logic bug

- **File:** `src/collectors/recon.js:334`
- **Source:** manual review
- **Impact:** For Atom feeds, the author extraction is: `author: getTag('author') ? getTag('name') : ''`. This calls `getTag('author')` as a truthiness check, then calls `getTag('name')` to extract the actual value. But `getTag('name')` searches for a `<name>` tag anywhere in the `<entry>` block, not specifically inside the `<author>` element. If the entry has a `<name>` tag outside of `<author>` (some Atom feeds have `<name>` inside `<category>` or other elements), the wrong value is extracted. Additionally, `getTag` is called twice for 'author' — once to check existence, once discarded.
- **Evidence:** Line 334: `author: getTag('author') ? getTag('name') : ''` — `getTag('author')` returns the inner text of `<author>`, which in proper Atom is itself an element containing `<name>`. The regex would return the raw inner XML of `<author>` (including `<name>...</name>`), which is truthy. Then `getTag('name')` grabs the first `<name>` in the entire entry block.
- **Fix:** Extract author name from within the author element specifically, or parse the inner content of the `<author>` tag to find the `<name>` child.

### [FR-07] LOW — parseInt without radix on user-controlled query parameters

- **File:** `src/routes/recon.js:221,284,462,597`
- **Source:** manual grep
- **Impact:** Multiple `parseInt(req.query.limit)` and `parseInt(req.query.days)` calls lack the radix parameter. While this is defensively handled by the `|| defaultValue` fallback, `parseInt` without radix can produce unexpected results for inputs starting with `0x` (hex) or `0` (octal in old engines). In practice, modern V8 defaults to base 10, making this a code quality concern rather than an active exploit.
- **Evidence:** Lines 221, 284, 462, 597 all use `parseInt(value) || default` without radix 10.
- **Fix:** Always pass radix 10: `parseInt(value, 10) || default`.

### [FR-08] INFO — npm audit: 2 vulnerabilities (1 high, 1 low)

- **File:** `package.json` (dependencies)
- **Source:** `npm audit`
- **Impact:** `path-to-regexp` (transitive via Express) has a HIGH severity ReDoS vulnerability (GHSA-37ch-88jc-xwx2) — an attacker could craft route parameters to cause CPU exhaustion. `qs` (transitive via Express) has a LOW severity arrayLimit bypass (GHSA-w7fw-mjwx-w883). Both are fixable via `npm audit fix`.
- **Evidence:** `npm audit` output shows 2 vulnerabilities. Express 4.21.0 pulls vulnerable transitive deps.
- **Fix:** Run `npm audit fix`. The path-to-regexp ReDoS is particularly relevant since all route parameters are exposed without authentication.

### [FR-09] INFO — No security headers on Express responses

- **File:** `src/server.js:22-26`
- **Source:** manual review
- **Impact:** The Express app has no security headers configured. No `Strict-Transport-Security`, no `X-Content-Type-Options`, no `X-Frame-Options`, no `Content-Security-Policy`. The static file serving at line 26 serves the public directory without any CSP. If the dashboard renders user-controlled content (e.g., RSS feed titles in the UI), stored XSS is possible without CSP protection.
- **Evidence:** `server.js` middleware section only has `express.json()` and `express.static()`. No helmet, no manual security headers.
- **Fix:** Add security headers middleware. Use `helmet` package or manually set headers:
```js
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'self'");
  next();
});
```

### [FR-10] INFO — RSS/Atom feed content stored without sanitization (stored XSS vector)

- **File:** `src/collectors/recon.js:314,332-333` (HTML strip), `src/routes/recon.js:224` (JSON response)
- **Source:** manual review
- **Impact:** RSS feed descriptions are partially sanitized by `.replace(/<[^>]+>/g, '')` (line 314) to strip HTML tags, but this regex-based strip is incomplete — it doesn't handle unclosed tags, HTML entities, or edge cases like `<img src=x onerror=alert(1)` where the regex removes the tag but the `onerror` attribute content persists. The title, author, and URL fields from RSS feeds are stored completely unsanitized. If the Sentinel dashboard renders these fields without output escaping (e.g., via `innerHTML`), stored XSS is possible.
- **Evidence:** `item.title` at lines 311, 329 is stored raw. `item.url` is stored raw. `item.author` is stored raw. Only `description` gets the incomplete regex strip.
- **Fix:** Sanitize all external text content before storage or ensure the frontend renders all feed data as text content (not innerHTML). For defense-in-depth, sanitize server-side using a proper HTML sanitizer like DOMPurify (with jsdom) or escape HTML entities on storage.

## Files Reviewed

- `src/collectors/recon.js` (693 lines — full read)
- `src/routes/recon.js` (641 lines — full read)
- `src/server.js` (94 lines — full read)
- `src/config.js` (36 lines — full read)
- `src/ssh.js` (94 lines — full read)
- `src/routes/forge.js:300-339` (partial — agent endpoint)
- `package.json` (25 lines — full read)

## Scanning Results

- Semgrep: not available in this environment
- Manual grep: 6 pattern scans (command injection, hardcoded secrets, SQL injection, path traversal, eval/exec, auth checks)
- npm audit: 2 vulnerabilities (1 HIGH path-to-regexp ReDoS, 1 LOW qs arrayLimit)
- Manual review: 7 files inspected

## Positive Observations

1. **SQL is fully parameterized** — all `db.prepare()` calls use `?` placeholders, zero string interpolation in SQL. PASS.
2. **Reddit subreddit names are URL-encoded** — `encodeURIComponent(subreddit)` at line 190 prevents URL injection. PASS.
3. **HN keywords are URL-encoded** — `encodeURIComponent(keyword)` at line 359. PASS.
4. **Graceful shutdown** — proper SIGTERM/SIGINT handling in server.js. PASS.
5. **Rate limiting between external requests** — polite delays (500ms–1500ms) between API calls. PASS.
6. **Body size truncation** — `.slice(0, 2000)` on post bodies and descriptions limits stored content size. PASS.
7. **HTTP timeout** — 15s on GET, 60s on POST prevents indefinite hangs. PASS.
8. **Deduplication exists** — source_id-based dedup prevents duplicate storage (though the hash is weak, FR-05).
9. **LIMIT on all queries** — all SELECT queries have `LIMIT ?` clauses, preventing unbounded result sets. PASS.

## Quick Win Checklist

- [ ] Hardcoded secrets: **PASS** (API key from env var, not hardcoded)
- [ ] SQL injection: **PASS** (all parameterized)
- [ ] Command injection: **PASS** (no user input reaches exec)
- [ ] XSS: **FAIL** (FR-10 — unsanitized feed content stored)
- [ ] Path traversal: **PASS** (no user-controlled file paths)
- [ ] Auth bypass: **FAIL** (FR-01 — no auth exists at all)
- [ ] IDOR: **PASS** (no multi-tenant scoping needed — single-instance tool)
- [ ] Missing rate limiting: **FAIL** (FR-01 — unauthenticated gather/analyze endpoints)
- [ ] SSRF: **FAIL** (FR-02 — config-controlled URLs with no private-IP blocklist)
- [ ] ReDoS: **FAIL** (FR-03 — XML regex + FR-08 — path-to-regexp dep)

## Risk Assessment

**Overall Risk: MEDIUM.** The most impactful finding is FR-01 (no authentication). If Sentinel is only bound to localhost or a trusted private network, the risk drops to LOW. However, if exposed to any untrusted network, unauthenticated access to gather triggers, AI analysis (API cost), and competitive intelligence data represents a significant exposure. The SSRF risk (FR-02) is mitigated by config requiring file-level access, but the lack of auth on `/api/recon/gather` means anyone who can reach the server can trigger outbound requests. Run `npm audit fix` to resolve the path-to-regexp ReDoS immediately.
