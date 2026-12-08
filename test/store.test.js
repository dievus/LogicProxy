"use strict";

require("fake-indexeddb/auto");

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers");

function makeArea(backing) {
  return {
    get: function (keys, cb) {
      const out = {};
      const list = Array.isArray(keys) ? keys : [keys];
      list.forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(backing, k)) out[k] = backing[k];
      });
      cb(out);
    },
    set: function (obj, cb) {
      Object.assign(backing, obj);
      if (cb) cb();
    },
    remove: function (keys, cb) {
      (Array.isArray(keys) ? keys : [keys]).forEach(function (k) { delete backing[k]; });
      if (cb) cb();
    }
  };
}

const local = {};
const session = {};
globalThis.chrome = {
  storage: { local: makeArea(local), session: makeArea(session) },
  runtime: { lastError: null }
};

function idb(name, version) {
  return new Promise(function (resolve, reject) {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = function () {
      const db = req.result;
      if (!db.objectStoreNames.contains("events")) db.createObjectStore("events", { keyPath: "id" });
      if (!db.objectStoreNames.contains("findings")) db.createObjectStore("findings", { keyPath: "key" });
    };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error); };
  });
}

function putRaw(db, store, values) {
  return new Promise(function (resolve, reject) {
    const tx = db.transaction(store, "readwrite");
    values.forEach(function (v) { tx.objectStore(store).put(v); });
    tx.oncomplete = resolve;
    tx.onerror = function () { reject(tx.error); };
  });
}

test("store migrates legacy captures and batches writes", async function () {
  const legacy = await idb("logichound", 1);
  await putRaw(legacy, "events", [{
    id: "old_event",
    k: "http",
    method: "GET",
    url: "https://shop.test/api/orders/1",
    ts: Date.now()
  }]);
  await putRaw(legacy, "findings", [{
    key: "old|finding",
    rule: "idor-candidate",
    host: "shop.test",
    ts: Date.now(),
    count: 1
  }]);
  legacy.close();

  const LH = load(["chrome/src/store.js"]);
  const S = LH.Store;
  await S.init();
  assert.equal(S.allEvents().some(function (e) { return e.id === "old_event"; }), true);
  assert.equal(S.allFindings().some(function (f) { return f.key === "old|finding"; }), true);

  await S.addEvent({
    id: "new_event",
    k: "http",
    method: "POST",
    url: "https://shop.test/api/checkout",
    ts: Date.now()
  });
  await S.flushEvents();
  assert.equal(S.allEvents().some(function (e) { return e.id === "new_event"; }), true);

  const stored = await S.addFindings([
    { key: "dup|finding", rule: "price-tamper", host: "shop.test", ts: Date.now() },
    { key: "dup|finding", rule: "price-tamper", host: "shop.test", ts: Date.now() }
  ]);
  assert.equal(stored.length, 2);
  assert.equal(S.allFindings().filter(function (f) { return f.key === "dup|finding"; })[0].count, 2);
});

test("capture scope is opt-in", async function () {
  const LH = load(["chrome/src/store.js"]);
  const S = LH.Store;
  await S.init();
  assert.equal(S.inScope("shop.test"), false);
  await S.setConfig({ allowHosts: ["shop.test"] });
  assert.equal(S.inScope("shop.test"), true);
  assert.equal(S.inScope("other.test"), false);
});

test("auto-diff from an old config needs a fresh acknowledgement", async function () {
  local.lp_config = { autoDiff: true };
  const LH = load(["chrome/src/store.js"]);
  const S = LH.Store;
  await S.init();
  assert.equal(S.getConfig().autoDiff, false);
  assert.equal(S.getConfig().autoDiffAcknowledged, false);
});

test("stored credential headers are scrubbed when retention is off", async function () {
  local.lp_config = { retainAuthHeaders: false };
  const LH = load(["chrome/src/extract.js", "chrome/src/store.js"]);
  const S = LH.Store;
  await S.init();
  await S.addEvent({
    id: "header_event",
    k: "http",
    method: "GET",
    url: "https://shop.test/api/me",
    ts: Date.now(),
    reqHeaders: [["authorization", "Bearer secret"]],
    resHeaders: [["set-cookie", "session=secret"]]
  });
  await S.flushEvents();
  await S.setConfig({ retainAuthHeaders: false });
  const ev = S.getEvent("header_event");
  assert.deepEqual(ev.reqHeaders, [["authorization", "[redacted]"]]);
  assert.deepEqual(ev.resHeaders, [["set-cookie", "[redacted]"]]);
});

test("retention prunes old events and findings", async function () {
  const LH = load(["chrome/src/store.js"]);
  const S = LH.Store;
  await S.init();
  await S.setConfig({ retentionHours: 1 });
  await S.addEvent({
    id: "stale_event",
    k: "http",
    method: "GET",
    url: "https://shop.test/old",
    ts: Date.now() - 2 * 3600 * 1000
  });
  await S.addFindings([{
    key: "stale|finding",
    rule: "api-docs-exposed",
    host: "shop.test",
    ts: Date.now() - 2 * 3600 * 1000
  }]);
  const removed = await S.pruneByAge();
  assert.ok(removed.events >= 1);
  assert.ok(removed.findings >= 1);
  assert.equal(S.allEvents().some(function (e) { return e.id === "stale_event"; }), false);
  assert.equal(S.allFindings().some(function (f) { return f.key === "stale|finding"; }), false);
});
