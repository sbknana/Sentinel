#!/usr/bin/env node
// scripts/initial-prune.js
// One-shot bulk prune of Sentinel's SQLite database.
// Drops 66M-row containers and 65M-row healing_log down to the retention
// window declared in config.json, then VACUUMs to reclaim disk space.
//
// Run with sentinel.service STOPPED. The prune+VACUUM holds the writer
// lock for the duration, so Sentinel's own writes would otherwise fail
// with SQLITE_BUSY.
//
// Usage:
//   sudo systemctl stop sentinel
//   node scripts/initial-prune.js
//   sudo systemctl start sentinel

const path = require('path');
const Database = require('better-sqlite3');

const DB_PATH = path.resolve(__dirname, '..', 'data', 'sentinel.db');

// Retention windows (match config.json + the maintenance.js defaults
// proposed in the performance audit).
const RETENTION = {
  containers:     { col: 'collected_at', days: 7 },
  healing_log:    { col: 'executed_at',  days: 30 },
  metrics:        { col: 'collected_at', days: 7 },
  backup_history: { col: 'checked_at',   days: 30 },
};

const BATCH_SIZE = 50000;

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtElapsed(ms) {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${(s / 60).toFixed(1)}m`;
}

function countRows(db, table) {
  return db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
}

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
  let lastLog = Date.now();
  for (;;) {
    const r = stmt.run(cutoff, BATCH_SIZE);
    if (r.changes === 0) break;
    total += r.changes;
    if (Date.now() - lastLog > 5000) {
      console.log(`    ... ${table}: ${total.toLocaleString()} deleted so far`);
      lastLog = Date.now();
    }
  }
  return total;
}

function main() {
  const startTime = Date.now();
  const fs = require('fs');

  if (!fs.existsSync(DB_PATH)) {
    console.error(`DB not found at ${DB_PATH}`);
    process.exit(1);
  }

  const initialSize = fs.statSync(DB_PATH).size;
  console.log('========================================');
  console.log('Sentinel one-shot bulk prune + VACUUM');
  console.log('========================================');
  console.log(`DB:           ${DB_PATH}`);
  console.log(`Initial size: ${fmtBytes(initialSize)}`);
  console.log('');

  const db = new Database(DB_PATH);

  console.log('Initial row counts:');
  const before = {};
  for (const tbl of Object.keys(RETENTION)) {
    before[tbl] = countRows(db, tbl);
    console.log(`  ${tbl.padEnd(18)} ${before[tbl].toLocaleString()}`);
  }
  before.alert_history = countRows(db, 'alert_history');
  console.log(`  ${'alert_history'.padEnd(18)} ${before.alert_history.toLocaleString()}`);
  console.log('');

  // -----------------------------------------------------------
  // PRUNE
  // -----------------------------------------------------------
  console.log('Pruning per retention windows...');
  const tPrune = Date.now();

  for (const [tbl, { col, days }] of Object.entries(RETENTION)) {
    const tTable = Date.now();
    const n = deleteBatched(db, tbl, col, days);
    console.log(`  ${tbl.padEnd(18)} deleted ${n.toLocaleString()} rows in ${fmtElapsed(Date.now() - tTable)}`);
  }

  // alert_history: only delete resolved alerts past the window
  const tAlerts = Date.now();
  const ahResult = db.prepare(`
    DELETE FROM alert_history
    WHERE fired_at < datetime('now', '-90 days')
      AND resolved_at IS NOT NULL
  `).run();
  console.log(`  ${'alert_history'.padEnd(18)} deleted ${ahResult.changes.toLocaleString()} rows in ${fmtElapsed(Date.now() - tAlerts)} (resolved only)`);

  console.log(`Prune total: ${fmtElapsed(Date.now() - tPrune)}`);
  console.log('');

  // -----------------------------------------------------------
  // VACUUM
  // -----------------------------------------------------------
  console.log('Running VACUUM to reclaim disk space (this is the slow part)...');
  const tVacuum = Date.now();
  db.prepare('VACUUM').run();
  console.log(`VACUUM: ${fmtElapsed(Date.now() - tVacuum)}`);
  console.log('');

  // -----------------------------------------------------------
  // FINAL STATE
  // -----------------------------------------------------------
  console.log('Final row counts:');
  for (const tbl of Object.keys(RETENTION)) {
    const after = countRows(db, tbl);
    const delta = before[tbl] - after;
    console.log(`  ${tbl.padEnd(18)} ${after.toLocaleString().padStart(12)} (${delta >= 0 ? '-' : '+'}${Math.abs(delta).toLocaleString()})`);
  }
  const ahAfter = countRows(db, 'alert_history');
  console.log(`  ${'alert_history'.padEnd(18)} ${ahAfter.toLocaleString().padStart(12)} (-${(before.alert_history - ahAfter).toLocaleString()})`);

  db.close();

  const finalSize = fs.statSync(DB_PATH).size;
  console.log('');
  console.log('========================================');
  console.log(`Initial size: ${fmtBytes(initialSize)}`);
  console.log(`Final size:   ${fmtBytes(finalSize)}`);
  console.log(`Reclaimed:    ${fmtBytes(initialSize - finalSize)}`);
  console.log(`Total time:   ${fmtElapsed(Date.now() - startTime)}`);
  console.log('========================================');
}

main();
