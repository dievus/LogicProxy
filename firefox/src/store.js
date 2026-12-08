/* LogicProxy - storage.
 * IndexedDB for capture/finding history, chrome.storage.local for config.
 * Loaded in the service worker / background event page only.
 *
 * The database is logicproxy; captures from the old logichound database are
 * copied over once at startup so upgrades keep their history.
 */
(function () {
  "use strict";
  const LH = (globalThis.LH = globalThis.LH || {});

  const DB_NAME = "logicproxy";
  const LEGACY_DB_NAME = "logichound";
  const DB_VERSION = 1;

  const DEFAULTS = {
    allowHosts: [],
    activeReplay: false,
    allowMutations: false,
    allowedSensitive: [],
    maxEvents: 3000,
    bodyLimit: 32768,
    retentionHours: 0,
    retainAuthHeaders: false,
    capturePaused: false,
    autoDiff: false,
    autoDiffAcknowledged: false,
    autoDiffMutations: false,
    overlay: true
  };

  let dbPromise = null;
  let events = [];
  let findings = [];
  const byKey = new Map();
  let config = Object.assign({}, DEFAULTS);
  let identities = { A: null, B: null };
  let pins = [];

  // Writes are batched so a busy SPA does not open one transaction per request.
  let pendingEvents = new Map();
  let eventFlushTimer = null;
  let lastPrune = 0;

  function openNamedDB(name) {
    return new Promise(function (resolve, reject) {
      if (!globalThis.indexedDB) return reject(new Error("IndexedDB unavailable"));
      const req = indexedDB.open(name, DB_VERSION);
      req.onupgradeneeded = function () {
        const db = req.result;
        if (!db.objectStoreNames.contains("events")) {
          const s = db.createObjectStore("events", { keyPath: "id" });
          s.createIndex("ts", "ts");
        }
        if (!db.objectStoreNames.contains("findings")) {
          const s = db.createObjectStore("findings", { keyPath: "key" });
          s.createIndex("ts", "ts");
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function openDB() {
    if (!dbPromise) dbPromise = openNamedDB(DB_NAME);
    return dbPromise;
  }

  function put(store, value) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        const tx = db.transaction(store, "readwrite");
        tx.objectStore(store).put(value);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
      });
    });
  }

  function putMany(store, values) {
    if (!values || !values.length) return Promise.resolve();
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        const tx = db.transaction(store, "readwrite");
        const os = tx.objectStore(store);
        values.forEach(function (v) { os.put(v); });
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
      });
    });
  }

  function putManyIn(db, store, values) {
    if (!values || !values.length) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      const tx = db.transaction(store, "readwrite");
      const os = tx.objectStore(store);
      values.forEach(function (v) { os.put(v); });
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
    });
  }

  function del(store, key) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        const tx = db.transaction(store, "readwrite");
        tx.objectStore(store).delete(key);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
      });
    });
  }

  function deleteMany(store, keys) {
    if (!keys || !keys.length) return Promise.resolve();
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        const tx = db.transaction(store, "readwrite");
        const os = tx.objectStore(store);
        keys.forEach(function (k) { os.delete(k); });
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
      });
    });
  }

  function getAll(store) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        const tx = db.transaction(store, "readonly");
        const req = tx.objectStore(store).getAll();
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { reject(req.error); };
      });
    });
  }

  function readAllFrom(db, store) {
    if (!db.objectStoreNames.contains(store)) return Promise.resolve([]);
    return new Promise(function (resolve) {
      try {
        const tx = db.transaction(store, "readonly");
        const req = tx.objectStore(store).getAll();
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { resolve([]); };
      } catch (e) {
        resolve([]);
      }
    });
  }

  function clearStore(store) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        const tx = db.transaction(store, "readwrite");
        tx.objectStore(store).clear();
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
      });
    });
  }

  // ---- chrome.storage wrappers -------------------------------------------
  function hasChromeStorage() {
    return typeof chrome !== "undefined" && chrome.storage && chrome.storage.local;
  }

  function storageGet(keys) {
    if (!hasChromeStorage()) return Promise.resolve({});
    return new Promise(function (resolve) {
      chrome.storage.local.get(keys, function (res) {
        void chrome.runtime.lastError;
        resolve(res || {});
      });
    });
  }

  function storageSet(obj) {
    if (!hasChromeStorage()) return Promise.resolve();
    return new Promise(function (resolve) {
      chrome.storage.local.set(obj, function () {
        void chrome.runtime.lastError;
        resolve();
      });
    });
  }

  function storageRemove(keys) {
    if (!hasChromeStorage() || !chrome.storage.local.remove) return Promise.resolve();
    return new Promise(function (resolve) {
      chrome.storage.local.remove(keys, function () {
        void chrome.runtime.lastError;
        resolve();
      });
    });
  }

  // ---- legacy migration ---------------------------------------------------
  async function migrateLegacy() {
    try {
      if (!globalThis.indexedDB || !indexedDB.databases) return;
      const done = await storageGet(["lp_migrated"]);
      if (done.lp_migrated) return;
      const names = await indexedDB.databases();
      if (!names || !names.some(function (d) { return d.name === LEGACY_DB_NAME; })) {
        await storageSet({ lp_migrated: true });
        return;
      }

      const legacy = await new Promise(function (resolve) {
        const req = indexedDB.open(LEGACY_DB_NAME);
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { resolve(null); };
      });
      if (!legacy) return;
      const oldEvents = await readAllFrom(legacy, "events");
      const oldFindings = await readAllFrom(legacy, "findings");
      legacy.close();

      if (!oldEvents.length && !oldFindings.length) {
        await storageSet({ lp_migrated: true });
        try { indexedDB.deleteDatabase(LEGACY_DB_NAME); } catch (e) { /* ignore */ }
        return;
      }

      const db = await openDB();
      await putManyIn(db, "events", oldEvents);
      await putManyIn(db, "findings", oldFindings);
      await storageSet({ lp_migrated: true });
      try { indexedDB.deleteDatabase(LEGACY_DB_NAME); } catch (e) { /* ignore */ }
      console.info("[LogicProxy] migrated", oldEvents.length, "events and", oldFindings.length,
        "findings from the legacy logichound database");
    } catch (e) {
      // Migration must never prevent the extension from starting.
      console.warn("[LogicProxy] legacy migration skipped:", e && e.message ? e.message : e);
    }
  }

  // ---- lifecycle ----------------------------------------------------------
  async function init() {
    const stored = await storageGet(["lp_config", "lp_identities", "lh_config", "lh_identities"]);
    const legacyConfig = stored.lh_config || null;
    const legacyIdentities = stored.lh_identities || null;
    config = Object.assign({}, DEFAULTS, stored.lp_config || legacyConfig || {});
    identities = stored.lp_identities || legacyIdentities || { A: null, B: null };

    // Auto-diff sends real requests. Old configs must be re-confirmed rather
    // than silently resuming on upgrade.
    if (config.autoDiff && !config.autoDiffAcknowledged) {
      config.autoDiff = false;
      await storageSet({ lp_config: config });
    }

    if ((!stored.lp_config && legacyConfig) || (!stored.lp_identities && legacyIdentities)) {
      await storageSet({ lp_config: config, lp_identities: identities });
      await storageRemove(["lh_config", "lh_identities"]);
    }

    await migrateLegacy();

    try {
      pins = await readPins();
      const all = await getAll("events");
      all.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
      events = all.slice(-Math.max(200, config.maxEvents));
      const fs = await getAll("findings");
      fs.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
      findings = fs;
      byKey.clear();
      findings.forEach(function (f) { byKey.set(f.key, f); });

      // Drop anything beyond the retention window, in both memory and disk.
      await pruneByAge();
      await enforceMaxEvents();
      await redactStoredHeaders();
    } catch (e) {
      events = [];
      findings = [];
    }
    return { events: events.length, findings: findings.length };
  }

  function snapshot(limit) {
    const ev = limit ? events.slice(-limit) : events.slice(-400);
    return {
      events: ev,
      findings: findings.slice().sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); }),
      config: config,
      identities: identities,
      pins: pins.slice(),
      counts: { events: events.length, findings: findings.length }
    };
  }

  function allEvents() { return events.slice(); }
  function recentEvents(n) { return events.slice(-Math.max(1, n || 1)); }
  function allFindings() { return findings.slice(); }

  // ---- event writes -------------------------------------------------------
  function flushEvents() {
    clearTimeout(eventFlushTimer);
    eventFlushTimer = null;
    if (!pendingEvents.size) return Promise.resolve();
    const batch = Array.from(pendingEvents.values());
    pendingEvents.clear();
    return putMany("events", batch).catch(function () {
      // Keep the data in memory and retry on the next write.
      batch.forEach(function (e) { pendingEvents.set(e.id, e); });
    });
  }

  function queueEvent(ev) {
    pendingEvents.set(ev.id, ev);
    if (pendingEvents.size >= 50) {
      flushEvents();
      return;
    }
    clearTimeout(eventFlushTimer);
    eventFlushTimer = setTimeout(function () { flushEvents(); }, 250);
  }

  async function addEvent(ev) {
    if (config.capturePaused) return null;
    if (!ev.id) ev.id = "e_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    events.push(ev);
    queueEvent(ev);

    if (events.length > config.maxEvents + 500) {
      const drop = events.splice(0, 500);
      drop.forEach(function (d) { pendingEvents.delete(d.id); });
      deleteMany("events", drop.map(function (d) { return d.id; })).catch(function () {});
    }
    if (Date.now() - lastPrune > 60000) pruneByAge().catch(function () {});
    return ev;
  }

  async function updateEvent(id, patch) {
    const ev = getEvent(id);
    if (!ev) return null;
    Object.assign(ev, patch || {});
    try { await put("events", ev); } catch (e) { /* keep in memory */ }
    return ev;
  }

  function enforceMaxEvents() {
    if (events.length <= config.maxEvents) return Promise.resolve();
    const drop = events.splice(0, events.length - config.maxEvents);
    drop.forEach(function (d) { pendingEvents.delete(d.id); });
    return deleteMany("events", drop.map(function (d) { return d.id; })).catch(function () {});
  }

  async function pruneByAge() {
    lastPrune = Date.now();
    const hours = Number(config.retentionHours) || 0;
    if (!hours) return { events: 0, findings: 0 };
    const cutoff = Date.now() - hours * 3600 * 1000;

    const dropEvents = [];
    events = events.filter(function (e) {
      if ((e.ts || 0) < cutoff) { dropEvents.push(e); return false; }
      return true;
    });
    dropEvents.forEach(function (e) { pendingEvents.delete(e.id); });

    const dropFindings = [];
    findings = findings.filter(function (f) {
      if ((f.ts || 0) < cutoff) { dropFindings.push(f); return false; }
      return true;
    });
    if (dropFindings.length) {
      byKey.clear();
      findings.forEach(function (f) { byKey.set(f.key, f); });
    }

    await Promise.all([
      deleteMany("events", dropEvents.map(function (e) { return e.id; })),
      deleteMany("findings", dropFindings.map(function (f) { return f.key; }))
    ]).catch(function () {});
    return { events: dropEvents.length, findings: dropFindings.length };
  }

  // Scrub credential header values from captures made by older builds (or
  // before the user enabled retention).
  async function redactStoredHeaders() {
    if (config.retainAuthHeaders) return { events: 0, findings: 0 };
    const X = LH.Extract;
    if (!X || !X.redactHeaders) return { events: 0, findings: 0 };
    const changedEvents = [];
    const changedFindings = [];

    events.forEach(function (e) {
      if (!e.reqHeaders && !e.resHeaders) return;
      const req = X.redactHeaders(e.reqHeaders);
      const res = X.redactHeaders(e.resHeaders);
      if (JSON.stringify(req) !== JSON.stringify(e.reqHeaders || []) ||
        JSON.stringify(res) !== JSON.stringify(e.resHeaders || [])) {
        e.reqHeaders = req;
        e.resHeaders = res;
        changedEvents.push(e);
      }
    });

    findings.forEach(function (f) {
      if (!f.evidence) return;
      const req = X.redactHeaders(f.evidence.reqHeaders);
      const res = X.redactHeaders(f.evidence.resHeaders);
      if (JSON.stringify(req) !== JSON.stringify(f.evidence.reqHeaders || []) ||
        JSON.stringify(res) !== JSON.stringify(f.evidence.resHeaders || [])) {
        f.evidence.reqHeaders = req;
        f.evidence.resHeaders = res;
        changedFindings.push(f);
      }
    });

    try {
      await putMany("events", changedEvents);
      await putMany("findings", changedFindings);
    } catch (e) { /* keep in memory */ }
    return { events: changedEvents.length, findings: changedFindings.length };
  }

  // ---- findings -----------------------------------------------------------
  async function addFindings(list) {
    if (!list || !list.length) return [];
    const out = [];
    const toWrite = new Map();

    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      if (!f || !f.key) continue;
      const existing = byKey.get(f.key);
      if (existing) {
        existing.count = (existing.count || 1) + 1;
        existing.ts = f.ts || Date.now();
        existing.evidence = f.evidence || existing.evidence;
        existing.severity = f.severity || existing.severity;
        existing.confidence = f.confidence || existing.confidence;
        existing.fields = (f.fields && f.fields.length) ? f.fields : existing.fields;
        existing.ref = f.ref || existing.ref;
        existing.eventId = f.eventId || existing.eventId;
        toWrite.set(existing.key, existing);
        out.push(existing);
        continue;
      }
      f.id = "f_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      f.ts = f.ts || Date.now();
      f.count = f.count || 1;
      findings.push(f);
      byKey.set(f.key, f);
      toWrite.set(f.key, f);
      out.push(f);
    }

    if (toWrite.size) {
      try { await putMany("findings", Array.from(toWrite.values())); } catch (e) { /* keep in memory */ }
    }
    return out;
  }

  async function addFinding(f) {
    const out = await addFindings([f]);
    return out[0] || null;
  }

  async function clearAll() {
    pendingEvents.clear();
    clearTimeout(eventFlushTimer);
    eventFlushTimer = null;
    events = [];
    findings = [];
    byKey.clear();
    try { await clearStore("events"); await clearStore("findings"); } catch (e) { /* ignore */ }
  }

  async function clearFindings() {
    findings = [];
    byKey.clear();
    try { await clearStore("findings"); } catch (e) { /* ignore */ }
  }

  function getEvent(id) {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].id === id) return events[i];
    }
    return null;
  }

  function getConfig() { return config; }

  async function setConfig(patch) {
    config = Object.assign({}, config, patch || {});
    await storageSet({ lp_config: config });
    storageRemove(["lh_config"]).catch(function () {});
    if (patch && patch.maxEvents != null) await enforceMaxEvents();
    if (patch && patch.retentionHours != null) await pruneByAge();
    if (patch && patch.retainAuthHeaders === false) await redactStoredHeaders();
    return config;
  }

  function getIdentities() { return identities; }

  async function setIdentity(role, tab) {
    identities = Object.assign({}, identities, { [role]: tab || null });
    await storageSet({ lp_identities: identities });
    storageRemove(["lh_identities"]).catch(function () {});
    return identities;
  }

  // ---- capture tab pins ---------------------------------------------------
  // Session-scoped: pins survive service-worker restarts but not browser
  // restarts (storage.session is cleared). Falls back to local storage.
  function readPins() {
    return new Promise(function (resolve) {
      try {
        if (chrome.storage && chrome.storage.session) {
          chrome.storage.session.get(["lp_pins", "lh_pins"], function (r) {
            void chrome.runtime.lastError;
            resolve((r && (r.lp_pins || r.lh_pins)) || []);
          });
          return;
        }
      } catch (e) { /* fall through */ }
      storageGet(["lp_pins", "lh_pins"]).then(function (r) {
        resolve(r.lp_pins || r.lh_pins || []);
      });
    });
  }

  function writePins(list) {
    return new Promise(function (resolve) {
      try {
        if (chrome.storage && chrome.storage.session) {
          chrome.storage.session.set({ lp_pins: list }, function () {
            void chrome.runtime.lastError;
            resolve();
          });
          return;
        }
      } catch (e) { /* fall through */ }
      storageSet({ lp_pins: list }).then(resolve);
    });
  }

  function getPins() { return pins.slice(); }

  async function setPins(list) {
    pins = (list || []).slice();
    await writePins(pins);
    return getPins();
  }

  async function togglePin(tab) {
    if (!tab || !tab.id) throw new Error("No tab supplied.");
    if (!/^https?:/i.test(String(tab.url || ""))) throw new Error("Only http(s) tabs can be pinned.");
    const id = tab.id;
    if (pins.some(function (p) { return p.tabId === id; })) {
      pins = pins.filter(function (p) { return p.tabId !== id; });
    } else {
      pins = pins.filter(function (p) { return p.tabId !== id; });
      pins.push({
        tabId: id,
        url: tab.url || "",
        title: tab.title || "",
        host: hostOfUrl(tab.url),
        incognito: !!tab.incognito,
        ts: Date.now()
      });
      await ensureHost(pins[pins.length - 1].host);
    }
    await writePins(pins);
    return getPins();
  }

  async function ensureHost(host) {
    const h = String(host || "").toLowerCase().replace(/:\d+$/, "");
    if (!h) return config;
    const list = config.allowHosts || [];
    const already = list.some(function (x) {
      let n = String(x).trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "");
      if (n.indexOf("*.") === 0) n = n.slice(2);
      return h === n || h.endsWith("." + n);
    });
    if (already) return config;
    return setConfig({ allowHosts: list.concat(h) });
  }

  async function removePinByTab(tabId) {
    if (!pins.some(function (p) { return p.tabId === tabId; })) return null;
    pins = pins.filter(function (p) { return p.tabId !== tabId; });
    await writePins(pins);
    return getPins();
  }

  async function clearPins() {
    pins = [];
    await writePins(pins);
    return pins;
  }

  function allowsHost(host) {
    const list = config.allowHosts || [];
    if (!list.length) return false;
    const target = String(host || "").toLowerCase().replace(/:\d+$/, "");
    return list.some(function (h) {
      let needle = String(h).trim().toLowerCase();
      if (!needle) return false;
      needle = needle.replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "");
      if (needle.indexOf("*.") === 0) needle = needle.slice(2);
      return target === needle || target.endsWith("." + needle);
    });
  }

  // Capture is opt-in: an empty allowlist means nothing is captured. Pinning a
  // tab adds its host, and Settings can add hosts explicitly.
  function inScope(host) {
    if (!(config.allowHosts || []).length) return false;
    return allowsHost(host);
  }

  async function pruneOutOfScope() {
    const keepEvents = [];
    const dropEvents = [];
    events.forEach(function (e) {
      if (inScope(hostOfUrl(e.url))) keepEvents.push(e);
      else dropEvents.push(e);
    });
    events = keepEvents;
    dropEvents.forEach(function (e) { pendingEvents.delete(e.id); });

    const keepFindings = [];
    const dropFindings = [];
    findings.forEach(function (f) {
      const h = f.host || hostOfUrl(f.url);
      if (inScope(h)) keepFindings.push(f);
      else dropFindings.push(f);
    });
    findings = keepFindings;
    byKey.clear();
    findings.forEach(function (f) { byKey.set(f.key, f); });

    await Promise.all([
      deleteMany("events", dropEvents.map(function (e) { return e.id; })),
      deleteMany("findings", dropFindings.map(function (f) { return f.key; }))
    ]).catch(function () {});
    return { removedEvents: dropEvents.length, removedFindings: dropFindings.length };
  }

  function hostOfUrl(url) {
    try { return new URL(url).host; } catch (e) { return ""; }
  }

  LH.Store = {
    DEFAULTS: DEFAULTS,
    init: init,
    snapshot: snapshot,
    allEvents: allEvents,
    recentEvents: recentEvents,
    allFindings: allFindings,
    getEvent: getEvent,
    addEvent: addEvent,
    updateEvent: updateEvent,
    addFinding: addFinding,
    addFindings: addFindings,
    redactStoredHeaders: redactStoredHeaders,
    flushEvents: flushEvents,
    pruneByAge: pruneByAge,
    clearAll: clearAll,
    clearFindings: clearFindings,
    getConfig: getConfig,
    setConfig: setConfig,
    getIdentities: getIdentities,
    setIdentity: setIdentity,
    allowsHost: allowsHost,
    inScope: inScope,
    pruneOutOfScope: pruneOutOfScope,
    getPins: getPins,
    setPins: setPins,
    togglePin: togglePin,
    removePinByTab: removePinByTab,
    clearPins: clearPins
  };
})();
