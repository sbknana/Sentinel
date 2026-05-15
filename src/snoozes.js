// Copyright 2026, Forgeborn
// Pattern-based alert suppression / visual snoozing.
//
// A snooze takes a `pattern` string and optional `snoozed_until` timestamp.
// Patterns use a colon-delimited `<source>:<key>` shape — see db/index.js
// for examples. Patterns are matched exactly; broader suppression is
// achieved by snoozing a more general pattern (e.g. "metric:container_down").
//
// snoozed_until = NULL means "forever".

const { getDb } = require('./db');

// Duration helpers — milliseconds.
const DURATIONS = {
  '10m':     10 * 60 * 1000,
  '1h':      60 * 60 * 1000,
  '1d':      24 * 60 * 60 * 1000,
  '1w':  7 * 24 * 60 * 60 * 1000,
  '1mo': 30 * 24 * 60 * 60 * 1000,
};

function parseDuration(spec) {
  if (spec === 'forever' || spec == null) return null;
  if (DURATIONS[spec]) return DURATIONS[spec];
  // numeric ms allowed for tests
  const n = Number(spec);
  if (Number.isFinite(n) && n > 0) return n;
  return null;
}

function sqliteIso(d) {
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * Check whether a pattern (or any broader form) is currently snoozed.
 * Returns the matching snooze row if active, otherwise null.
 *
 * Broader forms checked in order:
 *   1. exact pattern as given
 *   2. each prefix down to one segment, e.g.
 *      "container:valkey:host:1"
 *      → "container:valkey"
 *
 * Forever snoozes (snoozed_until IS NULL) always match.
 */
function isSnoozed(pattern) {
  if (!pattern) return null;
  const db = getDb();

  // Build candidate list: full pattern, then progressively shorter prefixes.
  const candidates = [pattern];
  const parts = pattern.split(':');
  while (parts.length > 2) {
    parts.pop();
    parts.pop();
    candidates.push(parts.join(':'));
  }

  // Single query: any of the candidates with an active window.
  const placeholders = candidates.map(() => '?').join(',');
  const row = db.prepare(`
    SELECT * FROM alert_snoozes
    WHERE pattern IN (${placeholders})
      AND (snoozed_until IS NULL OR snoozed_until > datetime('now'))
    ORDER BY (snoozed_until IS NULL) DESC, snoozed_until DESC
    LIMIT 1
  `).get(...candidates);

  return row || null;
}

/**
 * Bulk-check many patterns at once.
 * Returns Map<pattern, snoozeRow|null>.
 */
function isSnoozedBatch(patterns) {
  const map = new Map();
  for (const p of patterns) map.set(p, isSnoozed(p));
  return map;
}

/**
 * Create a new snooze.
 *
 * @param {string} pattern   The pattern to snooze.
 * @param {string|number|null} duration  One of '10m','1h','1d','1w','1mo','forever' or a number of ms.
 * @param {string} [reason]  Optional human-readable note.
 * @param {string} [by]      Optional creator label.
 * @returns {object} The created snooze row.
 */
function createSnooze(pattern, duration, reason, by) {
  if (!pattern || typeof pattern !== 'string') {
    throw new Error('pattern is required');
  }
  const db = getDb();
  const durationMs = parseDuration(duration);
  const snoozedUntil = durationMs == null ? null : sqliteIso(new Date(Date.now() + durationMs));

  const result = db.prepare(`
    INSERT INTO alert_snoozes (pattern, snoozed_until, reason, created_by)
    VALUES (?, ?, ?, ?)
  `).run(pattern.trim(), snoozedUntil, reason || null, by || 'operator');

  return db.prepare('SELECT * FROM alert_snoozes WHERE id = ?').get(Number(result.lastInsertRowid));
}

/**
 * Remove a snooze by id.
 */
function removeSnooze(id) {
  const db = getDb();
  const result = db.prepare('DELETE FROM alert_snoozes WHERE id = ?').run(id);
  return result.changes > 0;
}

/**
 * Unsnooze every active snooze that matches a given pattern (exact match).
 * Useful for "unsnooze this card" without needing the id.
 */
function unsnoozeByPattern(pattern) {
  const db = getDb();
  const result = db.prepare(`
    DELETE FROM alert_snoozes
    WHERE pattern = ?
      AND (snoozed_until IS NULL OR snoozed_until > datetime('now'))
  `).run(pattern);
  return result.changes;
}

/**
 * List all currently-active snoozes.
 */
function listActiveSnoozes() {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM alert_snoozes
    WHERE snoozed_until IS NULL OR snoozed_until > datetime('now')
    ORDER BY created_at DESC
  `).all();
}

/**
 * Purge expired snoozes from the table. Called periodically by the scheduler.
 */
function purgeExpiredSnoozes() {
  const db = getDb();
  const result = db.prepare(`
    DELETE FROM alert_snoozes
    WHERE snoozed_until IS NOT NULL AND snoozed_until <= datetime('now')
  `).run();
  return result.changes;
}

module.exports = {
  DURATIONS,
  parseDuration,
  isSnoozed,
  isSnoozedBatch,
  createSnooze,
  removeSnooze,
  unsnoozeByPattern,
  listActiveSnoozes,
  purgeExpiredSnoozes,
};
