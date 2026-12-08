"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers");

const LH = load(["chrome/src/extract.js"]);
const X = LH.Extract;

test("classifyValue recognises ids and addresses", function () {
  assert.equal(X.classifyValue("550e8400-e29b-41d4-a716-446655440000"), "uuid");
  assert.equal(X.classifyValue("1234"), "num");
  assert.equal(X.classifyValue("alice@example.com"), "email");
  assert.equal(X.classifyValue("hello"), null);
});

test("parseBody handles JSON and form bodies", function () {
  const json = X.parseBody('{"price":-1,"qty":2}', "application/json");
  assert.equal(json.type, "json");
  assert.equal(json.value.price, -1);

  const form = X.parseBody("price=-1&qty=2", "application/x-www-form-urlencoded");
  assert.equal(form.type, "form");
  assert.equal(form.value.qty, "2");
});

test("endpointKey normalises ids", function () {
  assert.equal(X.endpointKey({ url: "https://shop.test/api/orders/12345", method: "GET" }), "GET /api/orders/:id");
  assert.equal(
    X.endpointKey({ url: "https://shop.test/api/orders/550e8400-e29b-41d4-a716-446655440000", method: "GET" }),
    "GET /api/orders/:id"
  );
});

test("collectRefs finds path and body object references", function () {
  const cap = {
    url: "https://shop.test/api/users/1234",
    method: "GET",
    reqContentType: "application/json",
    reqBody: JSON.stringify({ owner_id: "550e8400-e29b-41d4-a716-446655440000" })
  };
  const refs = X.collectRefs(cap);
  const where = refs.map(function (r) { return r.where; });
  assert.ok(where.indexOf("url-path") !== -1);
  assert.ok(where.indexOf("body-json") !== -1);
  assert.ok(refs.every(function (r) { return r.score >= 4; }));
});

test("shrinkBody keeps JSON parseable while bounding size", function () {
  const body = JSON.stringify({
    price: -1,
    items: Array.from({ length: 200 }, function (_, i) {
      return { id: i, description: "x".repeat(2000) };
    })
  });
  const shrunk = X.shrinkBody(body, 5000, "application/json");
  assert.ok(shrunk.length <= 5000);
  const parsed = JSON.parse(shrunk);
  assert.equal(parsed.price, -1);
  assert.ok(Array.isArray(parsed.items));
  assert.ok(parsed.items.length <= 50);
});

test("shrinkBody bounds form values", function () {
  const body = "price=-1&qty=1&blob=" + "x".repeat(10000);
  const shrunk = X.shrinkBody(body, 500, "application/x-www-form-urlencoded");
  assert.ok(shrunk.length <= 500);
  const params = new URLSearchParams(shrunk);
  assert.equal(params.get("price"), "-1");
  assert.equal(params.get("qty"), "1");
});

test("redactHeaders removes credential values", function () {
  const out = X.redactHeaders([
    ["Authorization", "Bearer secret"],
    ["cookie", "session=abc"],
    ["Set-Cookie", "session=abc"],
    ["Accept", "application/json"]
  ]);
  assert.deepEqual(out, [
    ["Authorization", "[redacted]"],
    ["cookie", "[redacted]"],
    ["Set-Cookie", "[redacted]"],
    ["Accept", "application/json"]
  ]);
});

test("path helpers refuse prototype keys", function () {
  const obj = {};
  X.setPath(obj, "__proto__.polluted", "yes");
  X.setPath(obj, "constructor.prototype.polluted", "yes");
  assert.equal({}.polluted, undefined);
  assert.equal(X.getPath(obj, "__proto__"), undefined);
  assert.equal(X.getPath(obj, "constructor"), undefined);
  X.setPath(obj, "safe.value", 1);
  assert.equal(X.getPath(obj, "safe.value"), 1);
});

test("moneyAnomalies catches negative, zero and absurd values", function () {
  const cap = {
    method: "POST",
    url: "https://shop.test/checkout",
    reqContentType: "application/json",
    reqBody: JSON.stringify({ price: -1, total: 0, qty: -3, fee: 5000000 })
  };
  const why = X.moneyAnomalies(cap).map(function (a) { return a.why; });
  assert.ok(why.indexOf("negative money value") !== -1);
  assert.ok(why.indexOf("zero money value") !== -1);
  assert.ok(why.indexOf("invalid quantity") !== -1);
  assert.ok(why.indexOf("absurd magnitude") !== -1);
});
