const jwt = require("jsonwebtoken");

// Signs a login token for a user. Used by login, register and change-password.
function createToken(userId) {
  return jwt.sign({ id: userId }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || "7d",
  });
}

module.exports = { createToken };
