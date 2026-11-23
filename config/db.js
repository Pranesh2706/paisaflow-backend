const { Pool } = require("pg");

// Where the database lives decides how we connect:
//   - Railway / Neon / any cloud: one DATABASE_URL (Railway injects it for you).
//   - Your laptop: the separate DB_* values from .env, as before.
//
// SSL is picked automatically from the DATABASE_URL host, or forced with DB_SSL:
//   DB_SSL=false      -> no SSL (Railway private network, local Postgres)
//   DB_SSL=no-verify  -> SSL without cert check (Railway public proxy *.rlwy.net)
//   DB_SSL=true       -> SSL with full cert check (Neon, Supabase, RDS...)

function sslFor(connectionString) {
  const forced = (process.env.DB_SSL || "").trim().toLowerCase();
  if (forced === "false" || forced === "off") return false;
  if (forced === "no-verify") return { rejectUnauthorized: false };
  if (forced === "true" || forced === "on") return { rejectUnauthorized: true };

  let host = "";
  try {
    host = new URL(connectionString).hostname;
  } catch {
    // Unparseable URL: let pg report the real error on first query.
  }
  if (!host || host === "localhost" || host === "127.0.0.1") return false;
  if (host.endsWith(".railway.internal")) return false; // private network, no TLS
  if (host.endsWith(".rlwy.net")) return { rejectUnauthorized: false }; // self-signed proxy cert
  return { rejectUnauthorized: true };
}

const common = {
  max: Number(process.env.DB_POOL_MAX) || 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
};

const pool = process.env.DATABASE_URL
  ? new Pool({
      ...common,
      connectionString: process.env.DATABASE_URL,
      ssl: sslFor(process.env.DATABASE_URL),
    })
  : new Pool({
      ...common,
      host: process.env.DB_HOST || "localhost",
      port: Number(process.env.DB_PORT) || 5432,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
    });

// An idle client losing its connection shouldn't crash the whole server.
pool.on("error", (err) => {
  console.error("Unexpected PostgreSQL error:", err.message);
});

module.exports = pool;
