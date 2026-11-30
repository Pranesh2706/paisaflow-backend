// API tests: start the real server against a TEST database and call it over HTTP.
// Run with:  TEST_DATABASE_URL=postgres://...localhost.../paisaflow_test npm test
// (See README → Tests. Your real DATABASE_URL is never used.)
//
// Tests run in order; later ones reuse the users created earlier.
// The rate-limit tests are last because they block further logins.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, stopServer, call, uniqueEmail } = require("./helpers");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let server;

before(async () => {
  server = await startServer();
});
after(async () => {
  await stopServer(server);
});

// Shared between tests
const alice = { email: uniqueEmail("alice"), password: "alice-pass-1" };
const bob = { email: uniqueEmail("bob"), password: "bob-pass-12" };

// ------------------------------------------------------------ health & sign-up

test("GET /health says ok and the database is reachable", async () => {
  const res = await call("/health");
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "ok");
});

test("register: no JSON body gives 400, not a server crash", async () => {
  const res = await call("/auth/register", { method: "POST" });
  assert.equal(res.status, 400);
});

test("register: rejects passwords shorter than 8 or longer than 72 bytes", async () => {
  const short = await call("/auth/register", {
    method: "POST",
    body: { name: "Short", email: uniqueEmail("short"), password: "1234567" },
  });
  assert.equal(short.status, 400);

  const long = await call("/auth/register", {
    method: "POST",
    body: { name: "Long", email: uniqueEmail("long"), password: "அ".repeat(25) }, // 75 bytes
  });
  assert.equal(long.status, 400);
});

test("register: creates an account and returns a token", async () => {
  const res = await call("/auth/register", {
    method: "POST",
    body: { name: "Alice", email: alice.email, password: alice.password },
  });
  assert.equal(res.status, 201);
  assert.ok(res.body.token);
  assert.equal(res.body.user.email, alice.email);
  alice.token = res.body.token;
});

test("register: a second user (Bob)", async () => {
  const res = await call("/auth/register", {
    method: "POST",
    body: { name: "Bob", email: bob.email, password: bob.password },
  });
  assert.equal(res.status, 201);
  bob.token = res.body.token;
});

// ------------------------------------------------------------ login checks

test("protected routes need a token", async () => {
  assert.equal((await call("/auth/me")).status, 401);
  assert.equal((await call("/finance/bootstrap")).status, 401);
  assert.equal((await call("/auth/me", { token: "not-a-real-token" })).status, 401);
});

test("GET /auth/me returns the logged-in user", async () => {
  const res = await call("/auth/me", { token: alice.token });
  assert.equal(res.status, 200);
  assert.equal(res.body.user.email, alice.email);
});

test("login works with the right password and fails with a wrong one", async () => {
  const ok = await call("/auth/login", {
    method: "POST",
    body: { email: alice.email, password: alice.password },
  });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);

  const bad = await call("/auth/login", {
    method: "POST",
    body: { email: alice.email, password: "wrong-password" },
  });
  assert.equal(bad.status, 401);
});

// ------------------------------------------------------------ finance data

test("bootstrap returns default categories for a new user", async () => {
  const res = await call("/finance/bootstrap", { token: alice.token });
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.body.transactions));
  assert.ok(res.body.categories.length > 0, "default categories are seeded");
});

test("transactions: add, edit and delete", async () => {
  const created = await call("/finance/transactions", {
    method: "POST",
    token: alice.token,
    body: { name: "Auto to office", amount: 120, type: "expense", category: "Transportation", date: "2026-11-30" },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.amount, 120);
  const id = created.body.id;

  const edited = await call(`/finance/transactions/${id}`, {
    method: "PUT",
    token: alice.token,
    body: { amount: 150 },
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.amount, 150);

  const removed = await call(`/finance/transactions/${id}`, { method: "DELETE", token: alice.token });
  assert.ok([200, 204].includes(removed.status));
});

test("transactions: invalid data is rejected with 400", async () => {
  const res = await call("/finance/transactions", {
    method: "POST",
    token: alice.token,
    body: { name: "Bad", amount: -5, type: "expense", category: "Food", date: "2026-11-30" },
  });
  assert.equal(res.status, 400);
});

test("one user can't see, edit or delete another user's data", async () => {
  const mine = await call("/finance/transactions", {
    method: "POST",
    token: alice.token,
    body: { name: "Alice's rent", amount: 12000, type: "expense", category: "Rent", date: "2026-11-01" },
  });
  assert.equal(mine.status, 201);
  const id = mine.body.id;

  const bobsList = await call("/finance/transactions", { token: bob.token });
  assert.equal(bobsList.status, 200);
  assert.ok(!bobsList.body.some((t) => t.id === id), "Bob must not see Alice's transaction");

  const bobEdit = await call(`/finance/transactions/${id}`, { method: "PUT", token: bob.token, body: { amount: 1 } });
  assert.equal(bobEdit.status, 404);

  const bobDelete = await call(`/finance/transactions/${id}`, { method: "DELETE", token: bob.token });
  assert.equal(bobDelete.status, 404);

  const stillThere = await call("/finance/transactions", { token: alice.token });
  const tx = stillThere.body.find((t) => t.id === id);
  assert.equal(tx.amount, 12000, "Alice's transaction is unchanged");
});

test("AI insights work with the AI key turned off (IST date queries run)", async () => {
  const res = await call("/ai/insights", { token: alice.token });
  assert.ok([200, 503].includes(res.status), `got ${res.status}`);
});

// ------------------------------------------------------------ legacy /transactions

test("legacy summary: invalid month gives 400, valid month gives 200", async () => {
  assert.equal((await call("/transactions/summary?month=2026-13", { token: alice.token })).status, 400);
  assert.equal((await call("/transactions/summary?month=2026-00", { token: alice.token })).status, 400);
  assert.equal((await call("/transactions/summary?month=2026-11", { token: alice.token })).status, 200);
});

test("legacy summary: defaults to the current month in Indian time", async () => {
  const res = await call("/transactions/summary", { token: alice.token });
  assert.equal(res.status, 200);
  const istMonth = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 7);
  assert.equal(res.body.month, istMonth);
});

test("legacy list: a filter given twice gives 400, not a crash", async () => {
  const res = await call("/transactions?search=a&search=b", { token: alice.token });
  assert.equal(res.status, 400);
});

// ------------------------------------------------------------ change password

test("change password: same rules as sign-up", async () => {
  const short = await call("/finance/password", {
    method: "PUT",
    token: bob.token,
    body: { currentPassword: bob.password, newPassword: "abcdef" },
  });
  assert.equal(short.status, 400);

  const same = await call("/finance/password", {
    method: "PUT",
    token: bob.token,
    body: { currentPassword: bob.password, newPassword: bob.password },
  });
  assert.equal(same.status, 400);

  const wrongCurrent = await call("/finance/password", {
    method: "PUT",
    token: bob.token,
    body: { currentPassword: "not-my-password", newPassword: "brand-new-pass" },
  });
  assert.equal(wrongCurrent.status, 400);
});

test("change password: logs out other devices, keeps this one logged in", async () => {
  const oldToken = bob.token;
  // Tokens record the time in whole seconds; wait so the change is clearly after the old token.
  await sleep(1100);

  const res = await call("/finance/password", {
    method: "PUT",
    token: oldToken,
    body: { currentPassword: bob.password, newPassword: "bob-new-pass-2" },
  });
  assert.equal(res.status, 200);
  assert.ok(res.body.token, "a new token is returned");

  // Old token (other devices) no longer works anywhere
  assert.equal((await call("/auth/me", { token: oldToken })).status, 401);
  assert.equal((await call("/finance/bootstrap", { token: oldToken })).status, 401);
  assert.equal((await call("/ai/status", { token: oldToken })).status, 401);
  assert.equal((await call("/transactions", { token: oldToken })).status, 401);

  // New token works
  assert.equal((await call("/finance/bootstrap", { token: res.body.token })).status, 200);

  // Only the new password logs in
  const oldPw = await call("/auth/login", { method: "POST", body: { email: bob.email, password: bob.password } });
  assert.equal(oldPw.status, 401);
  const newPw = await call("/auth/login", { method: "POST", body: { email: bob.email, password: "bob-new-pass-2" } });
  assert.equal(newPw.status, 200);
});

// ------------------------------------------------------------ rate limits (keep last)

test("login is blocked after 10 failed attempts", async () => {
  // Failed logins so far in this run: 1 (Alice) + 1 (Bob's old password) = 2.
  for (let i = 0; i < 8; i++) {
    const res = await call("/auth/login", { method: "POST", body: { email: alice.email, password: `wrong-${i}` } });
    assert.equal(res.status, 401, `attempt ${i + 3} should still be allowed`);
  }
  const blocked = await call("/auth/login", { method: "POST", body: { email: alice.email, password: "wrong" } });
  assert.equal(blocked.status, 429);
  assert.match(blocked.body.message, /Too many login attempts/);
});

test("sign-up is blocked after 5 attempts in an hour", async () => {
  // Sign-up calls so far in this run: 5 (no body, short, long, Alice, Bob).
  const blocked = await call("/auth/register", {
    method: "POST",
    body: { name: "Eve", email: uniqueEmail("eve"), password: "eve-pass-123" },
  });
  assert.equal(blocked.status, 429);
});
