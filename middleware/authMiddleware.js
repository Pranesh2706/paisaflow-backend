const jwt = require("jsonwebtoken");

// Expects "Authorization: Bearer <token>". On success sets req.user = { id }.
function protect(req, res, next) {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");

  if (scheme !== "Bearer" || !token) {
    return res.status(401).json({ message: "Please log in to continue." });
  }

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.user = { id: payload.id };
    next();
  } catch (err) {
    const message =
      err.name === "TokenExpiredError"
        ? "Your session has expired. Please log in again."
        : "Invalid session. Please log in again.";
    return res.status(401).json({ message });
  }
}

module.exports = { protect };
