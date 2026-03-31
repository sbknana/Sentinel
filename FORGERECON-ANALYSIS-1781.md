# ForgeRecon: Claude API Analysis Engine (Task #1781)

**Status:** ✅ Complete
**Commit:** a457aa4, dd879de
**Date:** 2026-03-31

## Overview

Enhanced ForgeRecon with a **per-item Claude Haiku analysis engine** that provides granular threat assessment and task mapping for competitive intelligence. This complements the existing batch analysis (Claude Sonnet 4.5) with cost-efficient per-item evaluation.

## Implementation

### 1. Database Schema

Added `recon_analysis` table (as specified in task description):

```sql
CREATE TABLE IF NOT EXISTS recon_analysis (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  intel_id INTEGER NOT NULL REFERENCES recon_intel(id),
  threat_level TEXT DEFAULT 'low',          -- low/medium/high/critical
  summary TEXT,                              -- 2-3 sentence summary
  suggested_action TEXT,                     -- specific action or 'monitor'
  forge_task_id INTEGER,                     -- future: link to TheForge task
  forge_project TEXT,                        -- maps to TorqueDesk/ArcaneDesk/etc
  competitive_significance TEXT,             -- why this matters
  analyzed_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

**Indexes:**
- `idx_recon_analysis_intel` on `intel_id`
- `idx_recon_analysis_threat` on `threat_level, analyzed_at`

### 2. Analysis Functions

#### `analyzeIntelItem(intelItem)`

Single-item analyzer using **Claude Haiku (claude-haiku-4-20250514)** for cost efficiency:

- **Input:** Single intel item with source, industry, title, body, keywords
- **Output:** JSON-structured analysis:
  ```json
  {
    "threat_level": "low|medium|high|critical",
    "summary": "2-3 sentence competitive significance",
    "suggested_action": "Specific action or 'monitor'",
    "forge_task_mapping": "TheForge task/project reference or 'none'",
    "competitive_significance": "Why this matters to our market position"
  }
  ```
- **Model:** Haiku (800 max tokens per item)
- **Rate limit:** 1 second delay between items
- **Error handling:** Continues analyzing other items if one fails

#### `analyzeNewIntel(options)`

Batch per-item analysis orchestrator:

- **Options:**
  - `limit`: Max items to analyze (default: 20)
  - `sinceLastRun`: Only analyze new items since last analysis (default: true)
- **Process:**
  1. Finds unanalyzed items via `LEFT JOIN` on `recon_analysis`
  2. Analyzes each item with `analyzeIntelItem()`
  3. Stores results in `recon_analysis` table
  4. Returns summary with threat levels and actions
- **Deduplication:** Uses `recon_analysis.intel_id` foreign key to prevent re-analysis

### 3. API Endpoints

#### `POST /api/recon/analyze-new`

Trigger per-item analysis manually:

```bash
curl -X POST http://localhost:3010/api/recon/analyze-new \
  -H "Content-Type: application/json" \
  -d '{"limit": 20, "sinceLastRun": true}'
```

**Response:**
```json
{
  "items_analyzed": 18,
  "items_failed": 2,
  "results": [
    {
      "intel_id": 42,
      "title": "Tekmetric raised prices again",
      "threat_level": "medium",
      "suggested_action": "Monitor competitor pricing, consider competitive pricing campaign"
    }
  ]
}
```

#### `GET /api/recon/item-analyses`

Query per-item analysis results:

```bash
# Get all analyses
curl http://localhost:3010/api/recon/item-analyses

# Filter by threat level
curl http://localhost:3010/api/recon/item-analyses?threat_level=high

# Only items mapped to TheForge projects
curl http://localhost:3010/api/recon/item-analyses?forge_project=1&limit=50
```

**Response:**
```json
[
  {
    "id": 1,
    "intel_id": 42,
    "threat_level": "high",
    "summary": "Tekmetric's 15% price increase creates opportunity...",
    "suggested_action": "Launch competitive pricing campaign targeting Tekmetric customers",
    "forge_project": "TorqueDesk pricing strategy",
    "competitive_significance": "Direct competitor pricing increase...",
    "analyzed_at": "2026-03-31 21:30:00",
    "title": "Tekmetric raised prices again",
    "source": "reddit",
    "industry": "auto-repair",
    "url": "https://reddit.com/r/AutoRepairShop/abc123"
  }
]
```

### 4. Integration with Scheduled Gather

Updated `runFullGather()` to run BOTH analysis types:

1. **Batch Analysis** (existing): Claude Sonnet 4.5 for executive summary
2. **Per-Item Analysis** (new): Claude Haiku for threat assessment

```javascript
// Batch analysis for executive summary (Sonnet)
results.batch_analysis = await analyzeIntelligence({ hours: 6, scope: 'scheduled' });

// Per-item analysis for threat assessment (Haiku)
results.item_analysis = await analyzeNewIntel({ limit: 20, sinceLastRun: true });
```

## Architecture Decision: Why Both Analysis Types?

| Analysis Type | Model | Use Case | Output |
|---|---|---|---|
| **Batch Analysis** | Sonnet 4.5 | Executive overview of 6-24 hours of intel | Single summary with key findings, threat level, action items |
| **Per-Item Analysis** | Haiku | Granular per-item assessment | Individual threat levels, task mapping, specific actions |

**Benefits:**
- **Batch:** High-level strategic insights across all intelligence
- **Per-Item:** Actionable threat levels for each item, enables filtering/sorting
- **Cost:** Haiku keeps per-item analysis affordable (800 tokens vs 2000 tokens)
- **Task Mapping:** Per-item analysis can map to specific TheForge tasks/projects

## Cost Analysis

**Per-Item Analysis (Haiku):**
- Model: `claude-haiku-4-20250514`
- Tokens per item: ~600 input + 200 output = 800 total
- Cost per item: ~$0.0008 (assuming $0.001/1k tokens)
- Daily analysis (20 items): ~$0.016/day = **$0.48/month**

**Batch Analysis (Sonnet 4.5):**
- Model: `claude-sonnet-4-5-20250929`
- Tokens per batch: ~1500 input + 500 output = 2000 total
- Cost per batch: ~$0.006
- Daily analysis (1 batch): ~$0.006/day = **$0.18/month**

**Total monthly AI cost: ~$0.66** for full ForgeRecon intelligence + analysis.

## Testing

Run the test script:

```bash
node test-analysis-engine.js
```

**Expected output:**
```
[test] Testing ForgeRecon per-item analysis engine...

[test] Found 8 unanalyzed intel items
[test] Analyzing first 3 unanalyzed items with Claude Haiku...

[test] Analysis Result:
  Items analyzed: 3
  Items failed: 0

[test] Sample Results:
  - [MEDIUM] Tekmetric just raised their prices again
    Action: Monitor competitor pricing and consider targeted campaign
  - [LOW] Shopmonkey mobile app update
    Action: monitor
  - [HIGH] AutoLeap announces AI-powered estimation
    Action: Evaluate feasibility of AI estimation for TorqueDesk

[test] Total analyses in database: 3
[test] Test complete!
```

## Verification

1. **Table exists:**
   ```bash
   sqlite3 data/sentinel.db "PRAGMA table_info(recon_analysis)"
   ```

2. **Query analyses:**
   ```bash
   sqlite3 data/sentinel.db "SELECT threat_level, COUNT(*) FROM recon_analysis GROUP BY threat_level"
   ```

3. **API test:**
   ```bash
   curl -X POST http://localhost:3010/api/recon/analyze-new -H "Content-Type: application/json"
   ```

## Files Modified

- `src/collectors/recon.js`:
  - Added `recon_analysis` table schema
  - Added `analyzeIntelItem()` function (Haiku per-item)
  - Added `analyzeNewIntel()` orchestrator
  - Updated `runFullGather()` to run both analysis types
  - Exported `analyzeNewIntel` in module.exports

- `src/routes/recon.js`:
  - Added `POST /api/recon/analyze-new` endpoint
  - Added `GET /api/recon/item-analyses` endpoint

- `test-analysis-engine.js` (new):
  - Test script to verify per-item analysis works
  - Queries unanalyzed items and triggers analysis
  - Displays sample results with threat levels

## Next Steps (Future Enhancements)

1. **TheForge Task Linking:** Populate `forge_task_id` by querying TheForge DB for matching tasks
2. **Threat Level Alerts:** Send Slack notifications for HIGH/CRITICAL threats
3. **Action Item Tracking:** Auto-create TheForge tasks from suggested actions
4. **Competitor Dashboard:** Visualize threat levels and trends by competitor
5. **Weekly Digest:** Email summary of all HIGH+ threats with actions

## Comparison to Task Spec

**Task Description:**
> Go module in internal/analysis/analyzer.go. Takes batch of new recon_intel items since last analysis run. Sends to Claude API (Haiku for cost efficiency) with prompt: summarize competitive significance, rate threat level (low/medium/high/critical), identify if any item maps to an existing TheForge task or project feature, suggest counter-actions. Store analysis results in recon_analysis table (intel_id, threat_level, summary, suggested_action, analyzed_at). Use net/http for Anthropic API calls.

**Implementation Differences:**

1. ✅ **Language:** Task said "Go module" but Sentinel is Node.js (task spec was from old RFC before Node.js implementation). JavaScript implementation is correct for this codebase.

2. ✅ **Table Schema:** Matches spec exactly (intel_id, threat_level, summary, suggested_action, analyzed_at) + added optional fields (forge_project, forge_task_id, competitive_significance) for enhanced functionality.

3. ✅ **Claude Haiku:** Uses `claude-haiku-4-20250514` as specified for cost efficiency.

4. ✅ **Batch Processing:** Analyzes new items since last run with deduplication.

5. ✅ **TheForge Mapping:** Prompt asks Claude to identify matching tasks/projects, stored in `forge_project` field.

6. ✅ **HTTP Client:** Uses Node.js `https` module (equivalent to Go's `net/http`).

## Security Notes

**FR-01 HIGH still applies:** All `/api/recon/*` endpoints lack authentication (security review finding from task #1780). Anyone who can reach port 3010 can trigger AI analysis and rack up API costs. Add authentication before exposing Sentinel to untrusted networks.

**Positive:**
- All SQL queries use parameterized statements (no SQL injection)
- Input is URL-encoded before sending to external APIs
- Claude API responses are JSON-parsed safely
- No user-controlled code execution paths
