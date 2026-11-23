// Creates the PaisaFlow finance tables in PostgreSQL if they don't exist yet.
// Safe to run on every server start.
//
// It looks at your existing "users" table first, so the new tables use the
// same id type (integer, bigint or uuid) and the password column is found
// automatically for the "change password" feature.

const DEFAULT_CATEGORIES = [
  ["Salary", "income", "Briefcase", "#10b981"],
  ["Freelance", "income", "Laptop", "#34d399"],
  ["Other Income", "income", "PiggyBank", "#6ee7b7"],
  ["Food & Dining", "expense", "Utensils", "#f59e0b"],
  ["Groceries", "expense", "ShoppingCart", "#fbbf24"],
  ["Transportation", "expense", "Car", "#60a5fa"],
  ["Shopping", "expense", "ShoppingBag", "#f472b6"],
  ["Rent", "expense", "Home", "#a78bfa"],
  ["Utilities", "expense", "Zap", "#818cf8"],
  ["Healthcare", "expense", "HeartPulse", "#f87171"],
  ["Entertainment", "expense", "Film", "#c084fc"],
  ["Education", "expense", "GraduationCap", "#38bdf8"],
  ["Others", "expense", "Wallet", "#94a3b8"],
];

const DEFAULT_SETTINGS = {
  currency: "INR",
  dateFormat: "DD MMM YYYY",
  budgetAlertPercent: 80,
  openingBalance: 0,
};

async function inspectUsers(pool) {
  const { rows } = await pool.query(
    `SELECT column_name, data_type
       FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'users'`
  );
  if (!rows.length) {
    throw new Error('PaisaFlow finance: no "users" table found. Create your users table first.');
  }
  const cols = Object.fromEntries(rows.map((r) => [r.column_name, r.data_type]));
  const idType = { integer: "INTEGER", bigint: "BIGINT", uuid: "UUID", text: "TEXT", "character varying": "TEXT" }[cols.id];
  if (!idType) throw new Error(`PaisaFlow finance: unsupported users.id type "${cols.id}".`);
  const passwordColumn = ["password", "password_hash", "hashed_password", "passwordhash"].find((c) => cols[c]);
  return { idType, passwordColumn, hasName: Boolean(cols.name) };
}

async function ensureSchema(pool) {
  // Fresh database (e.g. new Railway Postgres): create users/transactions first.
  await require("../config/initDb").ensureCoreTables(pool);
  const info = await inspectUsers(pool);
  const uid = `user_id ${info.idType} NOT NULL REFERENCES users(id) ON DELETE CASCADE`;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS fin_categories (
      id BIGSERIAL PRIMARY KEY,
      ${uid},
      name VARCHAR(40) NOT NULL,
      type VARCHAR(10) NOT NULL CHECK (type IN ('income','expense')),
      icon VARCHAR(30) NOT NULL DEFAULT 'Wallet',
      color VARCHAR(9) NOT NULL DEFAULT '#94a3b8',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS fin_categories_user_name ON fin_categories (user_id, lower(name));

    CREATE TABLE IF NOT EXISTS fin_transactions (
      id BIGSERIAL PRIMARY KEY,
      ${uid},
      name VARCHAR(80) NOT NULL,
      amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      type VARCHAR(10) NOT NULL CHECK (type IN ('income','expense')),
      category VARCHAR(40) NOT NULL DEFAULT 'Others',
      date DATE NOT NULL,
      payment_method VARCHAR(20),
      note VARCHAR(200),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS fin_transactions_user_date ON fin_transactions (user_id, date DESC);

    CREATE TABLE IF NOT EXISTS fin_budgets (
      id BIGSERIAL PRIMARY KEY,
      ${uid},
      category VARCHAR(40) NOT NULL,
      limit_amount NUMERIC(14,2) NOT NULL CHECK (limit_amount > 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (user_id, category)
    );

    CREATE TABLE IF NOT EXISTS fin_goals (
      id BIGSERIAL PRIMARY KEY,
      ${uid},
      name VARCHAR(60) NOT NULL,
      target NUMERIC(14,2) NOT NULL CHECK (target > 0),
      saved NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (saved >= 0),
      deadline DATE,
      icon VARCHAR(30) NOT NULL DEFAULT 'Target',
      color VARCHAR(9) NOT NULL DEFAULT '#a5a0ff',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS fin_recurring (
      id BIGSERIAL PRIMARY KEY,
      ${uid},
      name VARCHAR(80) NOT NULL,
      amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      type VARCHAR(10) NOT NULL CHECK (type IN ('income','expense')),
      category VARCHAR(40) NOT NULL DEFAULT 'Others',
      frequency VARCHAR(10) NOT NULL CHECK (frequency IN ('weekly','monthly','quarterly','yearly')),
      next_date DATE NOT NULL,
      payment_method VARCHAR(20),
      active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS fin_profiles (
      user_id ${info.idType} PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      phone VARCHAR(20),
      occupation VARCHAR(60),
      city VARCHAR(40),
      monthly_income NUMERIC(14,2),
      settings JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  return info;
}

// Gives a new user the starter categories (only if they have none).
async function seedCategories(db, userId) {
  const { rows } = await db.query("SELECT 1 FROM fin_categories WHERE user_id = $1 LIMIT 1", [userId]);
  if (rows.length) return;
  const values = [];
  const params = [];
  DEFAULT_CATEGORIES.forEach(([name, type, icon, color], i) => {
    const b = i * 5;
    values.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5})`);
    params.push(userId, name, type, icon, color);
  });
  await db.query(
    `INSERT INTO fin_categories (user_id, name, type, icon, color) VALUES ${values.join(",")}
     ON CONFLICT DO NOTHING`,
    params
  );
}

module.exports = { ensureSchema, seedCategories, DEFAULT_SETTINGS };
