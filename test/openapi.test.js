"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers");

const LH = load(["chrome/src/extract.js", "chrome/src/openapi.js"]);

test("parses OpenAPI v3 operations into concrete requests", function () {
  const spec = {
    openapi: "3.0.0",
    info: { title: "Shop", version: "1.0" },
    servers: [{ url: "https://shop.test" }],
    paths: {
      "/orders/{id}": {
        get: {
          parameters: [{ name: "id", in: "path", schema: { type: "integer", example: 42 } }],
          summary: "Read order"
        }
      }
    }
  };
  const out = LH.OpenAPI.parse(spec, "https://shop.test/openapi.json");
  assert.equal(out.title, "Shop");
  assert.equal(out.operations.length, 1);
  assert.equal(out.operations[0].method, "GET");
  assert.equal(out.operations[0].url, "https://shop.test/orders/42");
});

test("parses Swagger v2 body examples", function () {
  const spec = {
    swagger: "2.0",
    info: { title: "Legacy", version: "1" },
    host: "shop.test",
    basePath: "/api",
    schemes: ["https"],
    paths: {
      "/checkout": {
        post: {
          parameters: [{
            name: "body",
            in: "body",
            schema: {
              type: "object",
              properties: { price: { type: "number" }, qty: { type: "integer" } }
            }
          }]
        }
      }
    }
  };
  const out = LH.OpenAPI.parse(spec, "https://shop.test/swagger.json");
  const op = out.operations[0];
  assert.equal(op.method, "POST");
  assert.equal(op.url, "https://shop.test/api/checkout");
  const body = JSON.parse(op.body);
  assert.equal(body.price, 10);
  assert.equal(body.qty, 1);
});
