const jwt = require("jsonwebtoken");
const pool = require("../config/db");
const { ensureCoreTables } = require("../config/initDb");

// Expects "Authorization: Bearer <token>". On success sets req.user = { id }.
//
// Besides checking the token's signature and expiry, it checks the database so
// that a token stops working when:
//   - the account was deleted, or
//   - the password was changed after the token was issued
//     (so a stolen token can't keep working for 7 days).
// Used by every protected route (auth, transactions, finance, scan, ai).
async function protect(req, res, next) {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");

  if (scheme !== "Bearer" || !token) {
    return res.status(401).json({ message: "Please log in to continue." });
  }

  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET);
  } catch (err) {
    const message =
      err.name === "TokenExpiredError"
        ? "Your session has expired. Please log in again."
        : "Invalid session. Please log in again.";
    return res.status(401).json({ message });
  }

  try {
    await ensureCoreTables(pool);
    const { rows } = await pool.query(
      "SELECT password_changed_at FROM users WHERE id = $1",
      [payload.id],
    );
    if (!rows.length) {
      return res
        .status(401)
        .json({ message: "Invalid session. Please log in again." });
    }
    const changedAt = rows[0].password_changed_at;
    // JWT "iat" is in whole seconds.
    if (changedAt && payload.iat < Math.floor(changedAt.getTime() / 1000)) {
      return res.status(401).json({
        message: "Your password was changed. Please log in again.",
      });
    }
  } catch (err) {
    return next(err);
  }

  req.user = { id: payload.id };
  next();
}

module.exports = { protect };
