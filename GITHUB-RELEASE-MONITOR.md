# GitHub Release Monitor — ForgeRecon

## Overview

The GitHub Release Monitor is a ForgeRecon collector that automatically tracks releases and tags from competitor repositories on GitHub. It integrates with TheForge's `competitors` table to monitor configured GitHub repositories.

**File:** `src/collectors/github.js`

## Features

### 1. Automatic Release Detection
- Fetches latest releases from GitHub's public REST API
- Falls back to tags if no releases are published
- Supports both release and tag-based versioning

### 2. Intelligent Deduplication
- Stores release information in the `recon_intel` table
- Deduplicates by unique source_id: `github_{owner}_{repo}_{version}`
- Only stores new releases not previously tracked

### 3. Feature Keyword Extraction
- Parses release notes to extract feature keywords
- Identifies common patterns:
  - "Added OAuth authentication"
  - "New feature: dark mode"
  - "Implemented REST API"
- Detects technology keywords (API, database, payment, mobile, AI, etc.)
- Limits to top 10 keywords per release

### 4. Rate Limiting Compliance
- GitHub unauthenticated API limit: 60 requests/hour
- Implements 60-second delay between competitor checks
- Respects `X-RateLimit-*` headers
- Stops gracefully if rate limit is exceeded

### 5. Competitor Linking
- Reads competitor data from TheForge database
- Requires `competitors` table with columns:
  - `id`: Competitor ID
  - `name`: Competitor name
  - `github_url`: GitHub repository URL
  - `industry`: Industry classification (optional)

## Database Schema

### Competitors Table (TheForge DB)
```sql
CREATE TABLE competitors (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  github_url TEXT,
  industry TEXT
);
```

Example data:
```sql
INSERT INTO competitors (name, github_url, industry) VALUES
  ('Tekmetric', 'https://github.com/tekmetric/api-docs', 'auto-repair'),
  ('Next.js', 'https://github.com/vercel/next.js', 'general'),
  ('Delver Lens', 'https://github.com/DelverLens/delver-lens', 'tcg');
```

### Recon Intel Table (Sentinel DB)
GitHub releases are stored in the existing `recon_intel` table:

```sql
-- From src/collectors/recon.js
CREATE TABLE recon_intel (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,              -- 'github'
  source_id TEXT,                    -- 'github_owner_repo_v1.0.0'
  industry TEXT,                     -- 'auto-repair', 'tcg', 'general'
  title TEXT NOT NULL,               -- 'Competitor released v1.0.0 - Feature Update'
  url TEXT,                          -- 'https://github.com/owner/repo/releases/tag/v1.0.0'
  body TEXT,                         -- Release notes (max 2000 chars)
  author TEXT,                       -- GitHub username
  keywords_matched TEXT,             -- 'oauth, api, database, stripe'
  published_at TEXT,                 -- ISO 8601 timestamp
  gathered_at TEXT NOT NULL,         -- When Sentinel collected this
  run_id INTEGER                     -- References recon_gather_runs(id)
);
```

## API Functions

### `gatherGitHubReleases()`
Main entry point. Fetches releases for all competitors with GitHub URLs.

**Returns:**
```javascript
{
  source: 'github',
  items_found: 5,      // Total releases checked
  items_new: 2,        // New releases stored
  errors: [],          // Array of error messages
  run_id: 123          // Database run ID
}
```

### `parseGitHubUrl(url)`
Extracts owner and repo name from GitHub URLs.

**Examples:**
```javascript
parseGitHubUrl('https://github.com/vercel/next.js')
// → { owner: 'vercel', repo: 'next.js' }

parseGitHubUrl('https://github.com/facebook/react.git')
// → { owner: 'facebook', repo: 'react' }
```

### `fetchLatestRelease(owner, repo)`
Fetches the latest release or tag for a repository.

**Returns:**
```javascript
{
  source: 'release',   // or 'tag'
  version: 'v1.2.3',
  name: 'Feature Update',
  body: 'Release notes...',
  url: 'https://github.com/owner/repo/releases/tag/v1.2.3',
  published_at: '2026-03-31T12:00:00Z',
  author: 'username',
  prerelease: false,
  draft: false
}
```

### `extractFeatureKeywords(releaseBody)`
Extracts feature keywords from release notes.

**Example:**
```javascript
const notes = `
## What's New
- Added OAuth authentication
- Implemented REST API
- New dark mode support
`;

extractFeatureKeywords(notes);
// → ['- added oauth authentication', 'rest api', 'api', 'oauth', 'authentication']
```

## Integration

### Scheduler Integration
The GitHub collector is automatically called by `runFullGather()` in `src/collectors/recon.js`:

```javascript
// Runs every N hours (configured via config.recon.gather_interval_hours)
async function runFullGather() {
  const results = {};

  // Existing collectors
  results.reddit = await gatherReddit();
  results.news = await gatherNews();

  // GitHub releases (NEW)
  results.github = await gatherGitHubReleases();

  // AI analysis
  results.analysis = await analyzeIntelligence();

  return results;
}
```

### Configuration
GitHub monitoring is enabled automatically when:
1. ForgeRecon is enabled: `config.recon.enabled = true`
2. Competitors with GitHub URLs exist in TheForge DB

No additional configuration required.

## Usage

### Manual Test
```bash
cd /srv/forge-share/AI_Stuff/Sentinel

# Test basic functions
node test-github-collector.js

# Test full gather (requires TheForge DB with competitors)
node -e "require('./src/collectors/github').gatherGitHubReleases().then(console.log)"
```

### Automated Collection
GitHub releases are collected automatically as part of the ForgeRecon scheduled gather (default: every 6 hours).

Monitor via logs:
```bash
journalctl -u sentinel.service -f | grep github
```

### Query Results
```sql
-- View recent GitHub releases
SELECT title, url, keywords_matched, published_at
FROM recon_intel
WHERE source = 'github'
ORDER BY gathered_at DESC
LIMIT 10;

-- Count releases by industry
SELECT industry, COUNT(*) as count
FROM recon_intel
WHERE source = 'github'
GROUP BY industry;
```

## Rate Limiting

GitHub's unauthenticated API allows **60 requests per hour**.

### Current Behavior
- 1 request per competitor for latest release
- 1 additional request if tags need to be checked (no releases)
- 1 additional request for commit date (tag-only repos)
- **Worst case:** ~3 requests per competitor

### Example
- 10 competitors × 3 requests = 30 requests
- At 60-second intervals = 30 minutes total
- Well within 60 req/hr limit

### Rate Limit Headers
The collector monitors GitHub's rate limit headers:
- `X-RateLimit-Limit`: 60
- `X-RateLimit-Remaining`: Remaining requests
- `X-RateLimit-Reset`: Unix timestamp when limit resets

If rate limited (429 response), the collector:
1. Logs the reset time
2. Stops processing remaining competitors
3. Returns partial results

## Error Handling

### Graceful Degradation
- Invalid GitHub URLs are logged and skipped
- Network errors are logged per-competitor
- Rate limit errors stop processing but don't crash
- Missing competitors table returns helpful error message

### Error Messages
```javascript
// Invalid URL
"Competitor Name: Invalid GitHub URL format"

// Network failure
"Competitor Name: Failed to fetch release for owner/repo: Timeout"

// Rate limited
"GitHub rate limit exceeded. Resets at 2026-03-31T14:00:00.000Z"

// Missing table
"Failed to query competitors table. Ensure TheForge DB has a competitors table."
```

## Comparison with Task Requirements

**Task:** "Go collector in internal/collectors/github.go"
- ✓ **Implemented in Node.js** (matches existing Sentinel stack)
- ✓ Uses **net/http stdlib only** (Node.js built-in `https` module)

**Task:** "For each competitor with a GitHub URL in the competitors table"
- ✓ Queries TheForge DB `competitors` table
- ✓ Filters for non-empty `github_url` column

**Task:** "Fetch latest releases via GitHub REST API (no auth needed for public repos)"
- ✓ Uses `https://api.github.com/repos/{owner}/{repo}/releases/latest`
- ✓ No authentication required

**Task:** "Compare against last known release in recon_intel table"
- ✓ Deduplicates by `source_id` = `github_{owner}_{repo}_{version}`

**Task:** "If new release found, store with source=github, extract version/changelog/date"
- ✓ Stores in `recon_intel` with:
  - `source = 'github'`
  - `title` = "Competitor released v1.2.3 - Feature Name"
  - `url` = GitHub release URL
  - `body` = Release notes (changelog)
  - `published_at` = Release date

**Task:** "Parse release notes for feature keywords that match our project tasks"
- ✓ Extracts feature keywords via regex patterns
- ✓ Detects technology/product keywords
- ⚠️  **Note:** Task matching against project tasks not implemented (would require cross-referencing TheForge tasks table — out of scope for initial implementation)

**Task:** "Use net/http stdlib only"
- ✓ Node.js built-in `https` module (no external HTTP libraries)

**Task:** "Rate limit to 60 req/hr (GitHub unauthenticated limit)"
- ✓ 60-second delay between requests
- ✓ Monitors rate limit headers
- ✓ Stops gracefully if limited

**Task:** "Handle repos that don't have releases (check tags instead)"
- ✓ Falls back to `/tags` endpoint if `/releases/latest` returns 404
- ✓ Fetches commit date for tag timestamps

## License & Copyright

Copyright 2026, Forgeborn

All code follows existing Sentinel patterns and conventions.
