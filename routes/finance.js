// PaisaFlow finance API: transactions, categories, budgets, goals,
// recurring payments, profile, settings, password change and reset.
//
// Mount it in your server file (server.js does this):
//   const financeRoutes = require("./routes/finance");
//   app.use("/api/finance", financeRoutes(pool, { auth: yourAuthMiddleware }));

const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { ensureSchema, seedCategories, DEFAULT_SETTINGS } = require("../finance/schema");
const { passwordProblem } = require("../utils/password");
const { createToken } = require("../utils/token");
const { passwordLimiter } = require("../middleware/rateLimits");

// ---------------------------------------------------------------- validation
class ValidationError extends Error {
  constructor(field, message) {
    super(message);
    this.status = 400;
    this.errors = { [field]: message };
  }
}

const v = {
  text: (max, { required = false } = {}) => (val, field) => {
    const s = val == null ? "" : String(val).trim();
    if (required && !s) throw new ValidationError(field, `${field} is required.`);
    if (s.length > max) throw new ValidationError(field, `${field} must be at most ${max} characters.`);
    return s || null;
  },
  money: ({ min = 0, allowZero = false, nullable = false } = {}) => (val, field) => {
    if (nullable && (val === null || val === "" || val === undefined)) return null;
    const n = Number(val);
    if (!Number.isFinite(n) || n < min || (!allowZero && n <= 0) || n > 1e12) {
      throw new ValidationError(field, `${field} must be a valid amount.`);
    }
    return Math.round(n * 100) / 100;
  },
  oneOf: (...options) => (val, field) => {
    if (!options.includes(val)) throw new ValidationError(field, `${field} must be one of: ${options.join(", ")}.`);
    return val;
  },
  date: ({ nullable = false } = {}) => (val, field) => {
    if (nullable && (val === null || val === "" || val === undefined)) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(val)) || Number.isNaN(Date.parse(val))) {
      throw new ValidationError(field, `${field} must be a date like 2026-11-14.`);
    }
    return val;
  },
  bool: () => (val) => Boolean(val),
  color: () => (val, field) => {
    if (!/^#[0-9a-fA-F]{6}$/.test(String(val))) throw new ValidationError(field, `${field} must be a colour like #10b981.`);
    return val;
  },
  icon: () => (val, field) => {
    if (!/^[A-Za-z0-9]{1,30}$/.test(String(val))) throw new ValidationError(field, `${field} is not a valid icon name.`);
    return val;
  },
};

// ---------------------------------------------------------------- collections
// "fields" maps the frontend's camelCase names to database columns.
const TX_TYPE = v.oneOf("income", "expense");
const PAYMENT = v.text(20);

const COLLECTIONS = {
  transactions: {
    table: "fin_transactions",
    select: `id::text AS id, name, amount::float8 AS amount, type, category,
             to_char(date, 'YYYY-MM-DD') AS date, payment_method AS "paymentMethod",
             note, created_at AS "createdAt"`,
    order: "date DESC, created_at DESC",
    fields: {
      name: { col: "name", check: v.text(80, { required: true }), required: true },
      amount: { col: "amount", check: v.money(), required: true },
      type: { col: "type", check: TX_TYPE, required: true },
      category: { col: "category", check: v.text(40, { required: true }), required: true },
      date: { col: "date", check: v.date(), required: true },
      paymentMethod: { col: "payment_method", check: PAYMENT },
      note: { col: "note", check: v.text(200) },
    },
  },
  categories: {
    table: "fin_categories",
    select: `id::text AS id, name, type, icon, color, created_at AS "createdAt"`,
    order: "type, name",
    fields: {
      name: { col: "name", check: v.text(40, { required: true }), required: true },
      type: { col: "type", check: TX_TYPE, required: true },
      icon: { col: "icon", check: v.icon() },
      color: { col: "color", check: v.color() },
    },
  },
  budgets: {
    table: "fin_budgets",
    select: `id::text AS id, category, limit_amount::float8 AS "limit", created_at AS "createdAt"`,
    order: "category",
    fields: {
      category: { col: "category", check: v.text(40, { required: true }), required: true },
      limit: { col: "limit_amount", check: v.money(), required: true },
    },
  },
  goals: {
    table: "fin_goals",
    select: `id::text AS id, name, target::float8 AS target, saved::float8 AS saved,
             to_char(deadline, 'YYYY-MM-DD') AS deadline, icon, color, created_at AS "createdAt"`,
    order: "created_at DESC",
    fields: {
      name: { col: "name", check: v.text(60, { required: true }), required: true },
      target: { col: "target", check: v.money(), required: true },
      saved: { col: "saved", check: v.money({ allowZero: true }) },
      deadline: { col: "deadline", check: v.date({ nullable: true }) },
      icon: { col: "icon", check: v.icon() },
      color: { col: "color", check: v.color() },
    },
  },
  recurring: {
    table: "fin_recurring",
    select: `id::text AS id, name, amount::float8 AS amount, type, category, frequency,
             to_char(next_date, 'YYYY-MM-DD') AS "nextDate", payment_method AS "paymentMethod",
             active, created_at AS "createdAt"`,
    order: "next_date",
    fields: {
      name: { col: "name", check: v.text(80, { required: true }), required: true },
      amount: { col: "amount", check: v.money(), required: true },
      type: { col: "type", check: TX_TYPE, required: true },
      category: { col: "category", check: v.text(40, { required: true }), required: true },
      frequency: { col: "frequency", check: v.oneOf("weekly", "monthly", "quarterly", "yearly"), required: true },
      nextDate: { col: "next_date", check: v.date(), required: true },
      paymentMethod: { col: "payment_method", check: PAYMENT },
      active: { col: "active", check: v.bool() },
    },
  },
};

// Turns a request body into { columns, values } using the collection's rules.
function readBody(config, body = {}, { partial }) {
  const columns = [];
  const values = [];
  for (const [key, f] of Object.entries(config.fields)) {
    if (!(key in body)) {
      if (!partial && f.required) throw new ValidationError(key, `${key} is required.`);
      continue;
    }
    columns.push(f.col);
    values.push(f.check(body[key], key));
  }
  if (!columns.length) throw new ValidationError("body", "Nothing to save.");
  return { columns, values };
}

// ---------------------------------------------------------------- auth
// Uses your own auth middleware if you pass one; otherwise checks the JWT itself.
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

// ---------------------------------------------------------------- router
module.exports = function financeRoutes(pool, options = {}) {
  if (!pool || typeof pool.query !== "function") {
    throw new Error("financeRoutes(pool): pass your pg Pool, e.g. financeRoutes(pool).");
  }

  const router = express.Router();
  const auth = options.auth || defaultAuth;

  // Create tables once, before the first request is handled.
  const ready = ensureSchema(pool).catch((err) => {
    console.error("PaisaFlow finance tables could not be created:", err.message);
    throw err;
  });

  router.use(async (req, res, next) => {
    try {
      req.finance = await ready;
      next();
    } catch (err) {
      next(err);
    }
  });
  router.use(auth);
  router.use((req, res, next) => {
    req.uid = userIdOf(req);
    if (req.uid == null) return res.status(401).json({ message: "Please log in." });
    next();
  });

  const validId = (id) => /^\d{1,18}$/.test(String(id));

  async function getProfile(db, userId, hasName) {
    const { rows } = await db.query(
      `SELECT ${hasName ? "u.name" : "NULL"} AS name, p.phone, p.occupation, p.city,
              p.monthly_income::float8 AS "monthlyIncome", COALESCE(p.settings, '{}'::jsonb) AS settings
         FROM users u LEFT JOIN fin_profiles p ON p.user_id = u.id
        WHERE u.id = $1`,
      [userId]
    );
    const row = rows[0] || {};
    const { settings = {}, ...profile } = row;
    return { profile, settings: { ...DEFAULT_SETTINGS, ...settings } };
  }

  // ---- everything the app needs in one request
  router.get("/bootstrap", async (req, res) => {
    await seedCategories(pool, req.uid);
    const out = {};
    for (const [name, c] of Object.entries(COLLECTIONS)) {
      const { rows } = await pool.query(`SELECT ${c.select} FROM ${c.table} WHERE user_id = $1 ORDER BY ${c.order}`, [req.uid]);
      out[name] = rows;
    }
    Object.assign(out, await getProfile(pool, req.uid, req.finance.hasName));
    res.json(out);
  });

  // ---- profile
  router.put("/profile", async (req, res) => {
    const b = req.body || {};
    const name = "name" in b ? v.text(60, { required: true })(b.name, "name") : undefined;
    const phone = "phone" in b ? v.text(20)(b.phone, "phone") : undefined;
    if (phone && !/^[+\d][\d\s-]{6,19}$/.test(phone)) throw new ValidationError("phone", "Enter a valid phone number.");
    const occupation = "occupation" in b ? v.text(60)(b.occupation, "occupation") : undefined;
    const city = "city" in b ? v.text(40)(b.city, "city") : undefined;
    const monthlyIncome = "monthlyIncome" in b ? v.money({ allowZero: true, nullable: true })(b.monthlyIncome, "monthlyIncome") : undefined;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (name !== undefined && req.finance.hasName) {
        await client.query("UPDATE users SET name = $1 WHERE id = $2", [name, req.uid]);
      }
      await client.query(
        `INSERT INTO fin_profiles (user_id, phone, occupation, city, monthly_income)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (user_id) DO UPDATE SET
           phone = CASE WHEN $6 THEN EXCLUDED.phone ELSE fin_profiles.phone END,
           occupation = CASE WHEN $7 THEN EXCLUDED.occupation ELSE fin_profiles.occupation END,
           city = CASE WHEN $8 THEN EXCLUDED.city ELSE fin_profiles.city END,
           monthly_income = CASE WHEN $9 THEN EXCLUDED.monthly_income ELSE fin_profiles.monthly_income END,
           updated_at = now()`,
        [req.uid, phone ?? null, occupation ?? null, city ?? null, monthlyIncome ?? null,
          phone !== undefined, occupation !== undefined, city !== undefined, monthlyIncome !== undefined]
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    res.json((await getProfile(pool, req.uid, req.finance.hasName)).profile);
  });

  // ---- settings
  router.put("/settings", async (req, res) => {
    const b = req.body || {};
    const next = {};
    if ("currency" in b) next.currency = v.oneOf("INR", "USD", "EUR", "GBP", "AED", "SGD")(b.currency, "currency");
    if ("dateFormat" in b) next.dateFormat = v.oneOf("DD MMM YYYY", "DD/MM/YYYY", "YYYY-MM-DD")(b.dateFormat, "dateFormat");
    if ("budgetAlertPercent" in b) {
      const n = Number(b.budgetAlertPercent);
      if (!(n >= 50 && n <= 100)) throw new ValidationError("budgetAlertPercent", "Budget alert must be between 50 and 100.");
      next.budgetAlertPercent = Math.round(n);
    }
    if ("openingBalance" in b) {
      const n = Number(b.openingBalance);
      if (!Number.isFinite(n) || Math.abs(n) > 1e12) throw new ValidationError("openingBalance", "Enter a valid opening balance.");
      next.openingBalance = Math.round(n * 100) / 100;
    }
    const { rows } = await pool.query(
      `INSERT INTO fin_profiles (user_id, settings) VALUES ($1, $2::jsonb)
       ON CONFLICT (user_id) DO UPDATE SET settings = fin_profiles.settings || EXCLUDED.settings, updated_at = now()
       RETURNING settings`,
      [req.uid, JSON.stringify(next)]
    );
    res.json({ ...DEFAULT_SETTINGS, ...rows[0].settings });
  });

  // ---- change password
  // Same rules as sign-up (8+ characters, max 72 bytes). Logs out every other
  // device: tokens issued before the change stop working, and this device gets
  // a fresh token in the reply so it stays logged in.
  router.put("/password", passwordLimiter, async (req, res) => {
    const col = req.finance.passwordColumn;
    if (!col) return res.status(501).json({ message: "Password column not found in the users table." });
    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== "string" || !currentPassword) {
      throw new ValidationError("currentPassword", "Enter your current password.");
    }
    const problem = passwordProblem(newPassword);
    if (problem) throw new ValidationError("newPassword", problem);
    if (newPassword === currentPassword) {
      throw new ValidationError("newPassword", "New password must be different from the current one.");
    }
    const { rows } = await pool.query(`SELECT ${col} AS hash FROM users WHERE id = $1`, [req.uid]);
    if (!rows[0] || !(await bcrypt.compare(currentPassword, rows[0].hash))) {
      throw new ValidationError("currentPassword", "Current password is incorrect.");
    }
    const hash = await bcrypt.hash(newPassword, 10);
    // Whole seconds from this server's clock, because a token's "iat" (issued at)
    // is in whole seconds from the same clock: the new token below is never older.
    const changedAt = Math.floor(Date.now() / 1000);
    await pool.query(
      `UPDATE users SET ${col} = $1, password_changed_at = to_timestamp($3) WHERE id = $2`,
      [hash, req.uid, changedAt]
    );
    res.json({ message: "Password updated.", token: createToken(req.uid) });
  });

  // ---- reset all finance data (keeps the login)
  router.delete("/reset", async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const c of Object.values(COLLECTIONS)) {
        await client.query(`DELETE FROM ${c.table} WHERE user_id = $1`, [req.uid]);
      }
      await client.query("UPDATE fin_profiles SET settings = '{}'::jsonb WHERE user_id = $1", [req.uid]);
      await seedCategories(client, req.uid);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    res.status(204).end();
  });

  // ---- generic list / create / update / delete for each collection
  for (const [name, c] of Object.entries(COLLECTIONS)) {
    router.get(`/${name}`, async (req, res) => {
      const { rows } = await pool.query(`SELECT ${c.select} FROM ${c.table} WHERE user_id = $1 ORDER BY ${c.order}`, [req.uid]);
      res.json(rows);
    });

    router.post(`/${name}`, async (req, res) => {
      const { columns, values } = readBody(c, req.body, { partial: false });
      const placeholders = values.map((_, i) => `$${i + 2}`);
      const { rows } = await pool.query(
        `INSERT INTO ${c.table} (user_id, ${columns.join(", ")}) VALUES ($1, ${placeholders.join(", ")})
         RETURNING ${c.select}`,
        [req.uid, ...values]
      );
      res.status(201).json(rows[0]);
    });

    router.put(`/${name}/:id`, async (req, res) => {
      if (!validId(req.params.id)) return res.status(404).json({ message: "Not found." });
      const { columns, values } = readBody(c, req.body, { partial: true });
      const sets = columns.map((col, i) => `${col} = $${i + 3}`).join(", ");

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        let oldName = null;
        if (name === "categories" && columns.includes("name")) {
          const r = await client.query("SELECT name FROM fin_categories WHERE id = $1 AND user_id = $2", [req.params.id, req.uid]);
          oldName = r.rows[0]?.name ?? null;
        }
        const { rows } = await client.query(
          `UPDATE ${c.table} SET ${sets} WHERE id = $1 AND user_id = $2 RETURNING ${c.select}`,
          [req.params.id, req.uid, ...values]
        );
        if (!rows[0]) {
          await client.query("ROLLBACK");
          return res.status(404).json({ message: "Not found." });
        }
        // Renaming a category renames it everywhere it is used.
        if (oldName && oldName !== rows[0].name) {
          for (const t of ["fin_transactions", "fin_budgets", "fin_recurring"]) {
            await client.query(`UPDATE ${t} SET category = $1 WHERE user_id = $2 AND category = $3`, [rows[0].name, req.uid, oldName]);
          }
        }
        await client.query("COMMIT");
        res.json(rows[0]);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    });

    router.delete(`/${name}/:id`, async (req, res) => {
      if (!validId(req.params.id)) return res.status(404).json({ message: "Not found." });
      const { rows } = await pool.query(
        `DELETE FROM ${c.table} WHERE id = $1 AND user_id = $2 RETURNING ${name === "categories" ? "name" : "id"}`,
        [req.params.id, req.uid]
      );
      if (!rows[0]) return res.status(404).json({ message: "Not found." });
      // A deleted category's budget is removed too.
      if (name === "categories") {
        await pool.query("DELETE FROM fin_budgets WHERE user_id = $1 AND category = $2", [req.uid, rows[0].name]);
      }
      res.status(204).end();
    });
  }

  // ---- errors: send clear messages the frontend can show
  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err instanceof ValidationError) return res.status(400).json({ message: err.message, errors: err.errors });
    if (err.code === "23505") {
      const what = err.table === "fin_budgets" ? "A budget for this category" : err.table === "fin_categories" ? "A category with this name" : "This item";
      return res.status(409).json({ message: `${what} already exists.` });
    }
    if (err.code === "23514" || err.code === "22P02" || err.code === "22003") {
      return res.status(400).json({ message: "Some values are not valid. Please check and try again." });
    }
    console.error("PaisaFlow finance error:", err);
    res.status(500).json({ message: "Something went wrong on the server." });
  });

  return router;
};
