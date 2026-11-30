// Unit tests for small helpers. No database or server needed.
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { todayIST, monthIST } = require("../utils/time");
const { passwordProblem } = require("../utils/password");

test("todayIST: 11 PM UTC on 31 Oct is already 1 Nov in India", () => {
  const t = Date.parse("2026-10-31T23:00:00Z"); // 4:30 AM IST on 1 Nov
  assert.equal(todayIST(t), "2026-11-01");
  assert.equal(monthIST(t), "2026-11");
});

test("todayIST: 6 PM UTC is still the same day in India", () => {
  const t = Date.parse("2026-11-30T18:00:00Z"); // 11:30 PM IST on 30 Nov
  assert.equal(todayIST(t), "2026-11-30");
});

test("todayIST: changes date exactly at midnight IST (18:30 UTC)", () => {
  assert.equal(todayIST(Date.parse("2026-11-30T18:29:59Z")), "2026-11-30");
  assert.equal(todayIST(Date.parse("2026-11-30T18:30:00Z")), "2026-12-01");
});

test("monthIST: New Year's Eve rolls over to January in India first", () => {
  assert.equal(monthIST(Date.parse("2026-12-31T19:00:00Z")), "2027-01");
});

test("passwordProblem: accepts 8 to 72 character passwords", () => {
  assert.equal(passwordProblem("12345678"), null);
  assert.equal(passwordProblem("a".repeat(72)), null);
});

test("passwordProblem: rejects short, missing and non-string passwords", () => {
  assert.match(passwordProblem("1234567"), /at least 8/);
  assert.match(passwordProblem(""), /at least 8/);
  assert.match(passwordProblem(undefined), /at least 8/);
  assert.match(passwordProblem(12345678), /at least 8/);
});

test("passwordProblem: counts bytes, not letters (bcrypt's 72-byte limit)", () => {
  assert.match(passwordProblem("a".repeat(73)), /too long/);
  // Each Tamil letter is 3 bytes in UTF-8: 24 letters = 72 bytes is fine, 25 is too long.
  assert.equal(passwordProblem("அ".repeat(24)), null);
  assert.match(passwordProblem("அ".repeat(25)), /too long/);
});
