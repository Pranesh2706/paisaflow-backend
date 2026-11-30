// Creates the core tables (users, transactions) if they don't exist yet.
// A brand-new Railway Postgres is empty, and database.sql is git-ignored,
// so the server sets these up itself on first start. Safe to run every boot.
//
// The work runs only once per server process (the promise is reused), so it is
// safe to call from several places at the same time. If it fails (e.g. the
// database is down at boot) the next call tries again.

let ready = null;

async function createCoreTables(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      email VARCHAR(150) UNIQUE NOT NULL,
      password VARCHAR(255) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    -- Logins issued before this time are rejected (set when the password changes).
    ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;

    CREATE TABLE IF NOT EXISTS transactions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type VARCHAR(20) NOT NULL CHECK (type IN ('income', 'expense')),
      amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
      category VARCHAR(100) NOT NULL,
      description TEXT,
      payment_method VARCHAR(50),
      transaction_date DATE NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_transactions_user_date
      ON transactions(user_id, transaction_date);
  `);
}

function ensureCoreTables(pool) {
  if (!ready) {
    ready = createCoreTables(pool).catch((err) => {
      ready = null; // try again on the next call
      throw err;
    });
  }
  return ready;
}

module.exports = { ensureCoreTables };
