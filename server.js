require("dotenv").config();
const express = require("express");
const cors = require("cors");
const pool = require("./config/db");
const authRoutes = require("./routes/authRoutes");
const transactionRoutes = require("./routes/transactionRoutes");
const financeRoutes = require("./routes/finance");
const scanRoutes = require("./routes/scan");
const aiRoutes = require("./routes/ai");

if (!process.env.JWT_SECRET) {
  console.error(
    "JWT_SECRET is missing in .env. Add it and restart the server.",
  );
  process.exit(1);
}

const app = express();

// Temporary: prints every request so we can see if the phone reaches the server
app.use((req, res, next) => {
  console.log(new Date().toLocaleTimeString(), req.method, req.url);
  next();
});

// Frontend addresses allowed to call this API (comma-separated in .env).
// 5173 = npm run dev, 4173 = npm run preview (used to test offline mode).
// The mobile app sends no browser "origin", so it is always allowed.
const allowedOrigins = (
  process.env.CLIENT_URL || "http://localhost:5173,http://localhost:4173"
)
  .split(",")
  .map((o) => o.trim());
app.use(cors({ origin: allowedOrigins }));
app.use(express.json({ limit: "100kb" }));

// Quick check: is the server up and can it reach PostgreSQL?
app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok", db: "connected" });
  } catch (err) {
    res
      .status(500)
      .json({ status: "error", db: "disconnected", message: err.message });
  }
});

app.use("/api/auth", authRoutes);
app.use("/api/transactions", transactionRoutes);
// Transactions, categories, budgets, goals, recurring, profile, settings.
// Creates its tables in PostgreSQL automatically on first start.
app.use("/api/finance", financeRoutes(pool));
// Bill scanning for the mobile app (reads the photo with OCR on this server).
app.use("/api/scan", scanRoutes());
// PaisaFlow AI: insights + chat (needs GEMINI_API_KEY in .env).
app.use("/api/ai", aiRoutes(pool));

// Unknown routes
app.use((req, res) => res.status(404).json({ message: "Route not found" }));

// Any unexpected error (bad JSON body included)
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ message: "Request body is not valid JSON." });
  }
  console.error(err);
  res.status(500).json({ message: "Something went wrong on the server" });
});

const PORT = process.env.PORT || 5000;
// "0.0.0.0" lets your phone (on the same Wi-Fi) reach this server.
app.listen(PORT, "0.0.0.0", async () => {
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
