// PaisaFlow AI: smart insights and a chat assistant, powered by Google Gemini.
// The AI only sees a summary of the logged-in user's own data.
//
// Mount in server.js:
//   app.use("/api/ai", require("./routes/ai")(pool));

const express = require("express");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const { ask, parseJSON, isEnabled, AIError, model } = require("../finance/gemini");
const { todayIST, monthIST, SQL_TODAY_IST } = require("../utils/time");

function defaultAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ message: "Please log in." });
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.user = payload.user || payload;
    next();
  } catch {
    res.status(401).json({ message: "Your session has expired. Please log in again." });
  }
}
const userIdOf = (req) => req.user?.id ?? req.user?.userId ?? req.user?.user_id ?? req.user?.sub ?? req.userId;

// Simple per-user limit so one person can't use up the free AI quota.
// Kept in memory: it resets when the server restarts, which is fine here.
const hits = new Map(); // "path:userId" -> timestamps of recent requests
const LONGEST_WINDOW_MS = 60_000; // the longest window used below

// Every 5 minutes, forget users who haven't used the AI recently,
// so the Map doesn't keep growing forever.
setInterval(() => {
  const now = Date.now();
  for (const [key, list] of hits) {
    if (!list.length || now - list[list.length - 1] >= LONGEST_WINDOW_MS) hits.delete(key);
  }
  for (const [uid, entry] of insightCache) {
    if (now - entry.at >= INSIGHT_TTL_MS) insightCache.delete(uid);
  }
}, 5 * 60_000).unref(); // unref: don't keep the process alive just for this

function rateLimit(limit, windowMs) {
  return (req, res, next) => {
    const key = `${req.path}:${req.uid}`;
    const now = Date.now();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= limit) return res.status(429).json({ message: "You're asking very fast. Please wait a moment and try again." });
    list.push(now);
    hits.set(key, list);
    next();
  };
}

const inr = (n) => `₹${Math.round(Number(n) || 0).toLocaleString("en-IN")}`;

// Builds a compact, readable summary of the user's money for the AI.
async function buildContext(pool, uid) {
  const q = (sql, params = [uid]) => pool.query(sql, params).then((r) => r.rows);
  const [months, cats, recent, budgets, goals, recurring, profile] = await Promise.all([
    q(`SELECT to_char(date, 'YYYY-MM') AS m,
              SUM(CASE WHEN type='income' THEN amount ELSE 0 END)::float8 AS income,
              SUM(CASE WHEN type='expense' THEN amount ELSE 0 END)::float8 AS expense,
              COUNT(*)::int AS n
         FROM fin_transactions WHERE user_id=$1 AND date >= (date_trunc('month', ${SQL_TODAY_IST}) - interval '11 months')
        GROUP BY 1 ORDER BY 1`),
    q(`SELECT to_char(date, 'YYYY-MM') AS m, category, SUM(amount)::float8 AS total, COUNT(*)::int AS n
         FROM fin_transactions WHERE user_id=$1 AND type='expense' AND date >= (date_trunc('month', ${SQL_TODAY_IST}) - interval '2 months')
        GROUP BY 1, 2 ORDER BY 1, 3 DESC`),
    q(`SELECT to_char(date, 'YYYY-MM-DD') AS d, name, type, category, amount::float8 AS amount, payment_method AS pm
         FROM fin_transactions WHERE user_id=$1 ORDER BY date DESC, created_at DESC LIMIT 60`),
    q(`SELECT category, limit_amount::float8 AS lim FROM fin_budgets WHERE user_id=$1`),
    q(`SELECT name, target::float8 AS target, saved::float8 AS saved, to_char(deadline,'YYYY-MM-DD') AS deadline FROM fin_goals WHERE user_id=$1`),
    q(`SELECT name, type, amount::float8 AS amount, frequency, to_char(next_date,'YYYY-MM-DD') AS next, active FROM fin_recurring WHERE user_id=$1`),
    q(`SELECT COALESCE(settings->>'openingBalance','0')::float8 AS opening, COALESCE(settings->>'currency','INR') AS currency
         FROM fin_profiles WHERE user_id=$1`),
  ]);
  const thisMonth = monthIST(); // Indian time, not the server's UTC
  const spentThisMonth = Object.fromEntries(cats.filter((c) => c.m === thisMonth).map((c) => [c.category, c.total]));
  const allTime = await q(
    `SELECT COALESCE(SUM(CASE WHEN type='income' THEN amount ELSE -amount END),0)::float8 AS net FROM fin_transactions WHERE user_id=$1`
  );

  const lines = [];
  lines.push(`Today: ${todayIST()}. Currency: ${profile[0]?.currency || "INR"}.`);
  lines.push(`Current balance (opening + all income - all expenses): ${inr((profile[0]?.opening || 0) + allTime[0].net)}.`);
  lines.push("\nMonthly totals (month | income | expenses | savings | transactions):");
  months.forEach((m) => lines.push(`${m.m} | ${inr(m.income)} | ${inr(m.expense)} | ${inr(m.income - m.expense)} | ${m.n}`));
  lines.push("\nExpenses by category, last 3 months (month | category | total | count):");
  cats.forEach((c) => lines.push(`${c.m} | ${c.category} | ${inr(c.total)} | ${c.n}`));
  lines.push("\nMonthly budgets (category | limit | spent this month):");
  budgets.forEach((b) => lines.push(`${b.category} | ${inr(b.lim)} | ${inr(spentThisMonth[b.category] || 0)}`));
  lines.push("\nSavings goals (name | saved | target | deadline):");
  goals.forEach((g) => lines.push(`${g.name} | ${inr(g.saved)} | ${inr(g.target)} | ${g.deadline || "none"}`));
  lines.push("\nRecurring bills/income (name | type | amount | frequency | next date | active):");
  recurring.forEach((r) => lines.push(`${r.name} | ${r.type} | ${inr(r.amount)} | ${r.frequency} | ${r.next} | ${r.active}`));
  lines.push("\nLatest 60 transactions (date | title | type | category | amount | paid via):");
  recent.forEach((t) => lines.push(`${t.d} | ${t.name} | ${t.type} | ${t.category} | ${inr(t.amount)} | ${t.pm || "-"}`));

  return { text: lines.join("\n"), empty: recent.length === 0 };
}

const TONES = ["good", "warn", "alert", "tip"];
const INSIGHT_TTL_MS = 6 * 3600_000; // reuse insights for 6 hours if data is unchanged
const insightCache = new Map(); // uid -> { hash, at, data }

module.exports = function aiRoutes(pool, options = {}) {
  if (!pool || typeof pool.query !== "function") throw new Error("aiRoutes(pool): pass your pg Pool.");
  const router = express.Router();
  router.use(options.auth || defaultAuth);
  router.use((req, res, next) => {
    req.uid = userIdOf(req);
    if (req.uid == null) return res.status(401).json({ message: "Please log in." });
    next();
  });

  router.get("/status", (req, res) => res.json({ enabled: isEnabled(), model: isEnabled() ? model() : null }));

  // ---- Smart insights for the Home screen
  router.get("/insights", rateLimit(10, 60_000), async (req, res) => {
    const ctx = await buildContext(pool, req.uid);
    if (ctx.empty) {
      return res.json({
        insights: [{ emoji: "👋", title: "Welcome to PaisaFlow", text: "Add or scan a few bills and I'll start spotting patterns in your spending.", tone: "tip" }],
        cached: false,
      });
    }
    // Same data as last time? Reuse the answer for 6 hours (saves free AI quota).
    const hash = crypto.createHash("sha1").update(ctx.text.replace(/^Today:.*$/m, "")).digest("hex");
    const hit = insightCache.get(req.uid);
    if (hit && hit.hash === hash && Date.now() - hit.at < INSIGHT_TTL_MS && req.query.fresh !== "1") {
      return res.json({ insights: hit.data, cached: true });
    }
    const reply = await ask({
      system:
        "You are PaisaFlow's money coach for a user in India. Look at their data and give 3 short, specific, useful insights. " +
        "Use real numbers from the data (₹ with Indian digit grouping). Compare with earlier months when possible. " +
        "Cover: one thing going well, one thing to watch (overspending, budgets near limit, bills due), and one practical tip to save money. " +
        'Reply ONLY with JSON: {"insights":[{"emoji":"one emoji","title":"max 6 words","text":"max 25 words","tone":"good|warn|alert|tip"}]}',
      turns: [{ role: "user", text: ctx.text }],
      maxTokens: 700,
    });
    const parsed = parseJSON(reply);
    const insights = (Array.isArray(parsed) ? parsed : parsed.insights || [])
      .filter((i) => i && i.title && i.text)
      .slice(0, 4)
      .map((i) => ({
        emoji: String(i.emoji || "💡").slice(0, 4),
        title: String(i.title).slice(0, 60),
        text: String(i.text).slice(0, 220),
        tone: TONES.includes(i.tone) ? i.tone : "tip",
      }));
    if (!insights.length) throw new AIError("The AI didn't return any insights. Please try again.");
    insightCache.set(req.uid, { hash, at: Date.now(), data: insights });
    res.json({ insights, cached: false });
  });

  // ---- Chat assistant
  router.post("/chat", rateLimit(15, 60_000), async (req, res) => {
    const raw = Array.isArray(req.body?.messages) ? req.body.messages : [];
    const turns = raw
      .filter((m) => m && typeof m.text === "string" && m.text.trim())
      .slice(-12)
      .map((m) => ({ role: m.role === "assistant" || m.role === "model" ? "model" : "user", text: m.text.trim().slice(0, 1000) }));
    while (turns.length && turns[0].role !== "user") turns.shift();
    if (!turns.length || turns[turns.length - 1].role !== "user") {
      return res.status(400).json({ message: "Please type a question." });
    }
    const ctx = await buildContext(pool, req.uid);
    const reply = await ask({
      system:
        "You are PaisaFlow AI, a friendly personal finance assistant inside the PaisaFlow app (India). " +
        "Answer using ONLY the user's data below; if the data doesn't contain the answer, say so. Do the maths carefully. " +
        "Keep answers short (under 120 words), use ₹ with Indian number grouping, and simple bullet points when listing. " +
        "Reply in the same language the user writes in (English, Tamil, Tanglish, Hindi...). " +
        "You can't add, edit or delete data; tell the user which screen to use instead. " +
        "Give general money tips, but don't recommend specific stocks, funds or loans.\n\n" +
        "USER'S DATA:\n" +
        ctx.text,
      turns,
      maxTokens: 800,
    });
    res.json({ reply });
  });

  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err instanceof AIError) return res.status(err.status).json({ message: err.message });
    console.error("PaisaFlow AI error:", err);
    res.status(500).json({ message: "The AI assistant had a problem. Please try again." });
  });

  return router;
};
