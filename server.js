require("dotenv").config();
const express = require("express");
const cors = require("cors");
const pool = require("./config/db");
const authRoutes = require("./routes/authRoutes");
const transactionRoutes = require("./routes/transactionRoutes");
const financeRoutes = require("./routes/finance");
const scanRoutes = require("./routes/scan");
const aiRoutes = require("./routes/ai");
const { protect } = require("./middleware/authMiddleware");

const isProd = process.env.NODE_ENV === "production";

if (!process.env.JWT_SECRET) {
  console.error("JWT_SECRET is missing. Add it to .env (or Railway Variables) and restart.");
  process.exit(1);
}
if (isProd && !process.env.DATABASE_URL && !process.env.DB_HOST) {
  console.error("No database configured. Set DATABASE_URL (Railway: reference your Postgres service).");
  process.exit(1);
}

const app = express();
// Railway/Render sit behind a proxy: needed for correct req.ip / https detection.
app.set("trust proxy", 1);
app.disable("x-powered-by");

// Request log while developing (phone reaching the server?). Quiet in production.
if (!isProd || process.env.LOG_REQUESTS === "true") {
  app.use((req, res, next) => {
    console.log(new Date().toLocaleTimeString(), req.method, req.url);
    next();
  });
}

// Frontend addresses allowed to call this API (comma-separated CLIENT_URL).
// 5173 = npm run dev, 4173 = npm run preview. A "*" works as a wildcard, e.g.
//   CLIENT_URL=https://paisaflow.vercel.app,https://paisaflow-*.vercel.app
// The mobile app sends no browser "origin", so it is always allowed.
const allowedOrigins = (
  process.env.CLIENT_URL || "http://localhost:5173,http://localhost:4173"
)
  .split(",")
  .map((o) => o.trim().replace(/\/+$/, ""))
  .filter(Boolean)
  .map((o) =>
    o.includes("*")
      ? new RegExp("^" + o.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^.]*") + "$")
      : o,
  );
app.use(cors({ origin: allowedOrigins }));
app.use(express.json({ limit: "100kb" }));

app.get("/", (req, res) => res.json({ name: "PaisaFlow API", health: "/api/health" }));

// Health check (Railway uses this before switching traffic to a new deploy).
// 200 = server up and PostgreSQL reachable; 503 = DB down.
app.get("/api/health", async (req, res) => {
  const started = Date.now();
  try {
    await pool.query("SELECT 1");
    res.json({
      status: "ok",
      db: "connected",
      dbLatencyMs: Date.now() - started,
      uptimeSec: Math.round(process.uptime()),
      ai: Boolean(process.env.GEMINI_API_KEY),
      env: process.env.NODE_ENV || "development",
    });
  } catch (err) {
    res.status(503).json({
      status: "error",
      db: "disconnected",
      // Don't leak connection details in production.
      message: isProd ? "Database unreachable" : err.message,
    });
  }
});

app.use("/api/auth", authRoutes);

// LEGACY: the first version of the transactions API (table "transactions").
// The web app does NOT use it any more; it uses /api/finance/transactions
// (table "fin_transactions"). Kept only so older app builds keep working.
// Make new changes in routes/finance.js, not here.
app.use("/api/transactions", transactionRoutes);

// Every route below uses the same login check (protect), which also rejects
// tokens from before a password change.
// Transactions, categories, budgets, goals, recurring, profile, settings.
// Creates its tables in PostgreSQL automatically on first start.
app.use("/api/finance", financeRoutes(pool, { auth: protect }));
// Bill scanning for the mobile app (reads the photo with OCR on this server).
app.use("/api/scan", scanRoutes({ auth: protect }));
// PaisaFlow AI: insights + chat (needs GEMINI_API_KEY in .env).
app.use("/api/ai", aiRoutes(pool, { auth: protect }));

// Unknown routes
app.use((req, res) => res.status(404).json({ message: "Route not found" }));

// Any unexpected error (bad JSON body included).
// Express needs all 4 parameters to treat this as an error handler.
app.use((err, req, res, _next) => {
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ message: "Request body is not valid JSON." });
  }
  console.error(err);
  res.status(500).json({ message: "Something went wrong on the server" });
});

const PORT = Number(process.env.PORT) || 5000;
// "0.0.0.0" lets your phone (same Wi-Fi) and Railway's router reach this server.
const server = app.listen(PORT, "0.0.0.0", async () => {
  console.log(`PaisaFlow API running on http://localhost:${PORT}`);
  console.log(
    process.env.GEMINI_API_KEY
      ? `PaisaFlow AI is on (${process.env.GEMINI_MODEL || "gemini-3.6-flash"})`
      : "PaisaFlow AI is off: add GEMINI_API_KEY to .env to switch it on",
  );
  try {
    await pool.query("SELECT 1");
    console.log("Connected to PostgreSQL");
  } catch (err) {
    console.error("Could not connect to PostgreSQL:", err.message);
  }
});

// Railway sends SIGTERM on every redeploy: finish open requests, close the DB pool.
function shutdown(signal) {
  console.log(`${signal} received, shutting down...`);
  server.close(() => {
    pool.end().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
