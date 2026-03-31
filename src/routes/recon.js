// Copyright 2026, Forgeborn
const express = require('express');
const { getDb } = require('../db');
const reconCollector = require('../collectors/recon');

const router = express.Router();

// ============================================================
// ForgeRecon — Competitive Intelligence API
// ============================================================

// Ensure recon tables exist
function ensureReconTables() {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS recon_mentions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      industry TEXT NOT NULL,
      product TEXT,
      title TEXT NOT NULL,
      url TEXT,
      summary TEXT,
      sentiment TEXT DEFAULT 'neutral',
      score REAL DEFAULT 0,
      author TEXT,
      is_read INTEGER NOT NULL DEFAULT 0,
      is_actionable INTEGER NOT NULL DEFAULT 0,
      fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
      published_at TEXT
    );

    CREATE TABLE IF NOT EXISTS recon_pricing (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      competitor TEXT NOT NULL,
      industry TEXT NOT NULL,
      plan_name TEXT NOT NULL,
      price REAL NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      billing_period TEXT DEFAULT 'monthly',
      notes TEXT,
      recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS recon_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      competitor TEXT NOT NULL,
      industry TEXT NOT NULL,
      store TEXT NOT NULL,
      rating REAL,
      review_count INTEGER,
      avg_sentiment REAL,
      positive_pct REAL,
      negative_pct REAL,
      neutral_pct REAL,
      top_complaints TEXT,
      top_praises TEXT,
      recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_recon_mentions_industry ON recon_mentions(industry, fetched_at);
    CREATE INDEX IF NOT EXISTS idx_recon_mentions_source ON recon_mentions(source, fetched_at);
    CREATE INDEX IF NOT EXISTS idx_recon_pricing_competitor ON recon_pricing(competitor, recorded_at);
    CREATE INDEX IF NOT EXISTS idx_recon_reviews_competitor ON recon_reviews(competitor, recorded_at);
  `);
}

let tablesEnsured = false;
function ensureTables() {
  if (!tablesEnsured) {
    ensureReconTables();
    tablesEnsured = true;
  }
}

// ============================================================
// SEED DEMO DATA — populates tables on first request if empty
// ============================================================

function seedDemoData() {
  const db = getDb();
  const count = db.prepare('SELECT COUNT(*) as c FROM recon_mentions').get().c;
  if (count > 0) return;

  const now = new Date();
  function daysAgo(n) {
    const d = new Date(now);
    d.setDate(d.getDate() - n);
    return d.toISOString().replace('T', ' ').slice(0, 19);
  }
  function hoursAgo(n) {
    const d = new Date(now);
    d.setHours(d.getHours() - n);
    return d.toISOString().replace('T', ' ').slice(0, 19);
  }

  // --- Mentions ---
  const mentions = [
    // Auto repair software
    { source: 'reddit', industry: 'auto-repair', product: 'Tekmetric', title: 'Tekmetric just raised their prices again - looking for alternatives', url: 'https://reddit.com/r/AutoRepairShop/comments/abc123', summary: 'Shop owner frustrated with Tekmetric\'s latest 15% price hike. Multiple commenters suggest Shopmonkey and Mitchell 1 as alternatives. Thread has 47 upvotes.', sentiment: 'negative', score: 47, author: 'MechanicMike42', published_at: hoursAgo(3) },
    { source: 'reddit', industry: 'auto-repair', product: 'Shopmonkey', title: 'Switched from Shopmonkey to Shop-Ware - my experience after 6 months', url: 'https://reddit.com/r/AutoRepairShop/comments/def456', summary: 'Detailed comparison post. User prefers Shop-Ware\'s inventory management but misses Shopmonkey\'s mobile app. Mixed reception in comments.', sentiment: 'neutral', score: 32, author: 'WrenchTurner2025', published_at: hoursAgo(8) },
    { source: 'reddit', industry: 'auto-repair', product: 'Mitchell 1', title: 'Mitchell 1 ProDemand integration issues - anyone else?', url: 'https://reddit.com/r/MechanicAdvice/comments/ghi789', summary: 'Multiple mechanics reporting sync failures between Mitchell 1 Manager and ProDemand since last update. Official support response is slow.', sentiment: 'negative', score: 28, author: 'ShopTech_Pro', published_at: hoursAgo(12) },
    { source: 'forum', industry: 'auto-repair', product: 'AutoLeap', title: 'AutoLeap announces new AI-powered repair estimation feature', url: 'https://autoshopowner.com/threads/autoleap-ai-estimation.12345/', summary: 'AutoLeap rolling out AI estimates for common repairs. Early users report 80% accuracy. Could disrupt manual estimation workflows.', sentiment: 'positive', score: 15, author: 'ForumAdmin', published_at: hoursAgo(18) },
    { source: 'news', industry: 'auto-repair', product: 'Tekmetric', title: 'Tekmetric Raises $45M Series B to Expand Auto Repair Platform', url: 'https://techcrunch.com/2026/02/10/tekmetric-series-b/', summary: 'Tekmetric secured $45M in Series B funding led by Greenspring Associates. Plans to expand AI features and enter the fleet management market. Valuation undisclosed.', sentiment: 'positive', score: 0, author: 'TechCrunch', published_at: daysAgo(4) },

    // MTG / TCG software
    { source: 'reddit', industry: 'tcg', product: 'TCGplayer', title: 'TCGplayer seller fees increasing March 2026 - megathread', url: 'https://reddit.com/r/mtgfinance/comments/jkl012', summary: 'TCGplayer announcing fee increases from 10.25% to 12.5% for standard sellers. Community outrage. Several sellers considering moving to CardMarket or direct sales.', sentiment: 'negative', score: 234, author: 'MTG_Finance_Mod', published_at: hoursAgo(5) },
    { source: 'reddit', industry: 'tcg', product: 'Moxfield', title: 'Moxfield just added collection value tracking - finally catches up to Archidekt', url: 'https://reddit.com/r/EDH/comments/mno345', summary: 'Moxfield\'s new collection value feature tracks price history. Users comparing it favorably to Archidekt but noting it still lacks bulk import from CSV.', sentiment: 'positive', score: 89, author: 'CommanderFan99', published_at: hoursAgo(14) },
    { source: 'reddit', industry: 'tcg', product: 'Delver Lens', title: 'Delver Lens scan accuracy has gotten way worse - any alternatives?', url: 'https://reddit.com/r/mtg/comments/pqr678', summary: 'Users reporting decreased scan accuracy in latest Delver Lens update. Some recommending TCG Kungfu and CardConduit as better scanning alternatives.', sentiment: 'negative', score: 56, author: 'ScannerPro', published_at: daysAgo(1) },
    { source: 'news', industry: 'tcg', product: 'ChannelFireball', title: 'ChannelFireball launches new storefront platform for LGS', url: 'https://icv2.com/articles/news/channelfireball-storefront-launch', summary: 'CFB offering white-label storefront solution for local game stores. Integrates with their marketplace. Could compete with TCGplayer Direct.', sentiment: 'neutral', score: 0, author: 'ICv2', published_at: daysAgo(2) },
    { source: 'forum', industry: 'tcg', product: 'CardConduit', title: 'CardConduit grading integration review - is it worth switching from PSA direct?', url: 'https://blowoutcards.com/forums/topic/cardconduit-grading.54321/', summary: 'Detailed user review of CardConduit\'s grading submission portal. Consensus: great for BGS/CGC bulk, not yet competitive with PSA direct for high-value cards.', sentiment: 'neutral', score: 22, author: 'GradingGeek', published_at: daysAgo(3) },

    // Blockchain
    { source: 'reddit', industry: 'blockchain', product: 'Ethereum', title: 'Ethereum L2 gas fees comparison - Feb 2026 update', url: 'https://reddit.com/r/ethereum/comments/stu901', summary: 'Comprehensive comparison of Arbitrum, Optimism, Base, and zkSync gas fees. Base winning on cost, Arbitrum on ecosystem. Average L2 tx now $0.003.', sentiment: 'neutral', score: 156, author: 'L2_Analyst', published_at: hoursAgo(6) },
    { source: 'reddit', industry: 'blockchain', product: 'Solana', title: 'Solana downtime tracker - 2026 has been surprisingly stable', url: 'https://reddit.com/r/solana/comments/vwx234', summary: 'Community tracking Solana uptime. Only 1 minor degradation event in 2026 so far (45 min). Significant improvement over 2024-2025.', sentiment: 'positive', score: 312, author: 'SOL_Watcher', published_at: hoursAgo(10) },
    { source: 'news', industry: 'blockchain', product: 'DOGE', title: 'Dogecoin smart contracts proposal gains momentum', url: 'https://coindesk.com/2026/02/12/dogecoin-smart-contracts/', summary: 'Dogecoin Foundation publishes updated roadmap including Dogechain smart contract layer. Community vote scheduled for March. Could significantly expand DOGE utility.', sentiment: 'positive', score: 0, author: 'CoinDesk', published_at: daysAgo(2) },
    { source: 'forum', industry: 'blockchain', product: null, title: 'Best crypto portfolio trackers in 2026 - community poll results', url: 'https://bitcointalk.org/index.php?topic=portfolio-trackers-2026', summary: 'Poll results: CoinGecko (34%), CoinMarketCap (28%), Delta (18%), Zerion (12%), Other (8%). DeFi tracking accuracy is the top differentiator.', sentiment: 'neutral', score: 45, author: 'CryptoTracker', published_at: daysAgo(5) },

    // More recent mentions
    { source: 'reddit', industry: 'auto-repair', product: 'Shop-Ware', title: 'Shop-Ware just released multi-location management - game changer?', url: 'https://reddit.com/r/AutoRepairShop/comments/yz567', summary: 'Shop-Ware\'s new multi-location feature allows cross-shop inventory and scheduling. Enterprise pricing at $399/mo per location. Several chain owners excited.', sentiment: 'positive', score: 41, author: 'MultiShopOwner', published_at: hoursAgo(2) },
    { source: 'reddit', industry: 'tcg', product: 'Archidekt', title: 'Archidekt premium subscription now includes AI deck suggestions', url: 'https://reddit.com/r/EDH/comments/abc890', summary: 'Archidekt rolling out AI-powered card suggestions for Commander decks. Premium only at $4.99/mo. Mixed reactions - some love it, purists hate it.', sentiment: 'positive', score: 67, author: 'DeckTech', published_at: hoursAgo(4) },
  ];

  const insertMention = db.prepare(`
    INSERT INTO recon_mentions (source, industry, product, title, url, summary, sentiment, score, author, published_at, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  `);

  for (const m of mentions) {
    insertMention.run(m.source, m.industry, m.product, m.title, m.url, m.summary, m.sentiment, m.score, m.author, m.published_at);
  }

  // --- Pricing ---
  const pricing = [
    // Auto repair
    { competitor: 'Tekmetric', industry: 'auto-repair', plan_name: 'Standard', price: 349, billing_period: 'monthly', recorded_at: daysAgo(90) },
    { competitor: 'Tekmetric', industry: 'auto-repair', plan_name: 'Standard', price: 379, billing_period: 'monthly', recorded_at: daysAgo(60) },
    { competitor: 'Tekmetric', industry: 'auto-repair', plan_name: 'Standard', price: 399, billing_period: 'monthly', recorded_at: daysAgo(30) },
    { competitor: 'Tekmetric', industry: 'auto-repair', plan_name: 'Standard', price: 449, billing_period: 'monthly', recorded_at: daysAgo(1) },
    { competitor: 'Tekmetric', industry: 'auto-repair', plan_name: 'Premium', price: 549, billing_period: 'monthly', recorded_at: daysAgo(90) },
    { competitor: 'Tekmetric', industry: 'auto-repair', plan_name: 'Premium', price: 599, billing_period: 'monthly', recorded_at: daysAgo(1) },
    { competitor: 'Shopmonkey', industry: 'auto-repair', plan_name: 'Clever', price: 249, billing_period: 'monthly', recorded_at: daysAgo(90) },
    { competitor: 'Shopmonkey', industry: 'auto-repair', plan_name: 'Clever', price: 249, billing_period: 'monthly', recorded_at: daysAgo(1) },
    { competitor: 'Shopmonkey', industry: 'auto-repair', plan_name: 'Genius', price: 399, billing_period: 'monthly', recorded_at: daysAgo(90) },
    { competitor: 'Shopmonkey', industry: 'auto-repair', plan_name: 'Genius', price: 419, billing_period: 'monthly', recorded_at: daysAgo(1) },
    { competitor: 'Shop-Ware', industry: 'auto-repair', plan_name: 'Standard', price: 299, billing_period: 'monthly', recorded_at: daysAgo(90) },
    { competitor: 'Shop-Ware', industry: 'auto-repair', plan_name: 'Standard', price: 299, billing_period: 'monthly', recorded_at: daysAgo(1) },
    { competitor: 'Mitchell 1', industry: 'auto-repair', plan_name: 'Manager SE', price: 329, billing_period: 'monthly', recorded_at: daysAgo(90) },
    { competitor: 'Mitchell 1', industry: 'auto-repair', plan_name: 'Manager SE', price: 359, billing_period: 'monthly', recorded_at: daysAgo(1) },
    { competitor: 'AutoLeap', industry: 'auto-repair', plan_name: 'Standard', price: 199, billing_period: 'monthly', recorded_at: daysAgo(90) },
    { competitor: 'AutoLeap', industry: 'auto-repair', plan_name: 'Standard', price: 229, billing_period: 'monthly', recorded_at: daysAgo(1) },

    // TCG
    { competitor: 'TCGplayer', industry: 'tcg', plan_name: 'Seller Fee', price: 10.25, billing_period: 'percentage', recorded_at: daysAgo(90) },
    { competitor: 'TCGplayer', industry: 'tcg', plan_name: 'Seller Fee', price: 12.5, billing_period: 'percentage', recorded_at: daysAgo(1) },
    { competitor: 'TCGplayer', industry: 'tcg', plan_name: 'Pro Seller', price: 49.99, billing_period: 'monthly', recorded_at: daysAgo(90) },
    { competitor: 'TCGplayer', industry: 'tcg', plan_name: 'Pro Seller', price: 59.99, billing_period: 'monthly', recorded_at: daysAgo(1) },
    { competitor: 'Moxfield', industry: 'tcg', plan_name: 'Premium', price: 3.99, billing_period: 'monthly', recorded_at: daysAgo(90) },
    { competitor: 'Moxfield', industry: 'tcg', plan_name: 'Premium', price: 4.99, billing_period: 'monthly', recorded_at: daysAgo(1) },
    { competitor: 'Archidekt', industry: 'tcg', plan_name: 'Premium', price: 2.99, billing_period: 'monthly', recorded_at: daysAgo(90) },
    { competitor: 'Archidekt', industry: 'tcg', plan_name: 'Premium', price: 4.99, billing_period: 'monthly', recorded_at: daysAgo(1) },
    { competitor: 'Delver Lens', industry: 'tcg', plan_name: 'Pro', price: 5.99, billing_period: 'monthly', recorded_at: daysAgo(90) },
    { competitor: 'Delver Lens', industry: 'tcg', plan_name: 'Pro', price: 5.99, billing_period: 'monthly', recorded_at: daysAgo(1) },
  ];

  const insertPricing = db.prepare(`
    INSERT INTO recon_pricing (competitor, industry, plan_name, price, billing_period, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  for (const p of pricing) {
    insertPricing.run(p.competitor, p.industry, p.plan_name, p.price, p.billing_period, p.recorded_at);
  }

  // --- Reviews ---
  const reviews = [
    { competitor: 'Tekmetric', industry: 'auto-repair', store: 'App Store', rating: 4.1, review_count: 856, avg_sentiment: 0.62, positive_pct: 65, negative_pct: 20, neutral_pct: 15, top_complaints: 'Price increases, occasional sync issues, slow customer support', top_praises: 'Clean UI, great reporting, digital inspections' },
    { competitor: 'Tekmetric', industry: 'auto-repair', store: 'Google Play', rating: 3.8, review_count: 423, avg_sentiment: 0.55, positive_pct: 58, negative_pct: 25, neutral_pct: 17, top_complaints: 'Android app crashes, missing features vs iOS', top_praises: 'Easy to learn, good integrations' },
    { competitor: 'Shopmonkey', industry: 'auto-repair', store: 'App Store', rating: 4.5, review_count: 1203, avg_sentiment: 0.78, positive_pct: 80, negative_pct: 10, neutral_pct: 10, top_complaints: 'Limited reporting, no multi-location', top_praises: 'Best mobile experience, fast setup, great support' },
    { competitor: 'Shopmonkey', industry: 'auto-repair', store: 'Google Play', rating: 4.3, review_count: 678, avg_sentiment: 0.72, positive_pct: 75, negative_pct: 12, neutral_pct: 13, top_complaints: 'Occasional slow loading, limited customization', top_praises: 'Intuitive interface, reliable notifications' },
    { competitor: 'Mitchell 1', industry: 'auto-repair', store: 'App Store', rating: 3.2, review_count: 345, avg_sentiment: 0.38, positive_pct: 40, negative_pct: 38, neutral_pct: 22, top_complaints: 'Outdated UI, steep learning curve, frequent downtime', top_praises: 'Comprehensive data, repair info integration' },
    { competitor: 'Shop-Ware', industry: 'auto-repair', store: 'App Store', rating: 4.0, review_count: 234, avg_sentiment: 0.65, positive_pct: 68, negative_pct: 18, neutral_pct: 14, top_complaints: 'Pricing opacity, complex setup', top_praises: 'Powerful inventory, good for multi-location' },
    { competitor: 'AutoLeap', industry: 'auto-repair', store: 'App Store', rating: 4.4, review_count: 167, avg_sentiment: 0.75, positive_pct: 78, negative_pct: 10, neutral_pct: 12, top_complaints: 'Newer platform, fewer integrations', top_praises: 'Affordable, modern design, good onboarding' },
    { competitor: 'TCGplayer', industry: 'tcg', store: 'App Store', rating: 3.6, review_count: 2340, avg_sentiment: 0.42, positive_pct: 45, negative_pct: 35, neutral_pct: 20, top_complaints: 'High fees, seller disputes, shipping issues', top_praises: 'Largest marketplace, price tracking, easy buying' },
    { competitor: 'Moxfield', industry: 'tcg', store: 'App Store', rating: 4.7, review_count: 890, avg_sentiment: 0.88, positive_pct: 90, negative_pct: 5, neutral_pct: 5, top_complaints: 'Occasional search lag, no offline mode', top_praises: 'Best deck builder, clean interface, fast updates' },
    { competitor: 'Delver Lens', industry: 'tcg', store: 'App Store', rating: 4.0, review_count: 567, avg_sentiment: 0.60, positive_pct: 62, negative_pct: 22, neutral_pct: 16, top_complaints: 'Scan accuracy declining, subscription price', top_praises: 'Fast scanning, good collection tracking' },
    { competitor: 'Delver Lens', industry: 'tcg', store: 'Google Play', rating: 3.5, review_count: 1456, avg_sentiment: 0.48, positive_pct: 50, negative_pct: 30, neutral_pct: 20, top_complaints: 'Crashes on older devices, poor foil detection', top_praises: 'Free tier available, bulk scanning' },
  ];

  const insertReview = db.prepare(`
    INSERT INTO recon_reviews (competitor, industry, store, rating, review_count, avg_sentiment, positive_pct, negative_pct, neutral_pct, top_complaints, top_praises, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  `);

  for (const r of reviews) {
    insertReview.run(r.competitor, r.industry, r.store, r.rating, r.review_count, r.avg_sentiment, r.positive_pct, r.negative_pct, r.neutral_pct, r.top_complaints, r.top_praises);
  }
}

// ============================================================
// API ENDPOINTS
// ============================================================

// GET /api/recon/mentions — recent mentions from recon_intel with optional filters
router.get('/mentions', (req, res) => {
  try {
    reconCollector.ensureTables();
    const db = getDb();

    const { industry, source, product, unread, limit } = req.query;
    let sql = `
      SELECT
        ri.id, ri.source, ri.industry, ri.title, ri.url,
        ri.body as summary, ri.author, ri.score,
        ri.sentiment, ri.is_read, ri.is_actionable,
        ri.gathered_at as published_at, ri.keywords_matched as product,
        ra.threat_level, ra.summary as ai_summary
      FROM recon_intel ri
      LEFT JOIN recon_analysis ra ON ri.id = ra.intel_id
      WHERE 1=1
    `;
    const params = [];

    if (industry) { sql += ' AND ri.industry = ?'; params.push(industry); }
    if (source) { sql += ' AND ri.source = ?'; params.push(source); }
    if (product) { sql += ' AND ri.keywords_matched LIKE ?'; params.push('%' + product + '%'); }
    if (unread === '1') { sql += ' AND ri.is_read = 0'; }

    sql += ' ORDER BY ri.gathered_at DESC LIMIT ?';
    params.push(parseInt(limit) || 50);

    const rows = db.prepare(sql).all(...params);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/recon/pricing — competitor pricing history
router.get('/pricing', (req, res) => {
  try {
    ensureTables();
    seedDemoData();
    const db = getDb();

    const { industry, competitor } = req.query;
    let sql = 'SELECT * FROM recon_pricing WHERE 1=1';
    const params = [];

    if (industry) { sql += ' AND industry = ?'; params.push(industry); }
    if (competitor) { sql += ' AND competitor = ?'; params.push(competitor); }

    sql += ' ORDER BY competitor, plan_name, recorded_at ASC';

    const rows = db.prepare(sql).all(...params);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/recon/reviews — app store review sentiment
router.get('/reviews', (req, res) => {
  try {
    ensureTables();
    seedDemoData();
    const db = getDb();

    const { industry, competitor } = req.query;
    let sql = 'SELECT * FROM recon_reviews WHERE 1=1';
    const params = [];

    if (industry) { sql += ' AND industry = ?'; params.push(industry); }
    if (competitor) { sql += ' AND competitor = ?'; params.push(competitor); }

    sql += ' ORDER BY competitor, store';

    const rows = db.prepare(sql).all(...params);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/recon/trends — mention frequency by day from recon_intel
router.get('/trends', (req, res) => {
  try {
    reconCollector.ensureTables();
    const db = getDb();

    const { industry, days } = req.query;
    const dayLimit = parseInt(days) || 30;

    let sql = `
      SELECT
        date(ri.gathered_at) as day,
        ri.industry,
        COUNT(*) as mention_count,
        SUM(CASE WHEN ra.threat_level = 'high' OR ra.threat_level = 'critical' THEN 1 ELSE 0 END) as high_threat,
        SUM(CASE WHEN ra.threat_level = 'medium' THEN 1 ELSE 0 END) as medium_threat,
        SUM(CASE WHEN ra.threat_level = 'low' OR ra.threat_level IS NULL THEN 1 ELSE 0 END) as low_threat
      FROM recon_intel ri
      LEFT JOIN recon_analysis ra ON ri.id = ra.intel_id
      WHERE ri.gathered_at >= datetime('now', ?)
    `;
    const params = [`-${dayLimit} days`];

    if (industry) { sql += ' AND ri.industry = ?'; params.push(industry); }

    sql += ' GROUP BY day, ri.industry ORDER BY day ASC';

    const rows = db.prepare(sql).all(...params);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/recon/summary — overview counts from TheForge recon_intel & recon_analysis
router.get('/summary', (req, res) => {
  try {
    reconCollector.ensureTables();
    const db = getDb();

    // Query from real recon_intel table instead of demo data
    let total = 0;
    let unread = 0;
    let actionable = 0;
    let byIndustry = [];
    let bySource = [];
    let bySentiment = [];
    let competitorCount = 0;
    let threatStats = { high: 0, medium: 0, low: 0 };

    try {
      total = db.prepare('SELECT COUNT(*) as c FROM recon_intel').get().c;
      unread = db.prepare('SELECT COUNT(*) as c FROM recon_intel WHERE is_read = 0').get().c;
      actionable = db.prepare('SELECT COUNT(*) as c FROM recon_intel WHERE is_actionable = 1').get().c;

      byIndustry = db.prepare(`
        SELECT industry, COUNT(*) as count
        FROM recon_intel
        WHERE industry IS NOT NULL
        GROUP BY industry
      `).all();

      bySource = db.prepare(`
        SELECT source, COUNT(*) as count
        FROM recon_intel
        GROUP BY source
      `).all();

      // Get threat level distribution from recon_analysis
      const threats = db.prepare(`
        SELECT threat_level, COUNT(*) as count
        FROM recon_analysis
        GROUP BY threat_level
      `).all();

      threats.forEach(t => {
        if (t.threat_level === 'high' || t.threat_level === 'critical') threatStats.high += t.count;
        else if (t.threat_level === 'medium') threatStats.medium += t.count;
        else threatStats.low += t.count;
      });

      // Count unique competitors from forge_project field
      competitorCount = db.prepare(`
        SELECT COUNT(DISTINCT forge_project) as c
        FROM recon_analysis
        WHERE forge_project IS NOT NULL
      `).get().c || 0;
    } catch (e) {
      console.warn('Error querying recon tables:', e.message);
    }

    res.json({
      total_mentions: total,
      unread_mentions: unread,
      actionable_mentions: actionable,
      competitors_tracked: competitorCount,
      threat_high: threatStats.high,
      threat_medium: threatStats.medium,
      threat_low: threatStats.low,
      by_industry: byIndustry,
      by_source: bySource,
      by_threat: threats || [],
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/recon/mentions/:id/read — mark mention as read
router.post('/mentions/:id/read', (req, res) => {
  try {
    ensureTables();
    const db = getDb();
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid ID' });

    db.prepare('UPDATE recon_mentions SET is_read = 1 WHERE id = ?').run(id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/recon/mentions/:id/actionable — toggle actionable
router.post('/mentions/:id/actionable', (req, res) => {
  try {
    ensureTables();
    const db = getDb();
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid ID' });

    db.prepare('UPDATE recon_mentions SET is_actionable = CASE WHEN is_actionable = 0 THEN 1 ELSE 0 END WHERE id = ?').run(id);
    const row = db.prepare('SELECT is_actionable FROM recon_mentions WHERE id = ?').get(id);
    res.json({ ok: true, is_actionable: row ? row.is_actionable : 0 });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/recon/mentions/mark-all-read — mark all as read
router.post('/mentions/mark-all-read', (req, res) => {
  try {
    ensureTables();
    const db = getDb();
    const { industry } = req.query;

    if (industry) {
      db.prepare('UPDATE recon_mentions SET is_read = 1 WHERE industry = ?').run(industry);
    } else {
      db.prepare('UPDATE recon_mentions SET is_read = 1').run();
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================================
// INTELLIGENCE GATHERING API — ForgeRecon Live Sources
// ============================================================

// GET /api/recon/reddit — fetch recent Reddit posts from configured subreddits
router.get('/reddit', async (req, res) => {
  try {
    reconCollector.ensureTables();
    const result = await reconCollector.gatherReddit();
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/recon/news — aggregate industry news from RSS feeds
router.get('/news', async (req, res) => {
  try {
    reconCollector.ensureTables();
    const result = await reconCollector.gatherNews();
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/recon/analyze — use Claude API to analyze gathered intelligence
router.post('/analyze', async (req, res) => {
  try {
    reconCollector.ensureTables();
    const { industry, hours, scope } = req.body || {};
    const result = await reconCollector.analyzeIntelligence({
      industry: industry || null,
      hours: parseInt(hours) || 24,
      scope: scope || 'manual',
    });

    if (result.error && !result.summary_id) {
      return res.status(result.error.includes('ANTHROPIC_API_KEY') ? 503 : 422).json(result);
    }

    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/recon/feed — paginated intelligence feed with AI summaries
router.get('/feed', (req, res) => {
  try {
    reconCollector.ensureTables();
    ensureTables();
    seedDemoData();
    const db = getDb();

    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const offset = (page - 1) * limit;
    const { industry, source, unread } = req.query;

    // Build WHERE clause for intel items
    let intelWhere = '1=1';
    const intelParams = [];

    if (industry) { intelWhere += ' AND industry = ?'; intelParams.push(industry); }
    if (source) { intelWhere += ' AND source = ?'; intelParams.push(source); }
    if (unread === '1') { intelWhere += ' AND is_read = 0'; }

    // Get total count for pagination
    const totalIntel = db.prepare(
      `SELECT COUNT(*) as c FROM recon_intel WHERE ${intelWhere}`
    ).get(...intelParams).c;

    // Build WHERE clause for mentions
    let mentionWhere = '1=1';
    const mentionParams = [];

    if (industry) { mentionWhere += ' AND industry = ?'; mentionParams.push(industry); }
    if (source) { mentionWhere += ' AND source = ?'; mentionParams.push(source); }
    if (unread === '1') { mentionWhere += ' AND is_read = 0'; }

    const totalMentions = db.prepare(
      `SELECT COUNT(*) as c FROM recon_mentions WHERE ${mentionWhere}`
    ).get(...mentionParams).c;

    const totalItems = totalIntel + totalMentions;
    const totalPages = Math.ceil(totalItems / limit);

    // Combine intel and mentions into a unified feed using UNION ALL
    const feedSql = `
      SELECT
        id, source, industry, title, url,
        body AS summary, author, score,
        subreddit, keywords_matched,
        ai_analysis, gathered_at AS timestamp,
        published_at, is_read, is_actionable,
        'intel' AS feed_type
      FROM recon_intel
      WHERE ${intelWhere}

      UNION ALL

      SELECT
        id, source, industry, title, url,
        summary, author, CAST(score AS INTEGER),
        NULL AS subreddit, product AS keywords_matched,
        NULL AS ai_analysis, fetched_at AS timestamp,
        published_at, is_read, is_actionable,
        'mention' AS feed_type
      FROM recon_mentions
      WHERE ${mentionWhere}

      ORDER BY timestamp DESC
      LIMIT ? OFFSET ?
    `;

    const allParams = [...intelParams, ...mentionParams, limit, offset];
    const items = db.prepare(feedSql).all(...allParams);

    // Get latest AI summary
    let latestSummary = null;
    try {
      latestSummary = db.prepare(`
        SELECT id, scope, industry, summary, key_findings, action_items, threat_level, created_at
        FROM recon_ai_summaries
        ORDER BY created_at DESC LIMIT 1
      `).get();
    } catch {
      // Table may not exist yet if no analysis has been run
    }

    // Get recent gather run stats
    let recentRuns = [];
    try {
      recentRuns = db.prepare(`
        SELECT id, source, started_at, finished_at, items_found, items_new, status, error
        FROM recon_gather_runs
        ORDER BY started_at DESC LIMIT 5
      `).all();
    } catch {
      // Table may not exist yet
    }

    res.json({
      feed: items,
      pagination: {
        page,
        limit,
        total_items: totalItems,
        total_pages: totalPages,
        has_next: page < totalPages,
        has_prev: page > 1,
      },
      latest_analysis: latestSummary,
      recent_runs: recentRuns,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/recon/intel — query gathered intelligence items directly
router.get('/intel', (req, res) => {
  try {
    reconCollector.ensureTables();
    const db = getDb();

    const { industry, source, subreddit, limit } = req.query;
    let sql = 'SELECT * FROM recon_intel WHERE 1=1';
    const params = [];

    if (industry) { sql += ' AND industry = ?'; params.push(industry); }
    if (source) { sql += ' AND source = ?'; params.push(source); }
    if (subreddit) { sql += ' AND subreddit = ?'; params.push(subreddit); }

    sql += ' ORDER BY gathered_at DESC LIMIT ?';
    params.push(parseInt(limit) || 50);

    const rows = db.prepare(sql).all(...params);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/recon/runs — list recent gather runs
router.get('/runs', (req, res) => {
  try {
    reconCollector.ensureTables();
    const db = getDb();

    const limit = parseInt(req.query.limit) || 20;
    const rows = db.prepare(`
      SELECT * FROM recon_gather_runs
      ORDER BY started_at DESC LIMIT ?
    `).all(limit);

    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/recon/analyses — list AI analysis summaries
router.get('/analyses', (req, res) => {
  try {
    reconCollector.ensureTables();
    const db = getDb();

    const { industry, limit } = req.query;
    let sql = 'SELECT * FROM recon_ai_summaries WHERE 1=1';
    const params = [];

    if (industry) { sql += ' AND industry = ?'; params.push(industry); }

    sql += ' ORDER BY created_at DESC LIMIT ?';
    params.push(parseInt(limit) || 10);

    const rows = db.prepare(sql).all(...params);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/recon/gather — trigger a full intelligence gathering run manually
router.post('/gather', async (req, res) => {
  try {
    const result = await reconCollector.runFullGather();
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/recon/analyze-new — analyze new unanalyzed intel items (per-item with Haiku)
router.post('/analyze-new', async (req, res) => {
  try {
    reconCollector.ensureTables();
    const { limit, sinceLastRun } = req.body || {};
    const result = await reconCollector.analyzeNewIntel({
      limit: parseInt(limit) || 20,
      sinceLastRun: sinceLastRun !== false,
    });

    if (result.error && result.items_analyzed === 0) {
      return res.status(result.error.includes('ANTHROPIC_API_KEY') ? 503 : 422).json(result);
    }

    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/recon/item-analyses — list per-item analyses from recon_analysis table
router.get('/item-analyses', (req, res) => {
  try {
    reconCollector.ensureTables();
    const db = getDb();

    const { threat_level, forge_project, limit } = req.query;
    let sql = `
      SELECT ra.*, ri.title, ri.source, ri.industry, ri.url
      FROM recon_analysis ra
      JOIN recon_intel ri ON ra.intel_id = ri.id
      WHERE 1=1
    `;
    const params = [];

    if (threat_level) { sql += ' AND ra.threat_level = ?'; params.push(threat_level); }
    if (forge_project) { sql += ' AND ra.forge_project IS NOT NULL'; }

    sql += ' ORDER BY ra.analyzed_at DESC LIMIT ?';
    params.push(parseInt(limit) || 50);

    const rows = db.prepare(sql).all(...params);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/recon/threats — high/critical threat items
router.get('/threats', (req, res) => {
  try {
    reconCollector.ensureTables();
    const db = getDb();

    const { limit } = req.query;
    const sql = `
      SELECT
        ri.id, ri.source, ri.industry, ri.title, ri.url,
        ri.body as summary, ri.author, ri.score,
        ri.gathered_at as published_at,
        ra.threat_level, ra.summary as ai_summary,
        ra.suggested_action, ra.forge_project
      FROM recon_intel ri
      JOIN recon_analysis ra ON ri.id = ra.intel_id
      WHERE ra.threat_level IN ('high', 'critical')
      ORDER BY
        CASE ra.threat_level
          WHEN 'critical' THEN 1
          WHEN 'high' THEN 2
          ELSE 3
        END,
        ri.gathered_at DESC
      LIMIT ?
    `;

    const rows = db.prepare(sql).all(parseInt(limit) || 20);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/recon/competitors — latest intel per competitor/project
router.get('/competitors', (req, res) => {
  try {
    reconCollector.ensureTables();
    const db = getDb();

    const { limit } = req.query;

    // Get latest intel item per forge_project
    const sql = `
      SELECT
        ra.forge_project as competitor,
        COUNT(DISTINCT ri.id) as mention_count,
        MAX(ri.gathered_at) as last_mention,
        SUM(CASE WHEN ra.threat_level IN ('high', 'critical') THEN 1 ELSE 0 END) as high_threats,
        GROUP_CONCAT(DISTINCT ri.industry) as industries,
        (
          SELECT ri2.title
          FROM recon_intel ri2
          JOIN recon_analysis ra2 ON ri2.id = ra2.intel_id
          WHERE ra2.forge_project = ra.forge_project
          ORDER BY ri2.gathered_at DESC
          LIMIT 1
        ) as latest_title,
        (
          SELECT ri2.url
          FROM recon_intel ri2
          JOIN recon_analysis ra2 ON ri2.id = ra2.intel_id
          WHERE ra2.forge_project = ra.forge_project
          ORDER BY ri2.gathered_at DESC
          LIMIT 1
        ) as latest_url,
        (
          SELECT ra2.summary
          FROM recon_intel ri2
          JOIN recon_analysis ra2 ON ri2.id = ra2.intel_id
          WHERE ra2.forge_project = ra.forge_project
          ORDER BY ri2.gathered_at DESC
          LIMIT 1
        ) as latest_summary
      FROM recon_analysis ra
      JOIN recon_intel ri ON ra.intel_id = ri.id
      WHERE ra.forge_project IS NOT NULL
      GROUP BY ra.forge_project
      ORDER BY last_mention DESC
      LIMIT ?
    `;

    const rows = db.prepare(sql).all(parseInt(limit) || 10);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
