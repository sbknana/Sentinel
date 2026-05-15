// Copyright 2026, Forgeborn
// Periodic retention enforcement. Called from scheduler.js on a cron schedule.
//
// Retention windows come from config.json. Defaults are conservative:
//   - metrics_full_days:     7   (matches existing config)
//   - containers_days:       7   (matches existing config)
//   - alert_history_days:    90  (matches existing config)
//   - healing_log_days:      30  (new — was unbounded, generated 65M rows)
//   - backup_history_days:   30  (new — was unbounded)
//
// Only RESOLVED alerts are pruned from alert_history. Active alerts stay
// forever so the dashboard never silently loses a live issue.
//
// DELETEs are batched (50K rows per batch) so the writer lock is released
// frequently and Sentinel's own collectors don't get blocked for long.

const { getDb } = require('./db');
const config = require('./config');

const BATCH_SIZE = 50000;

function deleteBatched(db, table, col, days) {
  const stmt = db.prepare(`
    DELETE FROM ${table}
    WHERE rowid IN (
      SELECT rowid FROM ${table}
      WHERE ${col} < datetime('now', ?)
      LIMIT ?
    )
  `);
  const cutoff = `-${days} days`;
  let total = 0;
  for (;;) {
    const r = stmt.run(cutoff, BATCH_SIZE);
    if (r.changes === 0) break;
    total += r.changes;
  }
  return total;
}

/**
 * Prune historical rows per the retention windows.
 * Safe to call on a live Sentinel — uses small-batch DELETEs that release
 * the writer lock between iterations.
 *
 * Returns: { table: rows_deleted, ... }
 */
function pruneOldRows() {
  const db = getDb();
  const r = config.retention || {};
  const summary = {};

  const targets = [
    ['metrics',         'collected_at', r.metrics_full_days     || 7],
    ['containers',      'collected_at', r.containers_days       || 7],
    ['backup_history',  'checked_at',   r.backup_history_days   || 30],
    ['healing_log',     'executed_at',  r.healing_log_days      || 30],
  ];

  for (const [table, col, days] of targets) {
    try {
      summary[table] = deleteBatched(db, table, col, days);
    } catch (err) {
      console.error(`[maintenance] Failed to prune ${table}:`, err.message);
      summary[table] = `error: ${err.message}`;
    }
  }

  // alert_history: only resolved entries past the window
  try {
    const alertDays = r.alert_history_days || 90;
    const result = db.prepare(`
      DELETE FROM alert_history
      WHERE fired_at < datetime('now', ?)
        AND resolved_at IS NOT NULL
    `).run(`-${alertDays} days`);
    summary.alert_history = result.changes;
  } catch (err) {
    console.error('[maintenance] Failed to prune alert_history:', err.message);
    summary.alert_history = `error: ${err.message}`;
  }

  return summary;
}

module.exports = { pruneOldRows };
