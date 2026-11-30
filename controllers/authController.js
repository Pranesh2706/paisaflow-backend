const bcrypt = require("bcryptjs");
const pool = require("../config/db");
const { ensureCoreTables } = require("../config/initDb");
const { createToken } = require("../utils/token");
const { passwordProblem } = require("../utils/password");

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// POST /api/auth/register
async function register(req, res, next) {
  try {
    const body = req.body || {}; // Express 5: undefined when no JSON was sent
    const name = String(body.name || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const password = typeof body.password === "string" ? body.password : "";

    if (!name || name.length > 100) {
      return res
        .status(400)
        .json({ message: "Enter your name (up to 100 characters)." });
    }
    if (!EMAIL_RE.test(email) || email.length > 150) {
      return res.status(400).json({ message: "Enter a valid email address." });
    }
    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ message: problem });

    await ensureCoreTables(pool);
    const existing = await pool.query("SELECT id FROM users WHERE email = $1", [
      email,
    ]);
    if (existing.rows.length) {
      return res
        .status(409)
        .json({ message: "An account with this email already exists." });
    }

    const hash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      `INSERT INTO users (name, email, password)
       VALUES ($1, $2, $3)
       RETURNING id, name, email, created_at`,
      [name, email, hash],
    );

    const user = rows[0];
    res.status(201).json({ token: createToken(user.id), user });
  } catch (err) {
    next(err);
  }
}

// POST /api/auth/login
async function login(req, res, next) {
  try {
    const body = req.body || {};
    const email = String(body.email || "").trim().toLowerCase();
    const password = typeof body.password === "string" ? body.password : "";

    if (!email || !password) {
      return res
        .status(400)
        .json({ message: "Enter your email and password." });
    }

    await ensureCoreTables(pool);
    const { rows } = await pool.query(
      "SELECT id, name, email, password, created_at FROM users WHERE email = $1",
      [email],
    );
    const user = rows[0];

    // Same message for wrong email and wrong password, so nobody can
    // find out which emails are registered.
    const ok = user && (await bcrypt.compare(password, user.password));
    if (!ok) {
      return res
        .status(401)
        .json({ message: "Email or password is incorrect." });
    }

    delete user.password;
    res.json({ token: createToken(user.id), user });
  } catch (err) {
    next(err);
  }
}

// GET /api/auth/me
async function me(req, res, next) {
  try {
    const { rows } = await pool.query(
      "SELECT id, name, email, created_at FROM users WHERE id = $1",
      [req.user.id],
    );
    if (!rows.length)
      return res.status(404).json({ message: "User not found." });
    res.json({ user: rows[0] });
  } catch (err) {
    next(err);
  }
}

module.exports = { register, login, me };
