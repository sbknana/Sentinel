// Copyright 2026, Forgeborn
const express = require('express');
const snoozes = require('../snoozes');

const router = express.Router();

// GET /api/snoozes - list all currently-active snoozes
router.get('/', (req, res) => {
  try {
    const rows = snoozes.listActiveSnoozes();
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/snoozes/check?pattern=... - is this pattern snoozed right now?
// Returns the matching snooze row or null. Used by the frontend dropdowns.
router.get('/check', (req, res) => {
  const pattern = req.query.pattern;
  if (!pattern) return res.status(400).json({ error: 'pattern query param required' });
  res.json(snoozes.isSnoozed(pattern));
});

// POST /api/snoozes - create a snooze
// Body: { pattern: string, duration: '10m'|'1h'|'1d'|'1w'|'1mo'|'forever', reason?: string }
router.post('/', (req, res) => {
  const { pattern, duration, reason } = req.body || {};
  if (!pattern || typeof pattern !== 'string') {
    return res.status(400).json({ error: 'pattern is required' });
  }
  if (!duration) {
    return res.status(400).json({ error: 'duration is required' });
  }
  if (snoozes.parseDuration(duration) === null && duration !== 'forever') {
    return res.status(400).json({ error: 'duration must be one of: 10m, 1h, 1d, 1w, 1mo, forever' });
  }
  try {
    const row = snoozes.createSnooze(pattern, duration, reason);
    res.status(201).json(row);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/snoozes/:id - remove a snooze by id (unsnooze)
router.delete('/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (Number.isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  try {
    const ok = snoozes.removeSnooze(id);
    if (!ok) return res.status(404).json({ error: 'snooze not found' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/snoozes/by-pattern?pattern=... - unsnooze every active row for pattern
router.delete('/by-pattern/clear', (req, res) => {
  const pattern = req.query.pattern;
  if (!pattern) return res.status(400).json({ error: 'pattern query param required' });
  try {
    const count = snoozes.unsnoozeByPattern(pattern);
    res.json({ removed: count });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
