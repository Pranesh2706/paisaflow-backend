const pool = require("../config/db");
const { monthIST } = require("../utils/time");

const TYPES = ["income", "expense"];
const PAYMENT_METHODS = [
  "upi",
  "cash",
  "debit_card",
  "credit_card",
  "bank_transfer",
];
const MAX_AMOUNT = 9999999999.99; // NUMERIC(12, 2)
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const COLUMNS = `id, type, amount::float AS amount, category, description,
  payment_method, to_char(transaction_date, 'YYYY-MM-DD') AS transaction_date, created_at`;

function isValidDate(s) {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Checks the request body. With partial = true (PATCH-style update) only the
 * fields that were sent are checked. Returns { errors, data }.
 */
function validate(body, partial = false) {
  const errors = {};
  const data = {};
  const has = (k) => body[k] !== undefined;

  if (!partial || has("type")) {
    if (!TYPES.includes(body.type))
      errors.type = "Type must be income or expense.";
    else data.type = body.type;
  }

  if (!partial || has("amount")) {
    const amount = Number(body.amount);
    if (
      body.amount === "" ||
      body.amount === null ||
      !Number.isFinite(amount)
    ) {
      errors.amount = "Enter an amount.";
    } else if (amount <= 0) {
      errors.amount = "Amount must be more than 0.";
    } else if (amount > MAX_AMOUNT) {
      errors.amount = "Amount is too large.";
    } else {
      data.amount = Math.round(amount * 100) / 100;
    }
  }

  if (!partial || has("category")) {
    const category =
      typeof body.category === "string" ? body.category.trim() : "";
    if (!category || category.length > 100)
      errors.category = "Pick a category.";
    else data.category = category;
  }

  if (!partial || has("transaction_date")) {
    if (!isValidDate(body.transaction_date))
      errors.transaction_date = "Date must be YYYY-MM-DD.";
    else data.transaction_date = body.transaction_date;
  }

  if (
    has("payment_method") &&
    body.payment_method !== null &&
    body.payment_method !== ""
  ) {
    if (!PAYMENT_METHODS.includes(body.payment_method)) {
      errors.payment_method = `Payment method must be one of: ${PAYMENT_METHODS.join(", ")}.`;
    } else data.payment_method = body.payment_method;
  } else if (has("payment_method")) {
    data.payment_method = null;
  }

  if (has("description")) {
    const description =
      body.description === null ? "" : String(body.description).trim();
    if (description.length > 500)
      errors.description = "Description must be under 500 characters.";
    else data.description = description || null;
  }

  return { errors, data };
}

// GET /api/transactions?type=&category=&payment_method=&from=&to=&search=&limit=&offset=
async function list(req, res, next) {
  try {
    const { type, category, payment_method, from, to, search } = req.query;
    // "?search=a&search=b" arrives as an array; only plain strings are allowed.
    for (const v of [type, category, payment_method, from, to, search]) {
      if (v !== undefined && typeof v !== "string") {
        return res.status(400).json({ message: "Each filter can only be given once." });
      }
    }
    const where = ["user_id = $1"];
    const params = [req.user.id];
    const add = (sql, value) => {
      params.push(value);
      where.push(sql.replace("?", `$${params.length}`));
    };

    if (type) {
      if (!TYPES.includes(type))
        return res.status(400).json({ message: "Invalid type filter." });
      add("type = ?", type);
    }
    if (category) add("category = ?", category);
    if (payment_method) add("payment_method = ?", payment_method);
    if (from) {
      if (!isValidDate(from))
        return res.status(400).json({ message: '"from" must be YYYY-MM-DD.' });
      add("transaction_date >= ?", from);
    }
    if (to) {
      if (!isValidDate(to))
        return res.status(400).json({ message: '"to" must be YYYY-MM-DD.' });
      add("transaction_date <= ?", to);
    }
    if (search && search.trim()) {
      params.push(`%${search.trim()}%`);
      const n = params.length;
      where.push(`(description ILIKE $${n} OR category ILIKE $${n})`);
    }

    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 50, 1),
      200,
    );
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const whereSql = where.join(" AND ");

    const [rowsResult, countResult] = await Promise.all([
      pool.query(
        `SELECT ${COLUMNS} FROM transactions
         WHERE ${whereSql}
         ORDER BY transaction_date DESC, id DESC
         LIMIT ${limit} OFFSET ${offset}`,
        params,
      ),
      pool.query(
        `SELECT COUNT(*)::int AS total FROM transactions WHERE ${whereSql}`,
        params,
      ),
    ]);

    res.json({
      transactions: rowsResult.rows,
      total: countResult.rows[0].total,
      limit,
      offset,
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/transactions/:id
async function getOne(req, res, next) {
  try {
    const { rows } = await pool.query(
      `SELECT ${COLUMNS} FROM transactions WHERE id = $1 AND user_id = $2`,
      [req.params.id, req.user.id],
    );
    if (!rows.length)
      return res.status(404).json({ message: "Transaction not found." });
    res.json({ transaction: rows[0] });
  } catch (err) {
    next(err);
  }
}

// POST /api/transactions
async function create(req, res, next) {
  try {
    const { errors, data } = validate(req.body || {});
    if (Object.keys(errors).length) {
      return res
        .status(400)
        .json({ message: "Please fix the highlighted fields.", errors });
    }

    const { rows } = await pool.query(
      `INSERT INTO transactions
         (user_id, type, amount, category, description, payment_method, transaction_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${COLUMNS}`,
      [
        req.user.id,
        data.type,
        data.amount,
        data.category,
        data.description ?? null,
        data.payment_method ?? null,
        data.transaction_date,
      ],
    );
    res.status(201).json({ transaction: rows[0] });
  } catch (err) {
    next(err);
  }
}

// PUT /api/transactions/:id  (send only the fields you want to change)
async function update(req, res, next) {
  try {
    const { errors, data } = validate(req.body || {}, true);
    if (Object.keys(errors).length) {
      return res
        .status(400)
        .json({ message: "Please fix the highlighted fields.", errors });
    }
    const fields = Object.keys(data);
    if (!fields.length)
      return res.status(400).json({ message: "Nothing to update." });

    // Column names come from validate(), never from the request directly.
    const sets = fields.map((f, i) => `${f} = $${i + 1}`);
    const params = [...fields.map((f) => data[f]), req.params.id, req.user.id];

    const { rows } = await pool.query(
      `UPDATE transactions SET ${sets.join(", ")}
       WHERE id = $${fields.length + 1} AND user_id = $${fields.length + 2}
       RETURNING ${COLUMNS}`,
      params,
    );
    if (!rows.length)
      return res.status(404).json({ message: "Transaction not found." });
    res.json({ transaction: rows[0] });
  } catch (err) {
    next(err);
  }
}

// DELETE /api/transactions/:id
async function remove(req, res, next) {
  try {
    const { rowCount } = await pool.query(
      "DELETE FROM transactions WHERE id = $1 AND user_id = $2",
      [req.params.id, req.user.id],
    );
    if (!rowCount)
      return res.status(404).json({ message: "Transaction not found." });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
}

// GET /api/transactions/summary?month=YYYY-MM
async function summary(req, res, next) {
  try {
    // Default: this month in Indian time (the server runs in UTC).
    const month = req.query.month || monthIST();
    // Month must be 01-12 (e.g. "2026-13" used to crash with a 500).
    if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return res.status(400).json({ message: "month must be YYYY-MM (01-12)." });
    }
    const start = `${month}-01`;

    const { rows } = await pool.query(
      `SELECT
         COALESCE(SUM(amount) FILTER (WHERE type = 'income'), 0)::float  AS income,
         COALESCE(SUM(amount) FILTER (WHERE type = 'expense'), 0)::float AS expenses
       FROM transactions
       WHERE user_id = $1
         AND transaction_date >= $2::date
         AND transaction_date < ($2::date + INTERVAL '1 month')`,
      [req.user.id, start],
    );
    const balance = await pool.query(
      `SELECT COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE -amount END), 0)::float AS balance
       FROM transactions
       WHERE user_id = $1 AND transaction_date < ($2::date + INTERVAL '1 month')`,
      [req.user.id, start],
    );

    const { income, expenses } = rows[0];
    res.json({
      month,
      income,
      expenses,
      savings: income - expenses,
      balance: balance.rows[0].balance,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = { list, getOne, create, update, remove, summary };
