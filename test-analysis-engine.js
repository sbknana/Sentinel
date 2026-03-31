// Copyright 2026, Forgeborn
// Test script for ForgeRecon per-item analysis engine

const { analyzeNewIntel, ensureTables } = require('./src/collectors/recon');
const { getDb } = require('./src/db');

async function testAnalysisEngine() {
  console.log('[test] Testing ForgeRecon per-item analysis engine...\n');

  // Ensure tables exist
  ensureTables();
  const db = getDb();

  // Check if ANTHROPIC_API_KEY is set
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('[test] ERROR: ANTHROPIC_API_KEY not set. Cannot test analysis engine.');
    process.exit(1);
  }

  // Check for unanalyzed intel items
  const unanalyzedCount = db.prepare(`
    SELECT COUNT(*) as c FROM recon_intel ri
    LEFT JOIN recon_analysis ra ON ri.id = ra.intel_id
    WHERE ra.id IS NULL
  `).get().c;

  console.log(`[test] Found ${unanalyzedCount} unanalyzed intel items`);

  if (unanalyzedCount === 0) {
    console.log('[test] No unanalyzed items. Test complete (nothing to analyze).');
    return;
  }

  // Run analysis on first 3 items
  console.log('[test] Analyzing first 3 unanalyzed items with Claude Haiku...\n');

  const result = await analyzeNewIntel({ limit: 3, sinceLastRun: false });

  console.log('\n[test] Analysis Result:');
  console.log(`  Items analyzed: ${result.items_analyzed}`);
  console.log(`  Items failed: ${result.items_failed}`);

  if (result.results && result.results.length > 0) {
    console.log('\n[test] Sample Results:');
    for (const r of result.results) {
      console.log(`  - [${r.threat_level.toUpperCase()}] ${r.title}`);
      console.log(`    Action: ${r.suggested_action}`);
    }
  }

  // Query the recon_analysis table
  const analyses = db.prepare(`
    SELECT ra.*, ri.title
    FROM recon_analysis ra
    JOIN recon_intel ri ON ra.intel_id = ri.id
    ORDER BY ra.analyzed_at DESC
    LIMIT 5
  `).all();

  console.log(`\n[test] Total analyses in database: ${analyses.length}`);
  if (analyses.length > 0) {
    console.log('\n[test] Recent Analyses:');
    for (const a of analyses) {
      console.log(`  [${a.threat_level}] ${a.title.slice(0, 60)}...`);
      console.log(`    Summary: ${a.summary?.slice(0, 100) || 'N/A'}...`);
      console.log(`    Action: ${a.suggested_action || 'monitor'}`);
      if (a.forge_project) {
        console.log(`    TheForge Mapping: ${a.forge_project}`);
      }
      console.log('');
    }
  }

  console.log('[test] Test complete!');
}

// Run test
testAnalysisEngine().catch((err) => {
  console.error('[test] Test failed:', err.message);
  process.exit(1);
});
