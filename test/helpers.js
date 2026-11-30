// Starts a real PaisaFlow server against a TEST database for the API tests.
//
// SAFETY: the tests create users and delete data, so they never use the
// DATABASE_URL from .env (your real Railway database). They only run when
// TEST_DATABASE_URL is set, and only against a database on this machine
// (localhost), unless you explicitly set TEST_DB_ALLOW_REMOTE=1.

const { spawn } = require("node:child_process");
const path = require("node:path");

const PORT = Number(process.env.TEST_PORT) || 5099;
const BASE = `http://localhost:${PORT}/api`;

function testDatabaseUrl() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      "TEST_DATABASE_URL is not set. The API tests need a separate, empty test database, " +
        "e.g. TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/paisaflow_test. " +
        "(They never use DATABASE_URL, so your real data is safe.)",
    );
  }
  const host = new URL(url).hostname;
  const local = host === "localhost" || host === "127.0.0.1";
  if (!local && process.env.TEST_DB_ALLOW_REMOTE !== "1") {
    throw new Error(
      `TEST_DATABASE_URL points to "${host}", not localhost. The tests create and delete data, ` +
        "so they refuse to run against a remote database. Set TEST_DB_ALLOW_REMOTE=1 if you are sure.",
    );
  }
  return url;
}

// Starts server.js in a child process and waits until /api/health says ok.
async function startServer() {
  const child = spawn(process.execPath, ["server.js"], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(PORT),
      DATABASE_URL: testDatabaseUrl(),
      DB_SSL: "false",
      JWT_SECRET: "test-secret-not-for-production",
      // Set (even if empty) so the values in .env are NOT used during tests.
      GEMINI_API_KEY: "",
      ENABLE_OCR: "false",
      CLIENT_URL: "http://localhost:5173",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early (code ${child.exitCode}):\n${output}`);
    }
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return child;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  child.kill();
  throw new Error(`Server did not become healthy in 20s:\n${output}`);
}

function stopServer(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill("SIGTERM");
  });
}

// Small fetch wrapper: call("/auth/me", { token }) -> { status, body }
async function call(route, { method = "GET", body, token, rawBody, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (token) h.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + route, {
    method,
    headers: h,
    body: rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    // no JSON body
  }
  return { status: res.status, body: json };
}

// A unique email per test run, so tests can be re-run on the same database.
const uniqueEmail = (name) =>
  `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.paisaflow`;

module.exports = { startServer, stopServer, call, uniqueEmail, BASE };
