// Creates the core tables (users, transactions) if they don't exist yet.
// A brand-new Railway Postgres is empty, and database.sql is git-ignored,
// so the server sets these up itself on first start. Safe to run every boot.

async function ensureCoreTables(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      email VARCHAR(150) UNIQUE NOT NULL,
      password VARCHAR(255) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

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

module.exports = { ensureCoreTables };
