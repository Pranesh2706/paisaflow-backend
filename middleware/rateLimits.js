const { rateLimit } = require("express-rate-limit");

// Limits per IP address (server.js sets "trust proxy" so Railway's real
// client IP is used, not the proxy's).

const tooMany = (message) => ({
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { message },
});

// Login: 10 failed attempts per 15 minutes. Successful logins don't count,
// so a real user who types their password right is never blocked.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  ...tooMany("Too many login attempts. Please wait 15 minutes and try again."),
});

// Sign-up: 5 new accounts per hour from one IP.
const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  ...tooMany("Too many accounts created from this network. Please try again later."),
});

// Change password: 5 attempts per 15 minutes (stops guessing the current password).
const passwordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  skipSuccessfulRequests: true,
  ...tooMany("Too many attempts. Please wait 15 minutes and try again."),
});

module.exports = { loginLimiter, registerLimiter, passwordLimiter };
