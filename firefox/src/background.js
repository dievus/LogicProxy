/* LogicProxy - service worker / background.
 * Routes captures to storage + rules, orchestrates differential replay inside
 * the two authenticated tabs, and serves the panel.
 */
(function () {
  "use strict";

  if (typeof importScripts === "function") {
    try {
      importScripts(
        chrome.runtime.getURL("src/extract.js"),
        chrome.runtime.getURL("src/rules.js"),
        chrome.runtime.getURL("src/store.js"),
        chrome.runtime.getURL("src/replay.js"),
        chrome.runtime.getURL("src/openapi.js"),
        chrome.runtime.getURL("src/probe.js")
      );
    } catch (e) {
      console.error("[LogicProxy] importScripts failed", e);
    }
  }

  const X = LH.Extract;
  const S = LH.Store;

  const ports = new Set();
  const tabSeq = new Map();
  const recentHooks = new Map();
  const pendingReq = new Map();
  const netHeaders = new Map();
  const bValues = new Map();
  const aValues = new Map();
  const pendingAuto = new Map();
  const autoDone = new Map();
  const autoRuns = [];
  const autoSuppress = new Map();
  const replayDrops = new Map();
  let autoChain = Promise.resolve();
  let initPromise = null;

  function ready() {
    if (!initPromise) initPromise = S.init().catch(function (e) { console.error("[LogicProxy] init", e); });
    return initPromise;
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function trunc(s, n) {
    if (typeof s !== "string") return s;
    return s.length > n ? s.slice(0, n) + "…[truncated]" : s;
  }

  function byteLength(value) {
    if (typeof value !== "string" || !value) return 0;
    try { return new TextEncoder().encode(value).length; } catch (e) { return value.length; }
  }

  function lightEvent(e) {
    return Object.assign({}, e, {
      reqBody: trunc(e.reqBody, 4000),
      resBody: trunc(e.resBody, 4000)
    });
  }

  function hostOfUrl(url) {
    try { return new URL(url).host.toLowerCase(); } catch (e) { return ""; }
  }

  // Findings sent to the page overlay: enough to anchor and explain, without
  // shipping full request/response evidence into every tab.
  function lightFinding(f) {
    return {
      key: f.key,
      rule: f.rule,
      title: f.title,
      severity: f.severity || "low",
      confidence: f.confidence || "low",
      host: f.host || hostOfUrl(f.url),
      method: f.method || "",
      url: f.url || "",
      endpoint: f.endpoint || "",
      identity: f.identity || null,
      detail: trunc(f.detail || "", 700),
      fields: Array.isArray(f.fields) ? f.fields.slice(0, 12) : [],
      ref: f.ref || null,
      eventId: f.eventId || null,
      ts: f.ts || 0,
      count: f.count || 1
    };
  }

  function findingsForHost(host) {
    const h = String(host || "").toLowerCase();
    if (!h) return [];
    const all = S.allFindings() || [];
    const out = [];
    for (let i = 0; i < all.length && out.length < 200; i++) {
      const f = all[i];
      const fh = String(f.host || hostOfUrl(f.url) || "").toLowerCase();
      if (fh === h) out.push(lightFinding(f));
    }
    return out;
  }

  function sendOverlayData(tab) {
    if (!tab || tab.id == null || tab.id < 0) return;
    const host = hostOfUrl(tab.url);
    if (!host) return;
    try {
      chrome.tabs.sendMessage(tab.id, {
        type: "LH_OVERLAY_DATA",
        enabled: S.getConfig().overlay !== false,
        findings: findingsForHost(host)
      }, function () { void chrome.runtime.lastError; });
    } catch (e) { /* tab has no content script yet */ }
  }

  // Debounced fan-out so a burst of captures does not hammer every tab.
  const overlayHosts = new Set();
  let overlayAll = false;
  let overlayTimer = null;

  function queueOverlay(hosts) {
    if (hosts == null) overlayAll = true;
    else (hosts || []).forEach(function (h) {
      const n = String(h || "").toLowerCase();
      if (n) overlayHosts.add(n);
    });
    clearTimeout(overlayTimer);
    overlayTimer = setTimeout(flushOverlayQueue, 200);
  }

  function ensureOverlayInTab(tabId) {
    return new Promise(function (resolve) {
      if (tabId == null || tabId < 0 || !chrome.scripting || !chrome.scripting.executeScript) {
        resolve(false);
        return;
      }
      try {
        chrome.scripting.executeScript({
          target: { tabId: tabId },
          files: ["src/overlay.js"]
        }, function () {
          void chrome.runtime.lastError;
          resolve(true);
        });
      } catch (e) {
        resolve(false);
      }
    });
  }

  function activateOverlayForTab(tab) {
    if (!tab || tab.id == null || !/^https?:/i.test(String(tab.url || ""))) return;
    ensureOverlayInTab(tab.id).then(function () {
      const host = hostOfUrl(tab.url);
      queueOverlay(host ? [host] : null);
    });
  }

  function sendOverlayFocus(tabId, key, done) {
    const deliver = function (retry) {
      try {
        chrome.tabs.sendMessage(tabId, { type: "LH_OVERLAY_FOCUS", key: key }, function (res) {
          const err = chrome.runtime.lastError;
          if (!err && res && res.ok) { if (done) done(true); return; }
          if (!retry || !chrome.scripting) { if (done) done(false); return; }
          chrome.scripting.executeScript({ target: { tabId: tabId }, files: ["src/overlay.js"] }, function () {
            void chrome.runtime.lastError;
            deliver(false);
          });
        });
      } catch (e) {
        if (done) done(false);
      }
    };
    deliver(true);
  }

  function flushOverlayQueue() {
    overlayTimer = null;
    const all = overlayAll;
    const hosts = new Set(overlayHosts);
    overlayAll = false;
    overlayHosts.clear();
    chrome.tabs.query({}, function (tabs) {
      void chrome.runtime.lastError;
      (tabs || []).forEach(function (tab) {
        const host = hostOfUrl(tab.url);
        if (all || (host && hosts.has(host))) sendOverlayData(tab);
      });
    });
  }

  function mergeHeaders(existing, extra) {
    const out = [];
    const seen = {};
    (existing || []).forEach(function (h) {
      if (!Array.isArray(h) || h.length < 2) return;
      out.push([String(h[0]), String(h[1])]);
      seen[String(h[0]).toLowerCase()] = true;
    });
    (extra || []).forEach(function (h) {
      if (!h || !h.name) return;
      const k = String(h.name).toLowerCase();
      if (seen[k]) return;
      out.push([String(h.name), String(h.value)]);
      seen[k] = true;
    });
    return out;
  }

  function captureAllowed(tabId, host) {
    if (!S.inScope(host)) return false;
    const pins = S.getPins();
    if (!pins.length) return true;
    if (tabId == null || tabId < 0) return false;
    return pins.some(function (p) { return p.tabId === tabId; });
  }

  function identityForTab(tabId) {
    if (tabId == null) return "—";
    const ids = S.getIdentities();
    if (ids.A && !ids.A.anon && ids.A.tabId === tabId) return "A";
    if (ids.B && !ids.B.anon && ids.B.tabId === tabId) return "B";
    return "—";
  }

  function publicish(cap) {
    const p = X.pathOf(cap).toLowerCase();
    if (p === "/" || p === "/index.html") return true;
    return /(^|\/)(branding|health|healthz|status|ping|version|metrics|assets?|static|public|favicon\.ico|robots\.txt|manifest\.json|swagger|openapi|api-docs|login|signin|sign-in|register|signup|forgot|reset)(\/|$|\.)/.test(p);
  }

  function newPairId() {
    return "p_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function noteAuto(cap, message, isError) {
    if (!cap || !cap.id) return;
    const patch = isError ? { autoError: message } : { autoSkip: message };
    S.updateEvent(cap.id, patch).then(function (updated) {
      if (updated) broadcast({ type: "event.update", event: lightEvent(updated) });
    }).catch(function () {});
  }

  function replayKey(tabId, spec) {
    return tabId + "|" + String(spec.method || "GET").toUpperCase() + "|" + spec.url;
  }

  function addReplayMarker(spec, tab, label, pairId) {
    if (!tab || tab.id == null) return spec;
    let sameOrigin = false;
    try {
      sameOrigin = new URL(tab.url).origin === new URL(spec.url).origin;
    } catch (e) { /* unknown */ }
    if (!sameOrigin) {
      replayDrops.set(replayKey(tab.id, spec), Date.now());
      if (replayDrops.size > 300) {
        const cut = Date.now() - 20000;
        replayDrops.forEach(function (v, k) { if (v < cut) replayDrops.delete(k); });
      }
      return spec;
    }
    const add = function (headers) {
      if (Array.isArray(headers)) {
        headers.push(["X-LogicProxy-Replay", label]);
        if (pairId) headers.push(["X-LogicProxy-Pair", pairId]);
      } else {
        headers["X-LogicProxy-Replay"] = label;
        if (pairId) headers["X-LogicProxy-Pair"] = pairId;
      }
    };
    if (!spec.headers) spec.headers = {};
    add(spec.headers);
    return spec;
  }

  function isReplayDrop(cap) {
    const t = replayDrops.get(cap.tabId + "|" + String(cap.method || "GET").toUpperCase() + "|" + cap.url);
    return !!(t && Date.now() - t < 8000);
  }

  async function validatePins() {
    const pins = S.getPins();
    if (!pins.length) return;
    const keep = [];
    let changed = false;
    for (let i = 0; i < pins.length; i++) {
      const p = pins[i];
      const tab = await tabsGet(p.tabId);
      const host = tab && tab.url && X.safeUrl(tab.url) ? X.safeUrl(tab.url).host : "";
      if (!tab || (p.host && host && host !== p.host)) { changed = true; continue; }
      keep.push(p);
    }
    if (changed) await S.setPins(keep);
  }

  // ---- automatic differential --------------------------------------------
  function autoKey(host, endpoint, ref) {
    return host + "|" + endpoint + "|" + ref.where + ":" + ref.key;
  }

  function autoSuppressed(host, endpoint) {
    const t = autoSuppress.get(host + "|" + endpoint);
    return !!(t && Date.now() - t < 8000);
  }

  function pruneAuto() {
    const now = Date.now();
    pendingAuto.forEach(function (v, k) { if (now - v.ts > 5 * 60 * 1000) pendingAuto.delete(k); });
    autoDone.forEach(function (v, k) { if (now - v > 30 * 60 * 1000) autoDone.delete(k); });
    autoSuppress.forEach(function (v, k) { if (now - v > 30000) autoSuppress.delete(k); });
    bValues.forEach(function (v, k) { if (now - v.ts > 60 * 60 * 1000) bValues.delete(k); });
    aValues.forEach(function (v, k) { if (now - v.ts > 60 * 60 * 1000) aValues.delete(k); });
    while (autoRuns.length && autoRuns[0] < now - 60000) autoRuns.shift();
  }

  function learnRefValue(cap) {
    if (cap.replay) return;
    const ids = S.getIdentities();
    if (cap.tabId == null) return;
    const role = ids.A && !ids.A.anon && cap.tabId === ids.A.tabId ? "A"
      : (ids.B && !ids.B.anon && cap.tabId === ids.B.tabId ? "B" : null);
    if (!role) return;
    const ref = X.primaryRef(cap);
    if (!ref) return;
    const key = autoKey(X.hostOf(cap), X.endpointKey(cap), ref);
    if (role === "A") aValues.set(key, { value: ref.value, ts: Date.now() });
    else bValues.set(key, { value: ref.value, ts: Date.now() });

    // If an A-origin request was waiting for B's own value, start the full
    // comparison as soon as B traffic reveals it.
    const p = pendingAuto.get(key);
    if (p && role === "B") {
      pendingAuto.delete(key);
      scheduleAutoDiff(p.eventId, p.ref, ref.value, key, p.requestKey, { baseRole: "A" });
    }
  }

  function maybeAutoDiff(cap) {
    if (cap.replay) return;
    const cfg = S.getConfig();
    if (!cfg.autoDiff) return;
    if (!cfg.activeReplay) { noteAuto(cap, "active replay is off"); return; }
    const host = X.hostOf(cap);
    const endpoint = X.endpointKey(cap);
    if (!S.allowsHost(host)) { noteAuto(cap, "host is not in the allowlist"); return; }
    const method = String(cap.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD" && !(cfg.autoDiffMutations && cfg.allowMutations)) {
      noteAuto(cap, "method is not enabled for auto-diff");
      return;
    }
    const ids = S.getIdentities();
    const baseRole = ids.A && !ids.A.anon && cap.tabId === ids.A.tabId ? "A"
      : (ids.B && !ids.B.anon && cap.tabId === ids.B.tabId ? "B" : null);
    if (!baseRole) { noteAuto(cap, "capture tab is not a bound identity"); return; }
    const ref = X.primaryRef(cap);
    const key = ref
      ? autoKey(host, endpoint, ref)
      : host + "|" + method + "|" + cap.url + "|" + (cap.reqBody || "");
    const requestKey = (key || "") + "|" + String(cap.url || "") + "|" + String(cap.reqBody || "");

    // Captures from B use B as the baseline and learn A's own value as the
    // control when available. Captures from A use A as the baseline.
    if (baseRole === "B") {
      let aValue = "";
      if (ids.A && !ids.A.anon && ref) {
        const learned = aValues.get(key);
        if (learned) aValue = learned.value;
      }
      scheduleAutoDiff(cap.id, ref, ref ? ref.value : "", key, requestKey,
        { baseRole: "B", aValue: aValue });
      return;
    }

    if (!ids.B || ids.B.anon) {
      scheduleAutoDiff(cap.id, ref, "", key, requestKey, { baseRole: "A" });
      return;
    }
    if (!ref) {
      scheduleAutoDiff(cap.id, null, "", key, requestKey, { baseRole: "A" });
      return;
    }
    const learned = bValues.get(key);
    if (learned) {
      scheduleAutoDiff(cap.id, ref, learned.value, key, requestKey, { baseRole: "A" });
      return;
    }
    pendingAuto.set(key, { eventId: cap.id, ref: ref, requestKey: requestKey, ts: Date.now() });
    scheduleAutoDiff(cap.id, null, "", key, requestKey, { baseRole: "A" });
    pruneAuto();
  }

  function scheduleAutoDiff(eventId, ref, bValue, key, requestKey, focus) {
    if (!S.getConfig().autoDiff) return;
    pruneAuto();
    const focusKey = focus ? (focus.baseRole || "A") + "|" + (focus.aValue || "") : "A|";
    const doneKey = (requestKey || key || "") + "|" + (ref ? ref.value : "session") + "|" + focusKey;
    const seen = autoDone.get(doneKey);
    if (seen && Date.now() - seen < 10 * 60 * 1000) return;
    if (autoRuns.length >= 60) return;
    autoDone.set(doneKey, Date.now());
    autoRuns.push(Date.now());
    setTimeout(function () {
      autoChain = autoChain.then(function () {
        return runReplay({
          eventId: eventId,
          ref: ref,
          bValue: bValue,
          auto: true,
          baseRole: focus && focus.baseRole ? focus.baseRole : "A",
          aValue: focus ? focus.aValue : ""
        });
      }).catch(function (e) {
        autoDone.delete(doneKey);
        const msg = e && e.message ? e.message : String(e);
        noteAuto(S.getEvent(eventId), "auto-diff failed: " + msg, true);
        console.warn("[LogicProxy] auto differential skipped:", msg);
      });
    }, 600);
  }

  async function autoExisting() {
    await ready();
    const cfg = S.getConfig();
    if (!cfg.activeReplay) throw new Error("Active replay is disabled. Enable it in Settings.");
    const ids = S.getIdentities();
    const hasA = ids.A && !ids.A.anon && ids.A.tabId != null;
    const hasB = ids.B && !ids.B.anon && ids.B.tabId != null;
    if (!hasA && !hasB) throw new Error("Bind identity A or B to a tab first.");
    const events = S.allEvents();
    const seen = new Set();
    const targets = [];

    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (!e || e.k !== "http" || e.replay) continue;
      if (e.comparisons && (e.comparisons.anon || e.comparisons.A || e.comparisons.B)) continue;
      const role = hasA && e.tabId === ids.A.tabId ? "A" : (hasB && e.tabId === ids.B.tabId ? "B" : null);
      if (!role) continue;
      if (!S.allowsHost(X.hostOf(e))) continue;
      const method = String(e.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD" && !(cfg.autoDiffMutations && cfg.allowMutations)) continue;
      const ref = X.primaryRef(e);
      const key = ref
        ? autoKey(X.hostOf(e), X.endpointKey(e), ref)
        : X.hostOf(e) + "|" + String(e.method || "GET").toUpperCase() + "|" + e.url + "|" + (e.reqBody || "");
      const seenKey = role + "|" + key + "|" + (ref ? ref.value : "");
      if (seen.has(seenKey)) continue;
      seen.add(seenKey);
      targets.push({ event: e, ref: ref, key: key, role: role });
      if (targets.length >= 12) break;
    }

    let runs = 0;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      let ref = t.ref;
      let bValue = "";
      let aValue = "";
      if (t.role === "B") {
        bValue = ref ? ref.value : "";
        if (hasA && ref) {
          const learned = aValues.get(t.key);
          if (learned) aValue = learned.value;
        }
      } else if (hasB && ref) {
        const learned = bValues.get(t.key);
        if (learned) bValue = learned.value;
        else ref = null; // no B control value: fall back to session comparison
      }
      try {
        await runReplay({
          eventId: t.event.id,
          ref: ref,
          bValue: bValue,
          aValue: aValue,
          baseRole: t.role,
          auto: true
        });
        runs++;
      } catch (e) {
        console.warn("[LogicProxy] stored pair skipped:", e && e.message ? e.message : e);
      }
    }
    return { targets: targets.length, runs: runs };
  }

  function broadcast(msg) {
    ports.forEach(function (p) {
      try { p.postMessage(msg); } catch (e) { ports.delete(p); }
    });
  }

  function badge() {
    try {
      const n = S.allFindings().length;
      if (chrome.action && chrome.action.setBadgeText) {
        chrome.action.setBadgeText({ text: n ? String(n > 99 ? "99+" : n) : "" });
        chrome.action.setBadgeBackgroundColor({ color: "#c2410c" });
      }
    } catch (e) { /* ignore */ }
  }

  async function persistFindings(list) {
    if (!list || !list.length) return;
    const hosts = new Set();
    const stored = await S.addFindings(list);
    stored.forEach(function (finding) {
      broadcast({ type: "finding", finding: finding });
      const h = String(finding.host || hostOfUrl(finding.url) || "").toLowerCase();
      if (h) hosts.add(h);
    });
    if (hosts.size) queueOverlay(hosts);
    badge();
  }

  // ---- capture pipeline ---------------------------------------------------
  function normalize(ev, sender, page) {
    if (!ev || !ev.url) return null;
    ev.method = String(ev.method || "GET").toUpperCase();
    ev.status = Number(ev.status || 0);
    ev.page = page || (sender && sender.tab ? sender.tab.url : "");
    ev.tabId = sender && sender.tab ? sender.tab.id : null;
    ev.identity = identityForTab(ev.tabId);
    ev.top = !!ev.top;
    if (!ev.id) ev.id = "e_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    if (!ev.ts) ev.ts = Date.now();
    return ev;
  }

  async function onCapture(ev, sender, page, top) {
    await ready();
    if (S.getConfig().capturePaused) return;
    const cap = normalize(ev, sender, page);
    if (!cap) return;
    if (!captureAllowed(cap.tabId, X.hostOf(cap))) return;
    if (cap.k === "ws" && !cap.url) return;

    // Bodies and auth headers are sensitive. Redact credential headers by
    // default; replaying token-only APIs can opt back in from Settings.
    if (S.getConfig().retainAuthHeaders !== true) {
      cap.reqHeaders = X.redactHeaders(cap.reqHeaders);
      cap.resHeaders = X.redactHeaders(cap.resHeaders);
    }

    // Record sizes before the bounded snapshot rewrites the bodies.
    cap.reqBytes = byteLength(cap.reqBody);
    cap.resBytes = (typeof cap.resBody === "string" && cap.resBody.length) ? byteLength(cap.resBody) : null;

    // Bodies are expensive and sensitive. Keep a bounded snapshot; rules and
    // replay only need the beginning of any real request/response.
    const limit = Math.max(2048, Math.min(262144, Number(S.getConfig().bodyLimit) || 32768));
    cap.reqBody = X.shrinkBody(cap.reqBody, limit, cap.reqContentType);
    cap.resBody = X.shrinkBody(cap.resBody, limit, cap.resContentType);
    const marker = (cap.reqHeaders || []).filter(function (h) {
      return Array.isArray(h) && String(h[0]).toLowerCase() === "x-logicproxy-replay";
    })[0];
    const pair = (cap.reqHeaders || []).filter(function (h) {
      return Array.isArray(h) && String(h[0]).toLowerCase() === "x-logicproxy-pair";
    })[0];
    if (pair) cap.pairId = String(pair[1] || "");
    if (marker) {
      cap.replay = true;
      cap.identity = String(marker[1] || "replay");
    } else if (isReplayDrop(cap)) {
      return;
    }

    if (cap.transport !== "webRequest") {
      const nh = netHeaders.get(cap.method + " " + cap.url + " " + cap.tabId);
      if (nh) cap.reqHeaders = mergeHeaders(cap.reqHeaders, nh.headers);
      recentHooks.set(cap.method + " " + cap.url, Date.now());
      if (recentHooks.size > 500) {
        const cut = Date.now() - 15000;
        recentHooks.forEach(function (v, k) { if (v < cut) recentHooks.delete(k); });
      }
    }

    cap.top = !!top;
    await S.addEvent(cap);
    broadcast({ type: "event", event: lightEvent(cap) });

    if (cap.k !== "http") return;

    const config = S.getConfig();
    const key = (sender && sender.tab ? "t" + sender.tab.id : "h" + (X.hostOf(cap) || "?"));
    const seq = tabSeq.get(key) || [];
    const findings = LH.Rules.runAll(cap, {
      config: config,
      tabSeq: seq,
      recent: S.recentEvents(80)
    });
    seq.push(X.endpointKey(cap));
    if (seq.length > 40) seq.splice(0, seq.length - 40);
    tabSeq.set(key, seq);

    await persistFindings(findings);
    learnRefValue(cap);
    maybeAutoDiff(cap);
  }

  async function onDom(dom, sender, page, top) {
    await ready();
    if (!dom || !dom.fields || !dom.fields.length) return;
    let actionUrl;
    try { actionUrl = new URL(dom.formAction || page || "http://localhost/", page || undefined).href; } catch (e) { actionUrl = page; }
    const values = {};
    dom.fields.forEach(function (f) { if (!f.hidden) values[f.name] = f.value; });
    const cap = {
      id: "dom_" + Date.now().toString(36),
      k: "http",
      ts: Date.now(),
      url: actionUrl,
      method: String(dom.method || "POST").toUpperCase(),
      reqHeaders: [],
      reqContentType: "application/json",
      reqBody: JSON.stringify(values),
      status: 200,
      resBody: "",
      tabId: sender && sender.tab ? sender.tab.id : null,
      identity: identityForTab(sender && sender.tab ? sender.tab.id : null),
      page: page
    };
    if (!captureAllowed(cap.tabId, X.hostOf(cap))) return;
    const findings = LH.Rules.runOne("client-trust", cap, { config: S.getConfig(), dom: dom });
    await persistFindings(findings);
  }

  // ---- replay -------------------------------------------------------------
  function tabsGet(tabId) {
    return new Promise(function (resolve) {
      chrome.tabs.get(tabId, function (tab) {
        void chrome.runtime.lastError;
        resolve(tab || null);
      });
    });
  }

  function diagTab(tabId) {
    return new Promise(function (resolve, reject) {
      chrome.scripting.executeScript({
        target: { tabId: tabId },
        world: "MAIN",
        func: function () {
          return {
            hook: !!window.__LH_INJECTED__,
            bridge: document.documentElement ? document.documentElement.getAttribute("data-lh-bridge") : null,
            url: location.href,
            readyState: document.readyState
          };
        }
      }, function (res) {
        const err = chrome.runtime.lastError;
        if (err) return reject(new Error(err.message));
        resolve(res && res[0] ? res[0].result : null);
      });
    });
  }

  function tabsQueryAll() {
    return new Promise(function (resolve) {
      chrome.tabs.query({}, function (tabs) {
        void chrome.runtime.lastError;
        resolve(tabs || []);
      });
    });
  }

  async function resolveReplayTab(cap) {
    const host = X.hostOf(cap);
    if (cap.tabId != null && cap.tabId >= 0) {
      const t = await tabsGet(cap.tabId);
      if (t) return t;
    }
    if (host) {
      const tabs = await tabsQueryAll();
      for (let i = 0; i < tabs.length; i++) {
        if (tabs[i].url && X.safeUrl(tabs[i].url) && X.safeUrl(tabs[i].url).host === host) return tabs[i];
      }
    }
    const ids = S.getIdentities();
    if (ids.A && ids.A.tabId) {
      const t = await tabsGet(ids.A.tabId);
      if (t) return t;
    }
    return null;
  }

  async function resolveAnonTab(cap) {
    const host = X.hostOf(cap);
    if (cap && cap.tabId != null && cap.tabId >= 0) {
      const t = await tabsGet(cap.tabId);
      if (t) return t;
    }
    const tabs = await tabsQueryAll();
    for (let i = 0; i < tabs.length; i++) {
      if (tabs[i].url && X.safeUrl(tabs[i].url) && X.safeUrl(tabs[i].url).host === host) return tabs[i];
    }
    return null;
  }

  function sanitizeSpec(input) {
    const method = String((input && input.method) || "GET").toUpperCase();
    let pairs = [];
    if (input && Array.isArray(input.headers)) pairs = input.headers;
    else if (input && input.headers && typeof input.headers === "object") {
      pairs = Object.keys(input.headers).map(function (k) { return [k, input.headers[k]]; });
    }
    const headers = {};
    pairs.forEach(function (h) {
      if (Array.isArray(h) && h.length >= 2 && h[0]) headers[String(h[0])] = String(h[1]);
    });
    if (input && input.contentType && !Object.keys(headers).some(function (k) { return k.toLowerCase() === "content-type"; })) {
      headers["content-type"] = String(input.contentType);
    }
    let body = input && input.body != null ? String(input.body) : null;
    if (method === "GET" || method === "HEAD") body = null;
    let contentType = (input && input.contentType) || "";
    Object.keys(headers).forEach(function (k) {
      if (k.toLowerCase() === "content-type") contentType = headers[k];
    });
    return { url: String((input && input.url) || ""), method: method, headers: headers, body: body, contentType: contentType };
  }

  function applyOverrides(base, o) {
    if (!o) return base;
    const cap = Object.assign({}, base);
    if (o.method) cap.method = String(o.method).toUpperCase();
    if (o.url) cap.url = o.url;
    if (Array.isArray(o.headers)) cap.reqHeaders = o.headers;
    if (o.body !== undefined && o.body !== null) cap.reqBody = String(o.body);
    if (o.contentType) cap.reqContentType = o.contentType;
    return cap;
  }

  async function executeAnon(spec, cap, pairId) {
    const anonSpec = LH.Replay.anonize(spec);
    const tab = await resolveAnonTab(cap);
    if (tab) addReplayMarker(anonSpec, tab, "anon", pairId);
    const result = tab
      ? await LH.Replay.execInTab(tab.id, anonSpec)
      : await LH.Replay.execInBackground(anonSpec);
    return { result: result, tab: tab ? { id: tab.id, url: tab.url } : null };
  }

  async function executeSpec(spec, auth, cap, pairId) {
    const u = X.safeUrl(spec.url);
    if (auth === "anon") return await executeAnon(spec, cap, pairId);
    if (auth === "A" || auth === "B") {
      const id = S.getIdentities()[auth];
      if (!id) throw new Error("Identity " + auth + " is not set. Bind a tab or mark it unauthenticated.");
      if (id.anon) return await executeAnon(spec, cap, pairId);
      const tab = await tabsGet(id.tabId);
      if (!tab) throw new Error("Identity " + auth + " tab is gone. Rebind it.");
      addReplayMarker(spec, tab, auth, pairId);
      return { result: await LH.Replay.execInTab(tab.id, spec), tab: { id: tab.id, url: tab.url } };
    }
    const ctx = cap ? Object.assign({}, cap) : {};
    if (cap && u && X.hostOf(cap) !== u.host) ctx.tabId = null;
    const tab = await resolveReplayTab(ctx);
    if (!tab) throw new Error("No open tab on " + (u ? u.host : spec.url) + " to replay from. Open the app in a tab first.");
    addReplayMarker(spec, tab, identityForTab(tab.id), pairId);
    return { result: await LH.Replay.execInTab(tab.id, spec), tab: { id: tab.id, url: tab.url } };
  }

  async function reportRepeat(cap, spec, results, parallel) {
    const ok = results.filter(function (r) { return r && r.ok && r.status >= 200 && r.status < 300; }).length;
    if (ok < 2) return;
    const headers = Object.keys(spec.headers || {}).map(function (k) { return [k, spec.headers[k]]; });
    const pseudo = cap
      ? applyOverrides(cap, { method: spec.method, url: spec.url, body: spec.body, headers: headers })
      : {
        method: spec.method,
        url: spec.url,
        reqHeaders: headers,
        reqContentType: (spec.headers && spec.headers["content-type"]) || "",
        reqBody: spec.body,
        status: 200
      };
    const authish = /(login|signin|sign-in|auth|session|verify|verification|otp|mfa|2fa|reset|forgot|register|signup)/i.test(X.pathOf(pseudo));
    if (results.length >= 5 && authish && !results.some(function (r) { return r && r.status === 429; })) {
      await persistFindings([{
        key: ["rate-limit", X.hostOf(pseudo), X.endpointKey(pseudo)].join("|"),
        rule: "rate-limit-absent",
        title: "No obvious rate limiting on an auth action",
        severity: "medium",
        confidence: "low",
        host: X.hostOf(pseudo),
        method: spec.method,
        url: spec.url,
        endpoint: X.endpointKey(pseudo),
        detail: results.length + " rapid requests were sent and none returned 429. Verify lockout/backoff server-side; a 200/401 response may still hide throttling.",
        replayable: false,
        ts: Date.now(),
        evidence: { statuses: results.map(function (r) { return r ? r.status : 0; }) }
      }]);
    }
    const valueish = X.moneyLeaves(pseudo).length > 0 ||
      X.sensitiveWrites(pseudo).length > 0 ||
      /(amount|price|qty|quantity|balance|transfer|redeem|claim|coupon|promo|voucher|gift|credit|debit|refund|pay|payment|purchase|order|checkout|cart|inventory|stock|points|reward|discount|status|state|role)/i.test(X.pathOf(pseudo));
    if (!valueish) return;
    const mode = parallel ? "concurrent" : "repeated";
    const finding = {
      key: ["repeat", X.hostOf(pseudo), X.endpointKey(pseudo), mode].join("|"),
      rule: mode + "-mutation",
      title: parallel ? "Concurrent mutation accepted multiple times" : "Repeated business action accepted multiple times",
      severity: parallel ? "high" : "medium",
      confidence: "medium",
      host: X.hostOf(pseudo),
      method: spec.method,
      url: spec.url,
      endpoint: X.endpointKey(pseudo),
      detail: ok + "/" + results.length + " executions returned 2xx for a value-bearing request. " +
        (parallel
          ? "Run concurrently; check atomicity, locks, and single-use limits (double-spend / race)."
          : "Repeated with identical parameters and no idempotency key; check single-use and max-use enforcement."),
      replayable: false,
      ts: Date.now(),
      evidence: {
        request: { method: spec.method, url: spec.url, body: trunc(spec.body, 4000) },
        statuses: results.map(function (r) { return r ? r.status : 0; }),
        responses: results.map(function (r) { return r ? trunc(r.body, 3000) : ""; })
      }
    };
    await persistFindings([finding]);
  }

  async function runPlainReplay(payload) {
    await ready();
    const config = S.getConfig();
    const cap = payload && payload.eventId ? S.getEvent(payload.eventId) : null;
    let spec;
    if (payload && payload.spec && payload.spec.url) {
      spec = sanitizeSpec(payload.spec);
    } else if (cap) {
      spec = LH.Replay.spec(cap);
    } else {
      throw new Error("No capture or request supplied.");
    }
    try { spec.url = new URL(spec.url, (cap && cap.url) || undefined).href; } catch (e) { /* keep */ }
    const u = X.safeUrl(spec.url);
    if (!u || !/^https?:$/.test(u.protocol)) throw new Error("Replay URL must be http(s).");
    if (!S.allowsHost(u.host)) throw new Error("Host " + u.host + " is not in the allowlist. Add it in Settings.");
    autoSuppress.set(u.host + "|" + X.endpointKey({ url: spec.url, method: spec.method }), Date.now());
    if (["POST", "PUT", "PATCH", "DELETE"].indexOf(spec.method) !== -1 && !config.allowMutations) {
      throw new Error("This is a mutating request. Enable 'Allow mutation replay' in Settings to resend it.");
    }

    const auth = (payload && payload.auth) || "origin";
    const count = Math.max(1, Math.min(20, Number(payload && payload.count) || 1));
    const parallel = !!(payload && payload.parallel) && count > 1;
    const t0 = Date.now();
    const pairId = newPairId();
    const runs = [];

    if (parallel) {
      const jobs = [];
      for (let i = 0; i < count; i++) {
        jobs.push(executeSpec(spec, auth, cap, pairId).catch(function (e) {
          return { result: { ok: false, status: 0, error: e.message }, tab: null };
        }));
      }
      const settled = await Promise.all(jobs);
      settled.forEach(function (s) { runs.push(s); });
    } else {
      for (let i = 0; i < count; i++) {
        try {
          runs.push(await executeSpec(spec, auth, cap, pairId));
        } catch (e) {
          runs.push({ result: { ok: false, status: 0, error: e.message }, tab: null });
        }
      }
    }

    const results = runs.map(function (r) { return r.result; });
    results.forEach(function (r) {
      if (r) r.bytes = r.body != null ? byteLength(r.body) : null;
    });
    if (count > 1) await reportRepeat(cap, spec, results, parallel);

    return {
      result: results[0],
      tab: runs[0] ? runs[0].tab : null,
      results: results,
      tabs: runs.map(function (r) { return r.tab; }),
      spec: { method: spec.method, url: spec.url, body: spec.body },
      auth: auth,
      count: count,
      parallel: parallel,
      ms: Date.now() - t0
    };
  }

  async function runReplay(payload) {
    await ready();
    const config = S.getConfig();
    const base = payload && payload.eventId ? S.getEvent(payload.eventId) : null;
    if (!base) throw new Error("Capture not found (it may have been pruned).");
    const cap = applyOverrides(base, payload.overrides);
    if (!config.activeReplay) throw new Error("Active replay is disabled. Enable it in Settings.");
    const host = X.hostOf(cap);
    if (!S.allowsHost(host)) throw new Error("Host " + host + " is not in the allowlist. Add it in Settings.");
    autoSuppress.set(host + "|" + X.endpointKey(cap), Date.now());
    const pairId = payload.ref ? newPairId() : null;
    const original = S.getEvent(payload.eventId);
    if (original && pairId) {
      const updated = await S.updateEvent(original.id, { pairId: pairId });
      if (updated) broadcast({ type: "event.update", event: lightEvent(updated) });
    }
    if (payload.ref && !payload.ref.where) throw new Error("Invalid object reference.");
    if (["POST", "PUT", "PATCH", "DELETE"].indexOf(String(cap.method).toUpperCase()) !== -1 && !config.allowMutations) {
      throw new Error("This is a mutating request. Enable 'Allow mutation replay' in Settings to test it.");
    }

    const ids = S.getIdentities();
    const aAnon = !ids.A || !!ids.A.anon;
    const bAnon = !ids.B || !!ids.B.anon;
    if (aAnon && bAnon) throw new Error("A and B cannot both be unauthenticated.");
    if (!aAnon && (!ids.A || !ids.A.tabId)) throw new Error("Bind identity A or mark it unauthenticated.");
    if (!bAnon && (!ids.B || !ids.B.tabId)) throw new Error("Bind identity B or mark it unauthenticated.");
    if (!bAnon && payload.ref && (payload.bValue == null || String(payload.bValue) === "")) {
      throw new Error("B is authenticated: enter B's own object ID for the control request.");
    }

    let tabA = null;
    let tabB = null;
    if (!aAnon) {
      tabA = await tabsGet(ids.A.tabId);
      if (!tabA) throw new Error("Identity A tab is gone. Rebind it from the popup.");
    }
    if (!bAnon) {
      tabB = await tabsGet(ids.B.tabId);
      if (!tabB) throw new Error("Identity B tab is gone. Rebind it from the popup.");
    }
    if (tabA && tabB) {
      const hostA = X.safeUrl(tabA.url) ? X.safeUrl(tabA.url).host : "";
      const hostB = X.safeUrl(tabB.url) ? X.safeUrl(tabB.url).host : "";
      if (!hostA || !hostB) throw new Error("One of the identity tabs has no usable URL. Rebind it.");
      if (hostA !== hostB) {
        throw new Error("Identity A and B must be on the same host (" + hostA + " vs " + hostB + "). " +
          "Replay runs inside each tab's origin, so both tabs must be logged into the same app.");
      }
    }

    const plan = LH.Replay.buildVariants(cap, payload.ref, payload.bValue, {
      aAnon: aAnon,
      bAnon: bAnon,
      baseRole: payload.baseRole === "B" ? "B" : "A",
      aValue: payload.aValue
    });
    const results = {};
    const sent = [];
    for (let i = 0; i < plan.length; i++) {
      const step = plan[i];
      sent.push({ label: step.label, identity: step.identity, method: step.spec.method, url: step.spec.url });
      try {
        if (step.identity === "anon") {
          const tab = await resolveAnonTab(cap);
          if (tab) addReplayMarker(step.spec, tab, "anon", pairId);
          results[step.label] = tab
            ? await LH.Replay.execInTab(tab.id, step.spec)
            : await LH.Replay.execInBackground(step.spec);
        } else {
          const tab = step.identity === "A" ? tabA : tabB;
          addReplayMarker(step.spec, tab, step.identity, pairId);
          results[step.label] = await LH.Replay.execInTab(tab.id, step.spec);
        }
      } catch (e) {
        results[step.label] = { ok: false, status: 0, error: String(e && e.message ? e.message : e) };
      }
      await sleep(180);
    }

    const verdict = LH.Replay.diff(results);
    const comparisons = {};
    Object.keys(results).forEach(function (label) {
      const r = results[label] || {};
      const id = label.indexOf("ANON") === 0 ? "anon"
        : (label.indexOf("B") === 0 ? "B" : (label.indexOf("A") === 0 ? "A" : ""));
      if (!id) return;
      if (id === "A" && comparisons.A && label !== "A→A") return;
      const meta = sent.filter(function (s) { return s.label === label; })[0] || {};
      comparisons[id] = {
        status: r.status || 0,
        ok: !!r.ok,
        error: r.error || null,
        bytes: r.body != null ? byteLength(r.body) : null,
        body: trunc(r.body, 6000),
        url: meta.url || "",
        label: label,
        at: Date.now()
      };
    });
    if (original) {
      const updated = await S.updateEvent(original.id, {
        pairId: pairId || original.pairId || null,
        comparisons: comparisons,
        autoSkip: null,
        autoError: null
      });
      if (updated) broadcast({ type: "event.update", event: lightEvent(updated) });
    }

    if (verdict.verdict === "confirmed" || verdict.verdict === "possible-leak") {
      let title;
      if (verdict.verdict === "confirmed") {
        if (verdict.mode === "anon") title = "Unauthenticated access confirmed";
        else title = payload.ref ? "Cross-account object access confirmed" : "Cross-session access confirmed";
      } else if (verdict.mode === "anon") {
        title = "Possible unauthenticated data leak";
      } else if (verdict.mode === "cross") {
        title = "Possible function-level authorization gap";
      } else {
        title = "Possible cross-account data leak";
      }
      const refText = payload.ref
        ? " Ref: " + payload.ref.where + " " + (payload.ref.key || payload.ref.path || "") + "."
        : " Session comparison (no object reference).";
      const finding = {
        key: ["replay", host, X.endpointKey(cap), verdict.mode || "diff", verdict.verdict].join("|"),
        rule: "replay-" + verdict.verdict,
        title: title,
        severity: verdict.verdict === "confirmed" ? "high" : "medium",
        confidence: verdict.confidence,
        host: host,
        method: cap.method,
        url: cap.url,
        endpoint: X.endpointKey(cap),
        identity: bAnon ? "A ↔ anon" : "A ↔ B",
        detail: verdict.note + refText +
          (bAnon ? " Identity B was unauthenticated." : (payload.ref ? " B control value: " + payload.bValue + "." : " Identity B was authenticated.")),
        replayable: false,
        ts: Date.now(),
        evidence: {
          request: { method: cap.method, url: cap.url, body: trunc(cap.reqBody, 6000) },
          variants: sent,
          responses: Object.keys(results).reduce(function (acc, k) {
            const r = results[k] || {};
            acc[k] = { status: r.status, ok: r.ok, error: r.error || null, body: trunc(r.body, 6000) };
            return acc;
          }, {})
        }
      };
      if (!(payload.auto && publicish(cap))) await persistFindings([finding]);
    }

    return { verdict: verdict, results: results, sent: sent, ref: payload.ref, cap: lightEvent(cap) };
  }

  // ---- cookies ------------------------------------------------------------
  function cookiesFor(url) {
    return new Promise(function (resolve) {
      if (!chrome.cookies || !chrome.cookies.getAll) return resolve([]);
      chrome.cookies.getAll({ url: url }, function (c) {
        void chrome.runtime.lastError;
        resolve(c || []);
      });
    });
  }

  async function scanCookies(url) {
    await ready();
    const u = X.safeUrl(url);
    if (!u || !/^https?:$/.test(u.protocol)) throw new Error("Cookie URL must be http(s).");
    if (!S.allowsHost(u.host)) throw new Error("Host " + u.host + " is not in the allowlist.");
    const cookies = await cookiesFor(url);
    const issues = LH.Rules.checkCookies(cookies, url);
    const host = (function () { try { return new URL(url).host; } catch (e) { return url; } })();
    const findings = issues.map(function (i) {
      return {
        key: ["cookie", host, i.rule, i.value].join("|"),
        rule: i.rule,
        title: i.title,
        severity: i.severity,
        confidence: i.confidence,
        host: host,
        method: "COOKIE",
        url: url,
        endpoint: "COOKIE " + host,
        detail: i.detail,
        replayable: false,
        ts: Date.now(),
        evidence: { cookies: cookies.map(function (c) {
          return { name: c.name, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, session: c.session };
        }) }
      };
    });
    await persistFindings(findings);
    return {
      cookies: cookies.map(function (c) {
        return { name: c.name, domain: c.domain, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, path: c.path };
      }),
      findings: findings
    };
  }

  // ---- commands -----------------------------------------------------------
  function bindIdentity(role, tab) {
    if (role !== "A" && role !== "B") throw new Error("role must be A or B");
    if (!tab || !tab.id) throw new Error("No tab supplied.");
    if (/^(?:chrome|moz)-extension:/.test(String(tab.url || ""))) throw new Error("That is the LogicProxy panel, not the target site.");
    if (!/^https?:/i.test(String(tab.url || ""))) throw new Error("Only http(s) tabs can be bound as identities.");
    return S.setIdentity(role, {
      tabId: tab.id,
      url: tab.url,
      title: tab.title || "",
      incognito: !!tab.incognito,
      host: (function () { try { return new URL(tab.url).host; } catch (e) { return ""; } })(),
      ts: Date.now()
    });
  }

  async function toggleAnon(role) {
    if (role !== "A" && role !== "B") throw new Error("role must be A or B");
    const cur = S.getIdentities()[role];
    const next = cur && cur.anon ? null : { anon: true, url: "", host: "", ts: Date.now() };
    return S.setIdentity(role, next);
  }

  async function captureControl(action, tab) {
    await ready();
    if (action === "pause") {
      await S.setConfig({ capturePaused: true });
    } else if (action === "stop") {
      await S.setConfig({ capturePaused: true });
      await S.clearPins();
    } else {
      await S.setConfig({ capturePaused: false });
      if (action === "start" && tab && /^https?:/i.test(String(tab.url || ""))) {
        const exists = S.getPins().some(function (p) { return p.tabId === tab.id; });
        if (!exists) await S.togglePin(tab);
      }
    }
    return { config: S.getConfig(), pins: S.getPins() };
  }

  async function apiLoad(payload) {
    await ready();
    const url = String((payload && payload.url) || "");
    const u = X.safeUrl(url);
    if (!u || !/^https?:$/.test(u.protocol)) throw new Error("Spec URL must be http(s).");
    if (!S.allowsHost(u.host)) throw new Error("Host " + u.host + " is not in the allowlist. Add it in Settings.");
    const tab = await resolveReplayTab({ url: url, tabId: payload && payload.tabId != null ? payload.tabId : null });
    if (!tab) throw new Error("No open tab on " + u.host + " to load the spec from.");
    if (!X.safeUrl(tab.url) || X.safeUrl(tab.url).host !== u.host) {
      throw new Error("Open " + u.host + " in a tab first so the spec is fetched with that session.");
    }
    const res = await LH.Replay.execInTab(tab.id, {
      url: url,
      method: "GET",
      headers: { accept: "application/json" },
      body: null
    });
    if (!res || !res.ok) throw new Error((res && res.error) || "Spec fetch failed.");
    if (res.status < 200 || res.status >= 300) throw new Error("Spec returned HTTP " + res.status + ".");
    let json;
    try { json = JSON.parse(res.body); } catch (e) {
      throw new Error("Spec is not JSON. YAML specs are not supported; use the JSON URL.");
    }
    const parsed = LH.OpenAPI.parse(json, url);
    parsed.specUrl = url;
    parsed.tab = { id: tab.id, url: tab.url };
    return parsed;
  }

  async function apiAutodetect(payload) {
    await ready();
    const base = String((payload && payload.base) || "");
    const u = X.safeUrl(base);
    if (!u) throw new Error("Enter a base URL such as http://192.168.4.46:8080.");
    if (!S.allowsHost(u.host)) throw new Error("Host " + u.host + " is not in the allowlist.");
    const origin = u.origin;
    const paths = ["/swagger/v1/swagger.json", "/swagger.json", "/openapi.json", "/v3/api-docs", "/api-docs"];
    const errors = [];
    for (let i = 0; i < paths.length; i++) {
      try {
        const parsed = await apiLoad({ url: origin + paths[i] });
        if (parsed.operations.length) return parsed;
      } catch (e) {
        errors.push(paths[i] + " (" + e.message + ")");
      }
    }
    throw new Error("No JSON spec found at common paths. " + errors.slice(0, 2).join("; "));
  }

  function assessProbe(variant, base, res, sim, spec) {
    if (!base || !res || !base.ok || !res.ok) return null;
    if (!(base.status >= 200 && base.status < 300)) return null;
    if (!(res.status >= 200 && res.status < 300)) return null;
    const host = X.hostOf(spec);
    const endpoint = X.endpointKey(spec);
    const evidence = {
      request: { method: variant.spec.method, url: variant.spec.url, body: trunc(variant.spec.body, 4000) },
      base: { status: base.status, body: trunc(base.body, 4000) },
      variant: { status: res.status, body: trunc(res.body, 4000) },
      similarity: sim
    };
    const key = function (rule) {
      return ["probe", rule, host, endpoint, variant.field, variant.value].join("|");
    };

    if (variant.kind === "value") {
      const negative = Number(variant.value) <= 0;
      return {
        key: key("value"),
        rule: "probe-value",
        title: "Tampered " + variant.field + " accepted",
        severity: negative ? "high" : "medium",
        confidence: "medium",
        host: host, method: spec.method, url: spec.url, endpoint: endpoint,
        detail: "The server returned 2xx for " + variant.field + "=" + variant.value + ". " +
          "Verify it enforces its own money/quantity invariants instead of trusting the client.",
        replayable: false, ts: Date.now(), evidence: evidence
      };
    }

    if (variant.kind === "ref") {
      if (sim >= 0.995 && res.status === base.status) return null;
      return {
        key: key("ref"),
        rule: "probe-ref",
        title: "Alternate object reference accepted",
        severity: "medium",
        confidence: "low",
        host: host, method: spec.method, url: spec.url, endpoint: endpoint,
        detail: "Changing " + variant.field + " to " + variant.value + " still returned 2xx. " +
          "Confirm with differential or unauthenticated replay; it may be another object or a public resource.",
        replayable: false, ts: Date.now(), evidence: evidence
      };
    }

    if (variant.kind === "mass") {
      return {
        key: key("mass"),
        rule: "probe-mass",
        title: "Server-owned field accepted",
        severity: "high",
        confidence: "medium",
        host: host, method: spec.method, url: spec.url, endpoint: endpoint,
        detail: "The client injected " + variant.field + "=" + variant.value + " and the server returned 2xx. Verify it did not persist.",
        replayable: false, ts: Date.now(), evidence: evidence
      };
    }

    if (variant.kind === "unauth") {
      if (sim >= 0.75) {
        return {
          key: key("unauth"),
          rule: "probe-unauth",
          title: "Unauthenticated access accepted",
          severity: "high",
          confidence: "high",
          host: host, method: spec.method, url: spec.url, endpoint: endpoint,
          detail: "The same request with credentials omitted returned a 2xx response " + Math.round(sim * 100) +
            "% similar to the authenticated baseline. This is a likely unauthenticated object access.",
          replayable: false, ts: Date.now(), evidence: evidence
        };
      }
      if (X.hasPII(res.body)) {
        return {
          key: key("unauth-pii"),
          rule: "probe-unauth",
          title: "Unauthenticated response contains PII",
          severity: "medium",
          confidence: "low",
          host: host, method: spec.method, url: spec.url, endpoint: endpoint,
          detail: "Credentials were omitted and the 2xx response contains PII, but the body differs. Inspect manually.",
          replayable: false, ts: Date.now(), evidence: evidence
        };
      }
    }
    return null;
  }

  async function probeRun(payload) {
    await ready();
    const config = S.getConfig();
    if (!config.activeReplay) throw new Error("Active replay is disabled. Enable it in Settings.");
    const spec = sanitizeSpec(payload && payload.spec);
    try { spec.url = new URL(spec.url, (payload && payload.base) || undefined).href; } catch (e) { /* keep */ }
    const u = X.safeUrl(spec.url);
    if (!u || !/^https?:$/.test(u.protocol)) throw new Error("Probe URL must be http(s).");
    if (!S.allowsHost(u.host)) throw new Error("Host " + u.host + " is not in the allowlist.");
    autoSuppress.set(u.host + "|" + X.endpointKey({ url: spec.url, method: spec.method }), Date.now());
    const mutating = ["POST", "PUT", "PATCH", "DELETE"].indexOf(spec.method) !== -1;
    if (mutating && !config.allowMutations) {
      throw new Error("This operation is mutating. Enable 'Allow mutation replay' in Settings to probe it.");
    }

    const options = (payload && payload.options) || {};
    const variants = LH.Probe.plan(spec, options);
    if (!variants.length) throw new Error("No mutable values or references found for this request.");

    const auth = (payload && payload.auth) || "origin";
    const pairId = newPairId();
    const baseCap = payload && payload.eventId ? S.getEvent(payload.eventId) : { url: spec.url, tabId: null };
    const base = await executeSpec(spec, auth, baseCap, pairId);
    const results = [{
      label: "base", kind: "base", field: "", status: base.result ? base.result.status : 0,
      bytes: base.result && base.result.body ? base.result.body.length : 0, similarity: 1,
      ok: !!(base.result && base.result.ok), body: trunc(base.result && base.result.body, 2000)
    }];
    const findings = [];

    for (let i = 0; i < variants.length; i++) {
      const v = variants[i];
      let out;
      try {
        out = await executeSpec(v.spec, v.auth || auth, baseCap, pairId);
      } catch (e) {
        out = { result: { ok: false, status: 0, error: e.message }, tab: null };
      }
      const r = out.result || {};
      const sim = LH.Replay.similarity(base.result && base.result.body, r.body);
      results.push({
        label: v.label, kind: v.kind, field: v.field,
        status: r.status, bytes: r.body ? r.body.length : 0,
        similarity: sim, ok: !!r.ok, error: r.error || null, body: trunc(r.body, 2000)
      });
      const finding = assessProbe(v, base.result, r, sim, spec);
      if (finding) findings.push(finding);
      await sleep(120);
    }

    await persistFindings(findings.slice(0, 20));
    return {
      results: results,
      spec: { method: spec.method, url: spec.url, body: spec.body },
      auth: auth,
      tab: base.tab || null,
      count: variants.length,
      findings: findings.length
    };
  }

  async function handleCmd(cmd, payload) {
    await ready();
    payload = payload || {};
    switch (cmd) {
      case "snapshot": {
        await S.flushEvents();
        const snap = S.snapshot(300);
        snap.events = snap.events.map(lightEvent);
        snap.findings = snap.findings.slice(0, 200);
        return snap;
      }
      case "event.get": {
        const e = S.getEvent(payload.id);
        return e ? { event: e } : { event: null };
      }
      case "finding.get": {
        const f = (S.allFindings() || []).filter(function (x) { return x.key === payload.key; })[0] || null;
        return { finding: f };
      }
      case "clear":
        await S.clearAll();
        badge();
        queueOverlay(null);
        return { ok: true };
      case "scope.prune": {
        const removed = await S.pruneOutOfScope();
        badge();
        queueOverlay(null);
        return removed;
      }
      case "auto.existing":
        return await autoExisting();
      case "rescan": {
        const events = S.allEvents();
        await S.clearFindings();
        const seqs = new Map();
        const recent = [];
        const collected = [];
        for (let i = 0; i < events.length; i++) {
          const e = events[i];
          const sk = e.tabId != null ? "t" + e.tabId : "h" + X.hostOf(e);
          const seq = seqs.get(sk) || [];
          recent.push(e);
          if (recent.length > 81) recent.shift();
          const fs = LH.Rules.runAll(e, {
            config: S.getConfig(),
            tabSeq: seq,
            recent: recent
          });
          seq.push(X.endpointKey(e));
          if (seq.length > 40) seq.splice(0, seq.length - 40);
          seqs.set(sk, seq);
          for (let j = 0; j < fs.length; j++) collected.push(fs[j]);
        }
        if (collected.length) await S.addFindings(collected);
        const count = new Set(collected.map(function (f) { return f.key; })).size;
        badge();
        queueOverlay(null);
        return { findings: count, events: events.length };
      }
      case "overlay.focus": {
        const host = hostOfUrl(payload.url || "");
        if (!host) throw new Error("This finding has no host to locate on the page.");
        if (S.getConfig().overlay === false) {
          const config = await S.setConfig({ overlay: true });
          broadcast({ type: "config", config: config });
        }
        const tabs = await tabsQueryAll();
        let target = null;
        for (let i = 0; i < tabs.length; i++) {
          if (hostOfUrl(tabs[i].url) === host) {
            if (!target || tabs[i].active) target = tabs[i];
          }
        }
        if (!target) throw new Error("No open tab on " + host + ". Open the page first.");
        const ok = await new Promise(function (resolve) {
          sendOverlayFocus(target.id, payload.key, resolve);
        });
        if (!ok) throw new Error("The overlay could not run in that tab. Reload the page and retry.");
        queueOverlay([host]);
        return { tab: { id: target.id, url: target.url } };
      }
      case "pins.clear":
        return { pins: await S.clearPins() };
      case "capture.control":
        return await captureControl(payload.action, payload.tab);
      case "config.get":
        return { config: S.getConfig(), identities: S.getIdentities() };
      case "config.set": {
        const patch = payload.patch || {};
        const config = await S.setConfig(patch);
        if (Object.prototype.hasOwnProperty.call(patch, "overlay") ||
          Object.prototype.hasOwnProperty.call(patch, "allowHosts")) {
          queueOverlay(null);
        }
        broadcast({ type: "config", config: config });
        return { config: config };
      }
      case "identity.bind":
        return { identities: await bindIdentity(payload.role, payload.tab) };
      case "identity.clear":
        return { identities: await S.setIdentity(payload.role, null) };
      case "identity.anon":
        return { identities: await toggleAnon(payload.role) };
      case "replay.run":
        return await runReplay(payload);
      case "replay.plain":
        return await runPlainReplay(payload);
      case "replay.custom":
        return await runPlainReplay(payload);
      case "api.load":
        return await apiLoad(payload);
      case "api.autodetect":
        return await apiAutodetect(payload);
      case "probe.run":
        return await probeRun(payload);
      case "cookies.scan":
        return await scanCookies(payload.url);
      case "export": {
        await S.flushEvents();
        const snap = S.snapshot(500);
        const retain = S.getConfig().retainAuthHeaders === true;
        snap.events = snap.events.map(function (e) {
          const out = Object.assign({}, e, {
            reqBody: trunc(e.reqBody, 20000),
            resBody: trunc(e.resBody, 20000)
          });
          if (!retain) {
            out.reqHeaders = X.redactHeaders(e.reqHeaders);
            out.resHeaders = X.redactHeaders(e.resHeaders);
          }
          return out;
        });
        if (!retain) {
          snap.findings = snap.findings.map(function (f) {
            if (!f.evidence) return f;
            const out = Object.assign({}, f, { evidence: Object.assign({}, f.evidence) });
            out.evidence.reqHeaders = X.redactHeaders(f.evidence.reqHeaders);
            out.evidence.resHeaders = X.redactHeaders(f.evidence.resHeaders);
            return out;
          });
        }
        return {
          exportedAt: new Date().toISOString(),
          version: "0.8.7",
          snapshot: snap
        };
      }
      default:
        throw new Error("Unknown command: " + cmd);
    }
  }

  function panelTarget(focus) {
    const base = chrome.runtime.getURL("panel.html");
    if (!focus) return base;
    const params = new URLSearchParams();
    if (focus.key) params.set("finding", String(focus.key));
    if (focus.eventId) params.set("event", String(focus.eventId));
    if (focus.url) params.set("url", String(focus.url));
    if (focus.title) params.set("title", String(focus.title));
    // Force a reload even if the panel is already showing the same finding.
    params.set("t", Date.now().toString(36));
    const qs = params.toString();
    return qs ? base + "?" + qs : base;
  }

  function focusWindow(tab) {
    if (!tab || tab.windowId == null || !chrome.windows) return;
    chrome.windows.update(tab.windowId, { focused: true }, function () {
      void chrome.runtime.lastError;
    });
  }

  function openPanel(focus) {
    const base = chrome.runtime.getURL("panel.html");
    const target = panelTarget(focus);
    try {
      chrome.tabs.query({}, function (tabs) {
        void chrome.runtime.lastError;
        const existing = (tabs || []).filter(function (t) {
          return t.url && t.url.indexOf(base) === 0;
        })[0];
        if (existing) {
          const patch = { active: true };
          // A plain "Open panel" should preserve the panel's current state.
          if (focus) patch.url = target;
          chrome.tabs.update(existing.id, patch, function () {
            const err = chrome.runtime.lastError;
            if (err) {
              chrome.tabs.create({ url: target });
              return;
            }
            focusWindow(existing);
          });
          return;
        }
        chrome.tabs.create({ url: target });
      });
    } catch (e) {
      chrome.tabs.create({ url: target });
    }
  }

  // ---- network metadata sensor -------------------------------------------
  // Page hooks only see fetch/XHR/WebSocket/beacon. Server-rendered apps and
  // Service-Worker requests never hit those, so observe them at the network
  // layer. Bodies are available for navigations/form posts (requestBody);
  // response bodies are not, but method/url/status/headers are.
  function bodyFromRequest(d) {
    const rb = d.requestBody;
    if (!rb) return { body: null, ct: "" };
    if (rb.formData) {
      const params = new URLSearchParams();
      Object.keys(rb.formData).forEach(function (k) {
        const v = rb.formData[k];
        (Array.isArray(v) ? v : [v]).forEach(function (x) { params.append(k, String(x)); });
      });
      return { body: params.toString().slice(0, 131072), ct: "application/x-www-form-urlencoded" };
    }
    if (Array.isArray(rb.raw)) {
      let s = "";
      rb.raw.forEach(function (part) {
        if (part && part.bytes) {
          try { s += new TextDecoder("utf-8").decode(part.bytes); } catch (e) { /* ignore */ }
        }
      });
      if (!s) return { body: null, ct: "" };
      let ct = "text/plain";
      try { JSON.parse(s); ct = "application/json"; } catch (e) { /* keep text */ }
      return { body: s.slice(0, 131072), ct: ct };
    }
    return { body: null, ct: "" };
  }

  function contentTypeOf(headers) {
    for (let i = 0; i < headers.length; i++) {
      if (String(headers[i].name || "").toLowerCase() === "content-type") return headers[i].value || "";
    }
    return "";
  }

  function ingestWeb(p, d) {
    const fire = function () {
      if (S.getConfig().capturePaused) return;
      const allowUrl = X.safeUrl(p.url);
      if (!allowUrl || !captureAllowed(p.tabId, allowUrl.host)) return;
      if (p.type === "xmlhttprequest") {
        const seen = recentHooks.get(p.method + " " + p.url);
        if (seen && Date.now() - seen < 6000) return;
      }
      const rawHeaders = d.responseHeaders || [];
      const ev = {
        id: "wr_" + p.requestId,
        k: "http",
        transport: "webRequest",
        reqType: p.type,
        ts: p.ts,
        method: p.method,
        url: p.url,
        reqHeaders: (p.headers || []).map(function (h) { return [h.name, h.value]; }),
        reqBody: p.body || null,
        reqContentType: p.ct || "",
        status: d.statusCode || 0,
        resHeaders: rawHeaders.map(function (h) { return [h.name, h.value]; }),
        resContentType: contentTypeOf(rawHeaders),
        resBody: "",
        tabId: p.tabId
      };
      if (p.error) ev.error = p.error;
      onCapture(ev, { tab: { id: p.tabId, url: p.url } }, p.url, p.frameId === 0).catch(function (e) { console.error(e); });
    };
    if (p.type === "xmlhttprequest") setTimeout(fire, 2500);
    else fire();
  }

  function setupWebRequest() {
    if (!chrome.webRequest || !chrome.webRequest.onBeforeRequest) return;
    const filter = {
      urls: ["http://*/*", "https://*/*"],
      types: ["main_frame", "sub_frame", "xmlhttprequest"]
    };

    const before = function (d) {
      if (S.getConfig().capturePaused) return;
      if (!d.url || !/^https?:/i.test(d.url)) return;
      const u = X.safeUrl(d.url);
      if (!u || !captureAllowed(d.tabId, u.host)) return;
      const b = bodyFromRequest(d);
      pendingReq.set(d.requestId, {
        requestId: d.requestId,
        method: String(d.method || "GET").toUpperCase(),
        url: d.url,
        type: d.type,
        tabId: d.tabId,
        frameId: d.frameId,
        ts: Date.now(),
        body: b.body,
        ct: b.ct
      });
      if (pendingReq.size > 400) {
        const cut = Date.now() - 60000;
        pendingReq.forEach(function (v, k) { if (v.ts < cut) pendingReq.delete(k); });
      }
    };

    const sendHeaders = function (d) {
      if (S.getConfig().capturePaused) return;
      if (!d.url || !/^https?:/i.test(d.url)) return;
      const u = X.safeUrl(d.url);
      if (!u || !captureAllowed(d.tabId, u.host)) return;
      const method = String(d.method || "GET").toUpperCase();
      const hdrs = d.requestHeaders || [];
      netHeaders.set(method + " " + d.url + " " + d.tabId, { headers: hdrs, ts: Date.now() });
      if (netHeaders.size > 600) {
        const cut = Date.now() - 20000;
        netHeaders.forEach(function (v, k) { if (v.ts < cut) netHeaders.delete(k); });
      }
      let p = pendingReq.get(d.requestId);
      if (!p) {
        p = {
          requestId: d.requestId,
          method: method,
          url: d.url,
          type: d.type,
          tabId: d.tabId,
          frameId: d.frameId,
          ts: Date.now(),
          body: null,
          ct: ""
        };
        pendingReq.set(d.requestId, p);
      }
      p.headers = hdrs;
      if (!p.ct) {
        for (let i = 0; i < hdrs.length; i++) {
          if (String(hdrs[i].name || "").toLowerCase() === "content-type") p.ct = hdrs[i].value || "";
        }
      }
    };

    const completed = function (d) {
      if (S.getConfig().capturePaused) return;
      const p = pendingReq.get(d.requestId);
      if (!p) return;
      pendingReq.delete(d.requestId);
      const u = X.safeUrl(p.url);
      if (!u || !captureAllowed(p.tabId, u.host)) return;
      ingestWeb(p, d);
    };

    try {
      chrome.webRequest.onBeforeRequest.addListener(before, filter, ["requestBody"]);
    } catch (e) {
      chrome.webRequest.onBeforeRequest.addListener(before, filter, []);
    }

    try {
      chrome.webRequest.onSendHeaders.addListener(sendHeaders, filter, ["requestHeaders", "extraHeaders"]);
    } catch (e) {
      try {
        chrome.webRequest.onSendHeaders.addListener(sendHeaders, filter, ["requestHeaders"]);
      } catch (e2) { /* not supported */ }
    }

    try {
      chrome.webRequest.onCompleted.addListener(completed, filter, ["responseHeaders"]);
    } catch (e) {
      chrome.webRequest.onCompleted.addListener(completed, filter, []);
    }

    chrome.webRequest.onErrorOccurred.addListener(function (d) {
      const p = pendingReq.get(d.requestId);
      if (!p) return;
      pendingReq.delete(d.requestId);
      p.error = d.error || "network error";
      ingestWeb(p, { statusCode: 0, responseHeaders: [] });
    }, filter);
  }

  // ---- wiring -------------------------------------------------------------
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.type) return false;

    if (msg.type === "LH_EVENT") {
      onCapture(msg.ev, sender, msg.page, msg.top).catch(function (e) { console.error(e); });
      return false;
    }
    if (msg.type === "LH_DOM") {
      onDom(msg.dom, sender, msg.page, msg.top).catch(function (e) { console.error(e); });
      return false;
    }

    if (msg.type === "LH_OVERLAY_PULL") {
      ready().then(function () {
        const url = (sender && sender.tab && sender.tab.url) || msg.page || "";
        sendResponse({
          ok: true,
          enabled: S.getConfig().overlay !== false,
          findings: findingsForHost(hostOfUrl(url))
        });
      }).catch(function (e) {
        sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
      });
      return true;
    }

    if (msg.type === "LH_OVERLAY_SET") {
      ready().then(function () {
        return S.setConfig({ overlay: !!msg.enabled });
      }).then(async function (config) {
        if (msg.enabled && msg.tabId != null) await ensureOverlayInTab(msg.tabId);
        queueOverlay(null);
        broadcast({ type: "config", config: config });
        sendResponse({ ok: true, config: config });
      }).catch(function (e) {
        sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
      });
      return true;
    }

    if (msg.type === "LH_OVERLAY_OPEN") {
      openPanel({
        key: msg.key,
        eventId: msg.eventId,
        url: msg.url,
        title: msg.title
      });
      sendResponse({ ok: true });
      return true;
    }

    if (msg.type === "LH_CLEAR_DATA") {
      ready().then(function () {
        return S.clearAll();
      }).then(function () {
        badge();
        broadcast({ type: "cleared" });
        queueOverlay(null);
        sendResponse({ ok: true });
      }).catch(function (e) {
        sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
      });
      return true;
    }

    const isCmd = msg.type === "LH_CMD" || msg.type === "LH_BIND_IDENTITY" || msg.type === "LH_OPEN_PANEL" || msg.type === "LH_GET_STATUS";

    if (msg.type === "LH_BIND_IDENTITY") {
      ready().then(function () {
        return bindIdentity(msg.role, msg.tab);
      }).then(function (ids) {
        sendResponse({ ok: true, identities: ids });
        broadcast({ type: "identities", identities: ids });
        activateOverlayForTab(msg.tab);
      }).catch(function (e) { sendResponse({ ok: false, error: e.message }); });
      return true;
    }

    if (msg.type === "LH_OPEN_PANEL") {
      openPanel();
      sendResponse({ ok: true });
      return true;
    }

    if (msg.type === "LH_GET_STATUS") {
      ready().then(function () {
        sendResponse({
          ok: true,
          config: S.getConfig(),
          identities: S.getIdentities(),
          pins: S.getPins(),
          counts: { events: S.allEvents().length, findings: S.allFindings().length }
        });
      });
      return true;
    }

    if (msg.type === "LH_TOGGLE_PIN") {
      ready().then(function () {
        return S.togglePin(msg.tab);
      }).then(function (pins) {
        sendResponse({ ok: true, pins: pins, config: S.getConfig() });
        broadcast({ type: "pins", pins: pins, config: S.getConfig() });
        activateOverlayForTab(msg.tab);
      }).catch(function (e) { sendResponse({ ok: false, error: e.message }); });
      return true;
    }

    if (msg.type === "LH_SET_ANON") {
      ready().then(function () {
        return toggleAnon(msg.role);
      }).then(function (ids) {
        sendResponse({ ok: true, identities: ids });
        broadcast({ type: "identities", identities: ids });
      }).catch(function (e) { sendResponse({ ok: false, error: e.message }); });
      return true;
    }

    if (msg.type === "LH_CAPTURE_CONTROL") {
      captureControl(msg.action, msg.tab).then(function (state) {
        sendResponse({ ok: true, config: state.config, pins: state.pins });
        broadcast({ type: "capture", config: state.config, pins: state.pins });
        if (msg.action === "start") activateOverlayForTab(msg.tab);
      }).catch(function (e) { sendResponse({ ok: false, error: e.message }); });
      return true;
    }

    if (msg.type === "LH_DIAG_TAB") {
      ready().then(async function () {
        const tab = await tabsGet(msg.tabId);
        const host = tab && tab.url && X.safeUrl(tab.url) ? X.safeUrl(tab.url).host : "";
        const d = await diagTab(msg.tabId);
        const evs = S.recentEvents(2000).filter(function (e) { return X.hostOf(e) === host; });
        sendResponse({
          ok: true,
          data: Object.assign({}, d, {
            host: host,
            captures: evs.length,
            last: evs.length ? evs[evs.length - 1].ts : null,
            paused: S.getConfig().capturePaused
          })
        });
      }).catch(function (e) { sendResponse({ ok: false, error: e.message }); });
      return true;
    }

    if (msg.type === "LH_CMD") {
      const fromExtension = !!(sender && sender.id === chrome.runtime.id &&
        /^(?:chrome|moz)-extension:\/\//i.test(String(sender.url || "")));
      if (!fromExtension) {
        sendResponse({ ok: false, error: "Commands are only accepted from extension pages." });
        return true;
      }
      handleCmd(msg.cmd, msg.payload).then(function (data) {
        sendResponse({ ok: true, data: data });
      }).catch(function (e) {
        sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
      });
      return true;
    }

    if (!isCmd) return false;
    return false;
  });

  chrome.runtime.onConnect.addListener(function (port) {
    if (port.name !== "lh-panel") return;
    const fromExtension = !!(port.sender && port.sender.id === chrome.runtime.id &&
      /^(?:chrome|moz)-extension:\/\//i.test(String(port.sender.url || "")));
    if (!fromExtension) {
      try { port.disconnect(); } catch (e) { /* ignore */ }
      return;
    }
    ports.add(port);
    port.onDisconnect.addListener(function () { ports.delete(port); });

    ready().then(async function () {
      await S.flushEvents();
      const snap = S.snapshot(300);
      snap.events = snap.events.map(lightEvent);
      snap.findings = snap.findings.slice(0, 200);
      try { port.postMessage({ type: "snapshot", ...snap }); } catch (e) { /* ignore */ }
    });

    port.onMessage.addListener(function (msg) {
      if (!msg || msg.type !== "cmd") return;
      handleCmd(msg.cmd, msg.payload).then(function (data) {
        try { port.postMessage({ type: "res", rid: msg.rid, ok: true, data: data }); } catch (e) { /* ignore */ }
      }).catch(function (e) {
        try { port.postMessage({ type: "res", rid: msg.rid, ok: false, error: e && e.message ? e.message : String(e) }); } catch (e2) { /* ignore */ }
      });
    });
  });

  chrome.runtime.onInstalled.addListener(function () {
    ready().then(validatePins).then(badge);
  });
  chrome.runtime.onStartup.addListener(function () {
    ready().then(validatePins).then(badge);
  });

  if (chrome.tabs.onRemoved) {
    chrome.tabs.onRemoved.addListener(function (tabId) {
      ready().then(function () { return S.removePinByTab(tabId); }).then(function (pins) {
        if (pins) broadcast({ type: "pins", pins: pins });
      }).catch(function (e) { console.error(e); });
    });
  }

  setupWebRequest();

  ready().then(validatePins).then(badge);
})();
