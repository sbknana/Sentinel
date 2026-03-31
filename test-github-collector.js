#!/usr/bin/env node
// Copyright 2026, Forgeborn
// Manual test script for GitHub release collector

const { parseGitHubUrl, extractFeatureKeywords } = require('./src/collectors/github');

console.log('Testing GitHub collector functions...\n');

// Test 1: parseGitHubUrl
console.log('=== Test 1: parseGitHubUrl ===');
const testUrls = [
  'https://github.com/owner/repo',
  'https://github.com/owner/repo.git',
  'https://github.com/facebook/react',
  'https://example.com/not-github',
  null,
  '',
];

testUrls.forEach((url) => {
  const result = parseGitHubUrl(url);
  console.log(`  ${url} → ${result ? `${result.owner}/${result.repo}` : 'null'}`);
});

// Test 2: extractFeatureKeywords
console.log('\n=== Test 2: extractFeatureKeywords ===');
const testReleaseNotes = `
## What's New

- Added OAuth authentication support
- Implemented new REST API endpoints
- New feature: dark mode for dashboard
- Support for PostgreSQL database connections
- Enhanced real-time notifications via websocket
- Added Stripe payment integration
- CSV export functionality

## Bug Fixes

- Fixed authentication issues
- Improved performance
`;

const keywords = extractFeatureKeywords(testReleaseNotes);
console.log('  Extracted keywords:', keywords);

console.log('\n✓ Basic function tests complete');
console.log('\nTo test full gather (requires TheForge DB with competitors table):');
console.log('  node -e "require(\'./src/collectors/github\').gatherGitHubReleases().then(console.log)"');
