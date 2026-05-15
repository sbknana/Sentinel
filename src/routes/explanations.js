// Copyright 2026, Forgeborn
// Tooltips / "what is this?" content for alerts and panels.
const express = require('express');
const { getDb } = require('../db');

const router = express.Router();

// GET /api/explanations?pattern=...
// Exact match first; fall back to broader prefixes; finally 'fallback'.
router.get('/', (req, res) => {
  const pattern = req.query.pattern;
  if (!pattern) return res.status(400).json({ error: 'pattern query param required' });
  const db = getDb();

  // Build candidate list: exact pattern, then progressively shorter prefixes,
  // then 'fallback'.
  const candidates = [pattern];
  const parts = pattern.split(':');
  while (parts.length > 2) {
    parts.pop(); parts.pop();
    candidates.push(parts.join(':'));
  }
  if (parts.length === 2) candidates.push(parts[0]);  // bare source, e.g. "metric"
  candidates.push('fallback');

  for (const c of candidates) {
    const row = db.prepare('SELECT * FROM alert_explanations WHERE pattern = ?').get(c);
    if (row) {
      // Tag which candidate matched so callers can show specificity.
      return res.json({ ...row, matched_via: c });
    }
  }
  res.json(null);
});

// GET /api/explanations/all - list everything (for admin/editing)
router.get('/all', (req, res) => {
  const db = getDb();
  res.json(db.prepare('SELECT * FROM alert_explanations ORDER BY pattern').all());
});

// PUT /api/explanations - upsert
// Body: { pattern, title, body, links? }
router.put('/', (req, res) => {
  const { pattern, title, body, links } = req.body || {};
  if (!pattern || !title || !body) {
    return res.status(400).json({ error: 'pattern, title, body required' });
  }
  const db = getDb();
  db.prepare(`
    INSERT INTO alert_explanations (pattern, title, body, links, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(pattern) DO UPDATE SET
      title = excluded.title,
      body = excluded.body,
      links = excluded.links,
      updated_at = datetime('now')
  `).run(pattern.trim(), title.trim(), body.trim(), links ? JSON.stringify(links) : null);
  res.json({ ok: true });
});

// DELETE /api/explanations/:pattern (urlencoded pattern)
router.delete('/:pattern', (req, res) => {
  const db = getDb();
  const result = db.prepare('DELETE FROM alert_explanations WHERE pattern = ?').run(req.params.pattern);
  if (result.changes === 0) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

module.exports = router;
