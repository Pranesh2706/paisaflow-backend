// One password rule for sign-up and change-password.
// bcrypt only uses the first 72 BYTES of a password and silently ignores the
// rest, so we count bytes (emoji / Tamil / Hindi letters take 3-4 bytes each).

const MIN_LENGTH = 8;
const MAX_BYTES = 72;

// Returns an error message, or null if the password is fine.
function passwordProblem(password) {
  if (typeof password !== "string" || password.length < MIN_LENGTH) {
    return `Password must be at least ${MIN_LENGTH} characters.`;
  }
  if (Buffer.byteLength(password, "utf8") > MAX_BYTES) {
    return "Password is too long (max 72 characters).";
  }
  return null;
}

module.exports = { passwordProblem, MIN_LENGTH, MAX_BYTES };
