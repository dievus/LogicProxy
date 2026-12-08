"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers");

const LH = load(["chrome/src/extract.js", "chrome/src/rules.js"]);

function baseCap(overrides) {
  return Object.assign({
    id: "e_test",
    k: "http",
    method: "POST",
    url: "https://shop.test/api/checkout",
    status: 200,
    reqHeaders: [["content-type", "application/json"]],
    reqContentType: "application/json",
    reqBody: JSON.stringify({ price: -1, qty: 1, role: "admin", coupon: "SAVE10" }),
    resContentType: "application/json",
    resBody: JSON.stringify({ ok: true, price: -1, role: "admin" })
  }, overrides || {});
}

function rulesOf(list) {
  return list.map(function (f) { return f.rule; });
}

test("mass-assign records the offending fields for the overlay", function () {
  const out = LH.Rules.runAll(baseCap(), { config: {}, recent: [], tabSeq: [] });
  const mass = out.filter(function (f) { return f.rule === "mass-assign"; })[0];
  assert.ok(mass, "mass-assign finding");
  assert.deepEqual(mass.fields, ["role"]);
  assert.equal(mass.severity, "high");
});

test("price-tamper flags negative money and records the field", function () {
  const out = LH.Rules.runAll(baseCap(), { config: {}, recent: [], tabSeq: [] });
  const price = out.filter(function (f) { return f.rule === "price-tamper"; })[0];
  assert.ok(price, "price-tamper finding");
  assert.ok(price.fields.indexOf("price") !== -1);
  assert.equal(price.severity, "high");
});

test("client-trust uses hidden DOM fields", function () {
  const cap = baseCap({ resBody: "", resContentType: "text/plain" });
  const out = LH.Rules.runOne("client-trust", cap, {
    config: {},
    dom: {
      fields: [
        { name: "role", type: "hidden", hidden: true, disabled: false },
        { name: "email", type: "text", hidden: false, disabled: false }
      ]
    }
  });
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].fields, ["role"]);
});

test("state-changing GET is reported", function () {
  const cap = baseCap({
    method: "GET",
    url: "https://shop.test/api/account/delete?id=7",
    reqBody: null,
    resBody: "{}"
  });
  const out = LH.Rules.runAll(cap, { config: {}, recent: [], tabSeq: [] });
  assert.ok(rulesOf(out).indexOf("state-change-get") !== -1);
});

test("PII object response becomes an idor candidate", function () {
  const cap = baseCap({
    method: "GET",
    url: "https://shop.test/api/orders/12345",
    reqBody: null,
    resContentType: "application/json",
    resBody: JSON.stringify({ id: 12345, email: "alice@example.com", name: "Alice" })
  });
  const out = LH.Rules.runAll(cap, { config: {}, recent: [], tabSeq: [] });
  const idor = out.filter(function (f) { return f.rule === "idor-candidate"; })[0];
  assert.ok(idor, "idor finding");
  assert.equal(idor.severity, "high");
});

test("enumeration detects sequential values on one endpoint", function () {
  const prior = {
    id: "e_prior",
    method: "GET",
    url: "https://shop.test/api/orders/12344",
    status: 200,
    resContentType: "application/json",
    resBody: "{}"
  };
  const cap = baseCap({
    id: "e_now",
    method: "GET",
    url: "https://shop.test/api/orders/12345",
    reqBody: null,
    resContentType: "application/json",
    resBody: "{}"
  });
  const out = LH.Rules.runAll(cap, { config: {}, recent: [prior], tabSeq: [] });
  assert.ok(rulesOf(out).indexOf("enumeration") !== -1);
});

test("cookie hygiene flags a JavaScript-readable session cookie", function () {
  const out = LH.Rules.checkCookies([{
    name: "session_id",
    domain: "shop.test",
    httpOnly: false,
    secure: true,
    sameSite: "lax"
  }], "https://shop.test/");
  assert.equal(out.length, 1);
  assert.equal(out[0].rule, "cookie-no-httponly");
});
