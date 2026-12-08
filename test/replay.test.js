"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers");

const LH = load(["chrome/src/extract.js", "chrome/src/replay.js"]);
const R = LH.Replay;

function cap(overrides) {
  return Object.assign({
    method: "GET",
    url: "https://shop.test/api/orders/12345",
    reqHeaders: [["authorization", "Bearer secret"], ["accept", "application/json"]],
    reqContentType: "application/json",
    reqBody: JSON.stringify({ owner_id: 12345 })
  }, overrides || {});
}

test("applyRef rewrites path and body references", function () {
  const fromPath = R.applyRef(cap(), { where: "url-path", index: 3, key: "orders", value: "999" }, "999");
  assert.match(fromPath.url, /\/users\/999$|\/orders\/999$/);

  const fromBody = R.applyRef(cap(), { where: "body-json", path: "owner_id", key: "owner_id" }, 999);
  assert.equal(JSON.parse(fromBody.body).owner_id, 999);
});

test("anonize removes credential headers", function () {
  const spec = R.anonize({ url: "https://shop.test/", method: "GET", headers: { authorization: "x", cookie: "y", accept: "z" } });
  assert.equal(spec.headers.authorization, undefined);
  assert.equal(spec.headers.cookie, undefined);
  assert.equal(spec.headers.accept, "z");
  assert.equal(spec.credentials, "omit");
});

test("buildVariants always adds unauthenticated when both sessions exist", function () {
  const plan = R.buildVariants(cap(), { where: "url-path", index: 3, key: "orders", value: "12345" }, "54321", {});
  assert.deepEqual(plan.map(function (p) { return p.label; }), ["A→A", "B→B", "B→A", "A→B", "ANON→A"]);
  assert.match(plan[1].spec.url, /54321/);
  assert.equal(plan[4].spec.credentials, "omit");
});

test("buildVariants adds unauthenticated when only B is authenticated", function () {
  const plan = R.buildVariants(cap(), { where: "url-path", index: 3, key: "orders", value: "12345" }, "12345", { aAnon: true, bAnon: false });
  assert.deepEqual(plan.map(function (p) { return p.label; }), ["B→B", "ANON→B"]);
});

test("buildVariants adds unauthenticated when only A is authenticated", function () {
  const plan = R.buildVariants(cap(), { where: "url-path", index: 3, key: "orders", value: "12345" }, "", { aAnon: false, bAnon: true });
  assert.deepEqual(plan.map(function (p) { return p.label; }), ["A→A", "ANON→A"]);
});

test("diff confirms cross-account access when B receives A's object", function () {
  const alice = { ok: true, status: 200, body: JSON.stringify({ id: 12345, name: "Alice", email: "alice@example.com" }) };
  const bob = { ok: true, status: 200, body: JSON.stringify({ id: 54321, name: "Bob", email: "bob@example.com" }) };
  const verdict = R.diff({
    "A→A": alice,
    "B→B": bob,
    "B→A": alice,
    "A→B": bob
  });
  assert.equal(verdict.verdict, "confirmed");
  assert.equal(verdict.confidence, "high");
});

test("diff confirms unauthenticated access when bodies match", function () {
  const body = { ok: true, status: 200, body: JSON.stringify({ id: 12345, name: "Alice" }) };
  const verdict = R.diff({ "A→A": body, "ANON→A": body });
  assert.equal(verdict.verdict, "confirmed");
  assert.equal(verdict.mode, "anon");
});

test("diff evaluates anon and cross-account variants together", function () {
  const alice = { ok: true, status: 200, body: JSON.stringify({ id: 12345, name: "Alice" }) };
  const bob = { ok: true, status: 200, body: JSON.stringify({ id: 54321, name: "Bob" }) };
  const confirmed = R.diff({
    "A→A": alice,
    "B→B": bob,
    "B→A": alice,
    "A→B": bob,
    "ANON→A": alice
  });
  assert.equal(confirmed.verdict, "confirmed");
  assert.equal(confirmed.combined, true);
  assert.ok(confirmed.sim.ANON_vs_BASE != null);
  assert.ok(confirmed.sim.BA_vs_AA != null);

  const denied = R.diff({
    "A→A": alice,
    "B→B": bob,
    "B→A": { ok: true, status: 403, body: "" },
    "A→B": { ok: true, status: 403, body: "" },
    "ANON→A": { ok: true, status: 401, body: "" }
  });
  assert.equal(denied.verdict, "protected");
});

test("similarity ignores volatile keys and compares JSON scalars", function () {
  const a = JSON.stringify({ id: 1, amount: 10, updatedAt: "2026-01-01T00:00:00Z" });
  const b = JSON.stringify({ id: 1, amount: 10, updatedAt: "2026-02-02T00:00:00Z" });
  assert.equal(R.similarity(a, b), 1);
});

test("buildVariants supports B as the baseline with A and anon", function () {
  const plan = R.buildVariants(
    cap(),
    { where: "url-path", index: 3, key: "orders", value: "22222" },
    "22222",
    { baseRole: "B", aValue: "11111" }
  );
  assert.deepEqual(plan.map(function (p) { return p.label; }), ["A→A", "B→B", "B→A", "A→B", "ANON→B"]);
  assert.match(plan[0].spec.url, /11111/);
  assert.match(plan[1].spec.url, /22222/);
});

test("buildVariants still populates A/B/anon for a B capture without A's value", function () {
  const plan = R.buildVariants(
    cap(),
    { where: "url-path", index: 3, key: "orders", value: "22222" },
    "22222",
    { baseRole: "B", aValue: "" }
  );
  assert.deepEqual(plan.map(function (p) { return p.label; }), ["B→B", "A→B", "ANON→B"]);
});

test("diff confirms reverse cross-access when A receives B's object", function () {
  const alice = { ok: true, status: 200, body: JSON.stringify({ id: 11111, name: "Alice" }) };
  const bob = { ok: true, status: 200, body: JSON.stringify({ id: 22222, name: "Bob" }) };
  const verdict = R.diff({
    "B→B": bob,
    "A→B": bob,
    "ANON→B": { ok: true, status: 401, body: "" }
  });
  assert.equal(verdict.verdict, "confirmed");
  assert.equal(verdict.combined, true);
});
