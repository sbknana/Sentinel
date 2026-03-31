// Copyright 2026, Forgeborn
const https = require('https');
const { getDb } = require('../db');
const config = require('../config');
const Database = require('better-sqlite3');

// ============================================================
// ForgeRecon GitHub Release Monitor
// Tracks competitor releases from GitHub public repos
// ============================================================

const USER_AGENT = 'ForgeRecon/1.0 (Sentinel Intelligence Gathering)';
const GITHUB_API_BASE = 'https://api.github.com';
const RATE_LIMIT_DELAY_MS = 60000; // 60 seconds between requests (60 req/hr)

// ============================================================
// TheForge DB Connection
// ============================================================

let theforgeDb;

function getTheForgeDb() {
  if (theforgeDb) return theforgeDb;

  const theforgeDbPath = config.theforge_db_path || '/srv/forge-share/AI_Stuff/TheForge/theforge.db';
  theforgeDb = new Database(theforgeDbPath, { readonly: true });
  return theforgeDb;
}

// ============================================================
// HTTP Helper for GitHub API
// ============================================================

function githubApiGet(path) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.github.com',
      path: path,
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'application/vnd.github.v3+json',
      },
      timeout: 15000,
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            const parsed = JSON.parse(data);
            resolve({
              status: res.statusCode,
              data: parsed,
              rateLimit: {
                limit: res.headers['x-ratelimit-limit'],
                remaining: res.headers['x-ratelimit-remaining'],
                reset: res.headers['x-ratelimit-reset']
              }
            });
          } catch (err) {
            reject(new Error(`Failed to parse GitHub API response: ${err.message}`));
          }
        } else if (res.statusCode === 429) {
          const resetTime = res.headers['x-ratelimit-reset'];
          reject(new Error(`GitHub rate limit exceeded. Resets at ${new Date(resetTime * 1000).toISOString()}`));
        } else if (res.statusCode === 404) {
          resolve({ status: 404, data: null, rateLimit: {} });
        } else {
          reject(new Error(`GitHub API returned ${res.statusCode}: ${data.slice(0, 200)}`));
        }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Timeout fetching from GitHub API'));
    });

    req.on('error', reject);
    req.end();
  });
}

// ============================================================
// GitHub URL Parser
// ============================================================

/**
 * Parse GitHub URL to extract owner and repo name
 * Supports: https://github.com/owner/repo, https://github.com/owner/repo.git
 * @param {string} url - GitHub repository URL
 * @returns {{ owner: string, repo: string } | null}
 */
function parseGitHubUrl(url) {
  if (!url || typeof url !== 'string') return null;

  // Match github.com URLs
  const match = url.match(/github\.com[\/:]([^\/]+)\/([^\/\.]+)/);
  if (!match) return null;

  const owner = match[1];
  const repo = match[2].replace(/\.git$/, ''); // Remove .git suffix if present

  return { owner, repo };
}

// ============================================================
// Fetch Latest Release from GitHub
// ============================================================

/**
 * Fetch the latest release for a repository
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @returns {Promise<Object|null>}
 */
async function fetchLatestRelease(owner, repo) {
  try {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;
    const response = await githubApiGet(path);

    if (response.status === 404) {
      // No releases found, try tags instead
      return await fetchLatestTag(owner, repo);
    }

    const release = response.data;
    return {
      source: 'release',
      version: release.tag_name,
      name: release.name || release.tag_name,
      body: release.body || '',
      url: release.html_url,
      published_at: release.published_at,
      author: release.author?.login || null,
      prerelease: release.prerelease || false,
      draft: release.draft || false,
    };
  } catch (err) {
    throw new Error(`Failed to fetch release for ${owner}/${repo}: ${err.message}`);
  }
}

/**
 * Fetch the latest tag if no releases exist
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @returns {Promise<Object|null>}
 */
async function fetchLatestTag(owner, repo) {
  try {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tags?per_page=1`;
    const response = await githubApiGet(path);

    if (!response.data || response.data.length === 0) {
      return null; // No tags found
    }

    const tag = response.data[0];

    // Try to get commit date for the tag
    let published_at = null;
    try {
      const commitPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${tag.commit.sha}`;
      const commitResponse = await githubApiGet(commitPath);
      published_at = commitResponse.data?.commit?.author?.date || null;
    } catch {
      // Ignore commit fetch errors, continue without date
    }

    return {
      source: 'tag',
      version: tag.name,
      name: tag.name,
      body: '',
      url: `https://github.com/${owner}/${repo}/releases/tag/${tag.name}`,
      published_at: published_at,
      author: null,
      prerelease: false,
      draft: false,
    };
  } catch (err) {
    throw new Error(`Failed to fetch tags for ${owner}/${repo}: ${err.message}`);
  }
}

// ============================================================
// Feature Keyword Extraction
// ============================================================

/**
 * Extract feature keywords from release notes
 * Compares against active tasks in TheForge projects
 * @param {string} releaseBody - Release notes text
 * @returns {string[]}
 */
function extractFeatureKeywords(releaseBody) {
  if (!releaseBody) return [];

  const lowerBody = releaseBody.toLowerCase();
  const keywords = [];

  // Common feature indicators
  const featurePatterns = [
    /(?:add|added|new|introduce|support for)\s+([a-z0-9\s-]{3,40}?)(?:\n|$|[.!,;])/gi,
    /(?:implement|implementation of)\s+([a-z0-9\s-]{3,40}?)(?:\n|$|[.!,;])/gi,
    /(?:feature|enhancement):\s*([a-z0-9\s-]{3,40}?)(?:\n|$|[.!,;])/gi,
  ];

  for (const pattern of featurePatterns) {
    let match;
    while ((match = pattern.exec(lowerBody)) !== null) {
      const feature = match[1].trim();
      if (feature.length >= 3 && feature.length <= 40 && !keywords.includes(feature)) {
        keywords.push(feature);
      }
    }
  }

  // Technology/product keywords
  const techKeywords = [
    'api', 'oauth', 'authentication', 'authorization', 'database', 'cache',
    'redis', 'postgresql', 'mysql', 'sqlite', 'graphql', 'rest api',
    'websocket', 'real-time', 'notification', 'email', 'sms', 'payment',
    'stripe', 'square', 'analytics', 'dashboard', 'reporting', 'export',
    'import', 'csv', 'pdf', 'mobile', 'ios', 'android', 'responsive',
    'dark mode', 'theme', 'localization', 'i18n', 'search', 'filter',
    'pagination', 'sorting', 'chat', 'messaging', 'integration', 'webhook',
    'ai', 'machine learning', 'automation', 'workflow', 'scheduling',
  ];

  for (const keyword of techKeywords) {
    if (lowerBody.includes(keyword) && !keywords.includes(keyword)) {
      keywords.push(keyword);
    }
  }

  return keywords.slice(0, 10); // Limit to 10 keywords
}

// ============================================================
// Main Gather Function
// ============================================================

/**
 * Gather GitHub releases for all competitors with GitHub URLs
 * @returns {Promise<Object>}
 */
async function gatherGitHubReleases() {
  // Ensure recon_intel table exists (from recon.js)
  const db = getDb();
  const theforge = getTheForgeDb();

  console.log('[github] Starting GitHub release monitor...');

  // Fetch competitors from TheForge DB
  let competitors;
  try {
    competitors = theforge.prepare(`
      SELECT id, name, github_url, industry
      FROM competitors
      WHERE github_url IS NOT NULL AND github_url != ''
    `).all();
  } catch (err) {
    console.error('[github] Failed to query competitors table:', err.message);
    return {
      error: 'Failed to query competitors table. Ensure TheForge DB has a competitors table.',
      items_found: 0,
      items_new: 0
    };
  }

  if (competitors.length === 0) {
    console.log('[github] No competitors with GitHub URLs found');
    return { items_found: 0, items_new: 0, error: 'No competitors with GitHub URLs' };
  }

  console.log(`[github] Found ${competitors.length} competitors with GitHub URLs`);

  // Start a gather run
  const run = db.prepare(
    "INSERT INTO recon_gather_runs (source, status) VALUES ('github', 'running')"
  ).run();
  const runId = Number(run.lastInsertRowid);

  let totalFound = 0;
  let totalNew = 0;
  const errors = [];

  const insertIntel = db.prepare(`
    INSERT INTO recon_intel (
      source, source_id, industry, title, url, body,
      author, keywords_matched, published_at, run_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Process each competitor
  for (const competitor of competitors) {
    const parsed = parseGitHubUrl(competitor.github_url);

    if (!parsed) {
      errors.push(`${competitor.name}: Invalid GitHub URL format`);
      console.warn(`[github] Skipping ${competitor.name}: invalid URL ${competitor.github_url}`);
      continue;
    }

    const { owner, repo } = parsed;

    try {
      console.log(`[github] Checking ${owner}/${repo} for ${competitor.name}...`);

      // Fetch latest release or tag
      const release = await fetchLatestRelease(owner, repo);

      if (!release) {
        console.log(`[github] No releases or tags found for ${owner}/${repo}`);
        continue;
      }

      totalFound++;

      // Check if this release is already stored
      const sourceId = `github_${owner}_${repo}_${release.version}`;
      const existing = db.prepare(
        "SELECT id FROM recon_intel WHERE source = 'github' AND source_id = ?"
      ).get(sourceId);

      if (existing) {
        console.log(`[github] ${owner}/${repo} ${release.version} already tracked`);
        continue;
      }

      // Extract feature keywords
      const keywords = extractFeatureKeywords(release.body);

      // Determine industry (use competitor industry or detect from release notes)
      const industry = competitor.industry || 'general';

      // Format published date
      let publishedAt = null;
      if (release.published_at) {
        try {
          publishedAt = new Date(release.published_at).toISOString().replace('T', ' ').slice(0, 19);
        } catch {
          publishedAt = null;
        }
      }

      // Construct title
      const title = `${competitor.name} released ${release.version}${release.name && release.name !== release.version ? ` - ${release.name}` : ''}`;

      // Store the release
      insertIntel.run(
        sourceId,
        industry,
        title,
        release.url,
        release.body.slice(0, 2000),
        release.author,
        keywords.join(', '),
        publishedAt,
        runId
      );

      totalNew++;
      console.log(`[github] ✓ New release: ${competitor.name} ${release.version}`);

      // Rate limiting: wait 60 seconds between requests
      // (GitHub unauthenticated limit is 60 req/hr)
      if (totalFound < competitors.length) {
        console.log(`[github] Rate limiting: waiting ${RATE_LIMIT_DELAY_MS / 1000}s...`);
        await new Promise((r) => setTimeout(r, RATE_LIMIT_DELAY_MS));
      }
    } catch (err) {
      errors.push(`${competitor.name}: ${err.message}`);
      console.error(`[github] Error processing ${competitor.name}:`, err.message);

      // If rate limited, stop processing
      if (err.message.includes('rate limit')) {
        console.error('[github] Rate limit exceeded, stopping gather');
        break;
      }
    }
  }

  // Update run record
  const status = errors.length === competitors.length ? 'failed' : errors.length > 0 ? 'partial' : 'success';
  db.prepare(
    "UPDATE recon_gather_runs SET finished_at = datetime('now'), items_found = ?, items_new = ?, status = ?, error = ? WHERE id = ?"
  ).run(totalFound, totalNew, status, errors.length > 0 ? errors.join('; ') : null, runId);

  console.log(`[github] GitHub gather complete: ${totalFound} releases found, ${totalNew} new, ${errors.length} errors`);

  return {
    source: 'github',
    items_found: totalFound,
    items_new: totalNew,
    errors,
    run_id: runId
  };
}

// ============================================================
// Exports
// ============================================================

module.exports = {
  gatherGitHubReleases,
  parseGitHubUrl,
  fetchLatestRelease,
  extractFeatureKeywords,
};
