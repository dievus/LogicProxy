/* LogicProxy - panel UI. Vanilla JS, no build step. */
(function () {
  "use strict";
  const $ = function (s) { return document.querySelector(s); };
  const X = LH.Extract;

  const state = {
    events: [],
    findings: [],
    config: {},
    identities: { A: null, B: null },
    pins: [],
    apiOperations: [],
    apiSelected: null,
    selectedId: null,
    replayEvent: null,
    replayRef: null,
    replayRefs: [],
    methodKey: "",
    pendingFocus: null,
    autoBackfillRequested: false
  };

  (function readFocusParam() {
    const params = new URLSearchParams(location.search);
    const finding = params.get("finding");
    const eventId = params.get("event");
    const url = params.get("url");
    if (!finding && !eventId && !url) return;
    state.pendingFocus = {
      key: finding || "",
      eventId: eventId || "",
      url: url || "",
      title: params.get("title") || ""
    };
  })();

  let port = null;
  let rid = 0;
  const pending = new Map();

  // ---- transport ----------------------------------------------------------
  function setConn(ok) {
    const el = $("#conn");
    el.textContent = ok ? "connected" : "reconnecting…";
    el.className = "pill " + (ok ? "ok" : "bad");
  }

  function connect() {
    try {
      port = chrome.runtime.connect({ name: "lh-panel" });
    } catch (e) {
      setConn(false);
      setTimeout(connect, 800);
      return;
    }
    setConn(true);
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(function () {
      void chrome.runtime.lastError;
      setConn(false);
      pending.forEach(function (p) { clearTimeout(p.t); p.reject(new Error("background disconnected")); });
      pending.clear();
      port = null;
      setTimeout(connect, 700);
    });
  }

  function cmd(name, payload, timeout) {
    if (!port) connect();
    return new Promise(function (resolve, reject) {
      const id = ++rid;
      const t = setTimeout(function () {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error("command timed out: " + name));
        }
      }, timeout || 25000);
      pending.set(id, { resolve: resolve, reject: reject, t: t });
      try {
        port.postMessage({ type: "cmd", cmd: name, payload: payload, rid: id });
      } catch (e) {
        clearTimeout(t);
        pending.delete(id);
        reject(e);
      }
    });
  }

  function onMessage(msg) {
    if (msg.type === "snapshot") {
      applySnapshot(msg);
    } else if (msg.type === "event") {
      addEvent(msg.event);
    } else if (msg.type === "event.update") {
      const i = state.events.findIndex(function (e) { return e.id === msg.event.id; });
      if (i >= 0) state.events[i] = msg.event;
      scheduleLiveRender();
    } else if (msg.type === "finding") {
      upsertFinding(msg.finding);
    } else if (msg.type === "identities") {
      state.identities = msg.identities || state.identities;
      renderIdentities();
      updateScope();
      renderLive();
      scheduleAutoBackfill();
    } else if (msg.type === "pins") {
      state.pins = msg.pins || [];
      if (msg.config) state.config = msg.config;
      renderPins();
      updateScope();
      if (msg.config && document.activeElement !== $("#cfg-hosts")) {
        $("#cfg-hosts").value = (state.config.allowHosts || []).join("\n");
      }
    } else if (msg.type === "config") {
      state.config = msg.config || state.config;
      renderOverlayState();
      updateScope();
      if (!state.config.autoDiff) state.autoBackfillRequested = false;
      else scheduleAutoBackfill();
    } else if (msg.type === "cleared") {
      state.events = [];
      state.findings = [];
      state.selectedId = null;
      state.replayEvent = null;
      state.replayRefs = [];
      state.replayRef = null;
      state.pendingFocus = null;
      state.methodKey = "";
      $("#live-detail").textContent = "Captured data was cleared.";
      $("#replay-results").textContent = "";
      $("#replay-verdict").classList.add("hidden");
      fillEditor();
      renderLive();
      renderFindings();
      renderSettings();
    } else if (msg.type === "capture") {
      if (msg.config) state.config = msg.config;
      state.pins = msg.pins || [];
      $("#pause").checked = !!state.config.capturePaused;
      if (state.config && document.activeElement !== $("#cfg-hosts")) {
        $("#cfg-hosts").value = (state.config.allowHosts || []).join("\n");
      }
      renderPins();
      updateScope();
    } else if (msg.type === "res") {
      const p = pending.get(msg.rid);
      if (!p) return;
      pending.delete(msg.rid);
      clearTimeout(p.t);
      if (msg.ok) p.resolve(msg.data);
      else p.reject(new Error(msg.error || "command failed"));
    }
  }

  // ---- formatting ---------------------------------------------------------
  function esc(el, text) { el.textContent = text == null ? "" : String(text); return el; }

  function hostOf(url) {
    try { return new URL(url).host; } catch (e) { return ""; }
  }

  function pathOf(url) {
    try { const u = new URL(url); return u.pathname + (u.search || ""); } catch (e) { return String(url || ""); }
  }

  function timeOf(ts) {
    try { return new Date(ts).toLocaleTimeString([], { hour12: false }); } catch (e) { return ""; }
  }

  function textBytes(value) {
    if (typeof value !== "string" || !value) return 0;
    try { return new TextEncoder().encode(value).length; } catch (e) { return value.length; }
  }

  function requestBytes(e) {
    if (!e) return null;
    return e.reqBytes != null ? e.reqBytes : textBytes(e.reqBody);
  }

  function responseBytes(e) {
    if (!e) return null;
    return e.resBytes != null ? e.resBytes : (e.resBody ? textBytes(e.resBody) : null);
  }

  function fmtBytes(n) {
    if (n == null || isNaN(n)) return "—";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) {
      const kb = n / 1024;
      return (kb < 10 ? kb.toFixed(1) : Math.round(kb)) + " KB";
    }
    return (n / (1024 * 1024)).toFixed(1) + " MB";
  }

  function identityOf(e) {
    if (!e) return "—";
    if (e.identity && e.identity !== "—") return e.identity;
    const ids = state.identities || {};
    if (ids.A && ids.A.tabId != null && ids.A.tabId === e.tabId) return "A";
    if (ids.B && ids.B.tabId != null && ids.B.tabId === e.tabId) return "B";
    return e.identity || "—";
  }

  function pretty(body) {
    if (body == null || body === "") return "";
    try { return JSON.stringify(JSON.parse(body), null, 2); } catch (e) { return String(body); }
  }

  function fmtHeaders(arr) {
    return (arr || []).map(function (h) { return h[0] + ": " + h[1]; }).join("\n");
  }

  function statusClass(s) {
    const c = String(s || 0)[0];
    return "s-" + (c === "2" || c === "3" || c === "4" || c === "5" ? c : "0");
  }

  function severityRank(s) {
    return s === "high" ? 3 : s === "medium" ? 2 : 1;
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  // ---- render: live -------------------------------------------------------
  let liveTimer = null;
  function scheduleLiveRender() {
    clearTimeout(liveTimer);
    liveTimer = setTimeout(renderLive, 50);
  }

  function groupKey(e) {
    if (e.pairId) return "pair:" + e.pairId;
    return "req:" + String(e.method || "") + "|" + e.url + "|" + (e.reqBody || "");
  }

  function groupEvents() {
    const map = new Map();
    state.events.forEach(function (e) {
      const key = groupKey(e);
      let g = map.get(key);
      if (!g) {
        g = { key: key, ts: e.ts || 0, method: e.method, url: e.url, by: { A: [], B: [], anon: [], other: [] }, events: [] };
        map.set(key, g);
      }
      g.events.push(e);
      g.ts = Math.max(g.ts, e.ts || 0);
      const id = identityOf(e);
      (g.by[id] || g.by.other).push(e);
    });
    return Array.from(map.values()).sort(function (a, b) { return b.ts - a.ts; });
  }

  function pickFor(list, targetUrl) {
    if (!list || !list.length) return null;
    const orig = list.filter(function (e) { return !e.replay; });
    if (orig.length) return orig[orig.length - 1];
    if (targetUrl) {
      const same = list.filter(function (e) { return e.url === targetUrl; });
      if (same.length) return same[same.length - 1];
    }
    return list[list.length - 1];
  }

  function groupMatches(g) {
    const method = ($("#live-method").value || "").toUpperCase();
    if (method && String(g.method || "").toUpperCase() !== method) return false;
    const q = ($("#live-filter").value || "").toLowerCase().trim();
    if (!q) return true;
    const parts = [g.method, g.url,
      g.by.A.map(function (e) { return e.status; }),
      g.by.B.map(function (e) { return e.status; }),
      g.by.anon.map(function (e) { return e.status; })
    ].join(" ");
    return parts.toLowerCase().indexOf(q) !== -1;
  }

  function statusCell(e, comp) {
    const td = document.createElement("td");
    if (e) {
      td.className = statusClass(e.status);
      const code = el("span", "", e.error ? "ERR" : (e.status || "?"));
      td.appendChild(code);
      const size = responseBytes(e);
      if (size != null) {
        const badge = el("span", "cell-size", fmtBytes(size));
        badge.title = size + " response bytes";
        td.appendChild(badge);
      }
      return td;
    }
    if (comp) {
      td.className = statusClass(comp.status);
      td.appendChild(el("span", "", comp.error ? "ERR" : (comp.status || "?")));
      const size = comp.bytes != null ? comp.bytes : (comp.body ? textBytes(comp.body) : null);
      if (size != null) {
        const badge = el("span", "cell-size", fmtBytes(size));
        badge.title = size + " response bytes";
        td.appendChild(badge);
      }
      return td;
    }
    td.textContent = "—";
    td.className = "muted";
    return td;
  }

  function buildGroupRow(g) {
    const a = pickFor(g.by.A, g.url);
    const base = a || pickFor(g.by.other, g.url) || g.events[0];
    const b = pickFor(g.by.B, base ? base.url : g.url);
    const anon = pickFor(g.by.anon, base ? base.url : g.url);
    const comps = {};
    g.events.forEach(function (e) { if (e.comparisons) Object.assign(comps, e.comparisons); });
    const tr = document.createElement("tr");
    tr.dataset.id = g.key;
    tr.appendChild(el("td", "", timeOf(g.ts)));
    tr.appendChild(el("td", "m-" + String(g.method || "").toUpperCase(), g.method || ""));
    tr.appendChild(el("td", "", hostOf(g.url)));
    tr.appendChild(el("td", "", pathOf(g.url)));
    const reqSize = requestBytes(base);
    const reqCell = el("td", "req-size", fmtBytes(reqSize));
    if (reqSize != null) reqCell.title = reqSize + " request body bytes";
    tr.appendChild(reqCell);
    const resSize = responseBytes(base);
    const resCell = el("td", "res-size", fmtBytes(resSize));
    if (resSize != null) resCell.title = resSize + " response bytes";
    tr.appendChild(resCell);
    tr.appendChild(statusCell(a, comps.A));
    const bCell = statusCell(b, comps.B);
    bCell.classList.add("col-b");
    tr.appendChild(bCell);
    tr.appendChild(statusCell(anon, comps.anon));
    tr.appendChild(el("td", "muted", (base && (base.transport || base.k)) || ""));
    tr.addEventListener("click", function () { selectGroup(g); });
    if (state.selectedId === g.key) tr.classList.add("sel");
    return tr;
  }

  function refreshMethodOptions() {
    const set = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
    state.events.forEach(function (e) {
      if (e && e.method) set.add(String(e.method).toUpperCase());
    });
    state.findings.forEach(function (f) {
      if (f && f.method) set.add(String(f.method).toUpperCase());
    });
    const list = Array.from(set).sort();
    const key = list.join(",");
    if (key === state.methodKey) return;
    state.methodKey = key;
    ["#live-method", "#findings-method"].forEach(function (sel) {
      const node = $(sel);
      if (!node) return;
      const current = node.value;
      while (node.options.length > 1) node.remove(1);
      list.forEach(function (m) {
        const o = el("option", "", m);
        o.value = m;
        node.appendChild(o);
      });
      node.value = list.indexOf(current) !== -1 ? current : "";
    });
  }

  function renderLive() {
    refreshMethodOptions();
    const body = $("#live-rows");
    body.textContent = "";
    const groups = groupEvents().filter(groupMatches).slice(0, 400);
    groups.forEach(function (g) { body.appendChild(buildGroupRow(g)); });
    $("#live-empty").classList.toggle("hidden", groups.length > 0);
    $("#live-count").textContent = groups.length + " shown / " + state.events.length + " events";
    updateStats();
  }

  function addEvent(e) {
    if (!e || !e.id) return;
    const i = state.events.findIndex(function (x) { return x.id === e.id; });
    if (i >= 0) state.events[i] = e;
    else state.events.push(e);
    if (state.events.length > 800) state.events.splice(0, state.events.length - 800);
    updateStats();
    scheduleLiveRender();
    refreshReplayOptions();
  }

  function updateStats() {
    $("#stat-events").textContent = state.events.length + " events";
    $("#stat-findings").textContent = state.findings.length + " findings";
    $("#badge-findings").textContent = String(state.findings.length);
  }

  function overlayOn() {
    return state.config.overlay !== false;
  }

  function renderOverlayState() {
    const btn = $("#live-overlay");
    if (btn) {
      const on = overlayOn();
      btn.textContent = "Overlay: " + (on ? "on" : "off");
      btn.classList.toggle("primary", on);
    }
    const cb = $("#cfg-overlay");
    if (cb) cb.checked = overlayOn();
  }

  async function toggleOverlay() {
    try {
      const res = await cmd("config.set", { patch: { overlay: !overlayOn() } }, 15000);
      state.config = res.config || state.config;
      renderOverlayState();
    } catch (e) {
      const status = $("#cfg-status") || $("#findings-status");
      if (status) status.textContent = "overlay: " + e.message;
    }
  }

  async function locateFinding(f) {
    const status = $("#findings-status");
    if (status) status.textContent = "locating…";
    try {
      if (!f.url) throw new Error("finding has no URL");
      const res = await cmd("overlay.focus", { key: f.key, url: f.url }, 15000);
      state.config.overlay = true;
      renderOverlayState();
      if (status) status.textContent = "highlighted on " + hostOf(res.tab && res.tab.url);
      setTimeout(function () { if (status) status.textContent = ""; }, 4000);
    } catch (e) {
      if (status) status.textContent = e.message;
    }
  }

  function eventBlock(e, label) {
    const wrap = el("div");
    const meta = el("div", "meta");
    const cls = label === "A" ? "A" : label === "B" ? "B" : label === "anon" ? "anon" : "none";
    meta.appendChild(el("span", "auth auth-" + cls, label));
    meta.appendChild(el("span", "", e.method));
    meta.appendChild(el("span", statusClass(e.status), "status " + (e.status || "?")));
    meta.appendChild(el("span", "", (e.ms || 0) + " ms"));
    meta.appendChild(el("span", "size-meta", "req " + fmtBytes(requestBytes(e))));
    const resSize = responseBytes(e);
    if (resSize != null) meta.appendChild(el("span", "size-meta", "res " + fmtBytes(resSize)));
    if (e.transport) meta.appendChild(el("span", "", e.transport));
    if (e.reqType) meta.appendChild(el("span", "", e.reqType));
    if (e.replay) meta.appendChild(el("span", "badge conf-low", "replay"));
    wrap.appendChild(meta);

    wrap.appendChild(el("h3", "", "Request"));
    const req = el("pre", "req");
    req.textContent = e.method + " " + e.url + "\n" + fmtHeaders(e.reqHeaders) + "\n\n" + pretty(e.reqBody);
    wrap.appendChild(req);

    wrap.appendChild(el("h3", "", "Response"));
    const res = el("pre", "res");
    res.textContent = (e.error ? "ERROR: " + e.error + "\n\n" : "") + fmtHeaders(e.resHeaders) + "\n\n" + pretty(e.resBody);
    wrap.appendChild(res);
    return wrap;
  }

  async function selectGroup(g) {
    state.selectedId = g.key;
    document.querySelectorAll("#live-rows tr").forEach(function (tr) {
      tr.classList.toggle("sel", tr.dataset.id === g.key);
    });
    const pane = $("#live-detail");
    pane.textContent = "loading…";
    const a = pickFor(g.by.A, g.url) || pickFor(g.by.other, g.url) || g.events[0];
    const b = pickFor(g.by.B, a ? a.url : g.url);
    const anon = pickFor(g.by.anon, a ? a.url : g.url);
    const picks = [a, b, anon].filter(Boolean);
    const ids = [];
    picks.forEach(function (e) { if (ids.indexOf(e.id) === -1) ids.push(e.id); });
    try {
      const events = await Promise.all(ids.map(function (id) {
        return cmd("event.get", { id: id }).then(function (r) { return r.event; });
      }));
      renderGroupDetail(g, events.filter(Boolean));
    } catch (e) {
      pane.textContent = "Could not load event: " + e.message;
    }
  }

  function schedulePendingFocus() {
    if (!state.pendingFocus) return;
    const p = state.pendingFocus;
    state.pendingFocus = null;
    setTimeout(function () {
      applyFocus(p).catch(function (e) {
        $("#live-detail").textContent = "Could not open the linked finding: " + e.message;
      });
    }, 300);
  }

  async function loadFinding(key) {
    let f = state.findings.filter(function (x) { return x.key === key; })[0] || null;
    if (!f) {
      try {
        const res = await cmd("finding.get", { key: key });
        f = res && res.finding ? res.finding : null;
        if (f) upsertFinding(f);
      } catch (e) { /* fall through */ }
    }
    return f;
  }

  async function applyFocus(p) {
    const known = p.key ? await loadFinding(p.key) : null;
    let event = null;

    // DOM-only findings use a synthetic event id that was never stored.
    if (p.eventId && String(p.eventId).indexOf("dom_") !== 0) {
      try {
        const res = await cmd("event.get", { id: p.eventId });
        event = res && res.event ? res.event : null;
      } catch (e) { /* fall through */ }
    }
    const allowUrlFallback = !known || !!known.eventId || /^(replay|probe)-/.test(String(known.rule || ""));
    if (!event && p.url && allowUrlFallback) {
      const same = state.events.filter(function (e) { return e.url === p.url; });
      if (same.length) event = same[same.length - 1];
    }
    if (!event && known && known.eventId && String(known.eventId).indexOf("dom_") !== 0) {
      try {
        const res = await cmd("event.get", { id: known.eventId });
        event = res && res.event ? res.event : null;
      } catch (e) { /* fall through */ }
    }

    if (event) {
      await focusEvent(event, p);
      return;
    }
    if (p.key) {
      focusFindingCard(p.key);
      return;
    }
    $("#live-detail").textContent = "The linked finding or request is no longer stored.";
  }

  function focusBanner(event, p) {
    const wrap = el("div", "focus-banner");
    const text = el("span");
    text.appendChild(document.createTextNode("Opened from overlay: "));
    text.appendChild(el("b", "", p.title || ((event.method || "") + " " + pathOf(event.url))));
    wrap.appendChild(text);
    if (p.key) {
      const all = el("button", "", "All findings");
      all.addEventListener("click", function () {
        showAllFindings(p.key);
      });
      wrap.appendChild(all);
    }
    return wrap;
  }

  function showAllFindings(key) {
    $("#findings-filter").value = "";
    $("#findings-method").value = "";
    $("#findings-status").textContent = "";
    switchTab("findings");
    renderFindings();
    setTimeout(function () { flashFinding(key); }, 60);
  }

  function flashFinding(key) {
    if (!key) return;
    const cards = Array.prototype.slice.call(document.querySelectorAll("#finding-list .finding"));
    const card = cards.filter(function (c) { return c.dataset.key === key; })[0];
    if (!card) {
      $("#findings-status").textContent = "That finding is not in the current panel snapshot.";
      return;
    }
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    card.classList.add("focus-flash");
    setTimeout(function () { card.classList.remove("focus-flash"); }, 2600);
  }

  function focusFindingCard(key) {
    $("#findings-filter").value = "";
    $("#findings-method").value = "";
    $("#findings-status").textContent = "";
    switchTab("findings");
    renderFindings();
    setTimeout(function () { flashFinding(key); }, 80);
  }

  async function focusEvent(event, p) {
    $("#live-method").value = "";
    $("#live-filter").value = "";
    switchTab("live");
    let group = findGroupForEvent(event);
    if (!group) {
      if (!state.events.some(function (e) { return e.id === event.id; })) {
        state.events.push(event);
        if (state.events.length > 800) state.events.splice(0, state.events.length - 800);
      }
      renderLive();
      group = findGroupForEvent(event);
    }
    if (!group) {
      const pane = $("#live-detail");
      pane.textContent = "";
      pane.appendChild(focusBanner(event, p));
      pane.appendChild(eventBlock(event, identityOf(event)));
      pane.scrollTop = 0;
      return;
    }
    state.selectedId = group.key;
    renderLive();
    await selectGroup(group);
    const pane = $("#live-detail");
    const banner = focusBanner(event, p);
    if (pane.firstChild) pane.insertBefore(banner, pane.firstChild);
    else pane.appendChild(banner);
    pane.scrollTop = 0;
  }

  function findGroupForEvent(event) {
    const groups = groupEvents();
    return groups.filter(function (g) {
      return g.events.some(function (e) { return e.id === event.id; });
    })[0] || null;
  }

  function comparisonBlock(comp, label) {
    const wrap = el("div");
    const meta = el("div", "meta");
    const cls = label === "A" ? "A" : label === "B" ? "B" : "anon";
    meta.appendChild(el("span", "auth auth-" + cls, label));
    meta.appendChild(el("span", statusClass(comp.status), "status " + (comp.status || "?")));
    const compSize = comp.bytes != null ? comp.bytes : (comp.body ? textBytes(comp.body) : null);
    if (compSize != null) meta.appendChild(el("span", "size-meta", "res " + fmtBytes(compSize)));
    meta.appendChild(el("span", "badge conf-low", "replay result"));
    if (comp.url) meta.appendChild(el("span", "muted", pathOf(comp.url)));
    wrap.appendChild(meta);
    const pre = el("pre", "res");
    pre.textContent = comp.error ? ("ERROR: " + comp.error) : pretty(comp.body);
    wrap.appendChild(pre);
    return wrap;
  }

  function renderGroupDetail(g, events) {
    const pane = $("#live-detail");
    pane.textContent = "";
    const byId = {};
    const comps = {};
    events.forEach(function (e) {
      const id = identityOf(e);
      if (!byId[id] || (!e.replay && byId[id].replay)) byId[id] = e;
      if (e.comparisons) Object.assign(comps, e.comparisons);
    });
    g.events.forEach(function (e) { if (e.comparisons) Object.assign(comps, e.comparisons); });
    ["A", "B", "anon"].forEach(function (id) {
      if (byId[id]) pane.appendChild(eventBlock(byId[id], id));
      else if (comps[id]) pane.appendChild(comparisonBlock(comps[id], id));
    });
    // Captures from tabs that are not bound to A/B still need their request
    // and response rendered; previously they fell through as "no counterpart".
    Object.keys(byId).forEach(function (id) {
      if (id === "A" || id === "B" || id === "anon") return;
      pane.appendChild(eventBlock(byId[id], id === "—" ? "capture" : id));
    });
    const hasCounterpart = !!(byId.B || byId.anon || comps.B || comps.anon);
    if (!hasCounterpart) {
      const a = byId.A || events[0] || g.events[0];
      let reason = "No B or unauthenticated counterpart yet.";
      if (a && a.autoError) reason = "Auto-diff failed: " + a.autoError;
      else if (a && a.autoSkip) reason = "Auto-diff skipped: " + a.autoSkip;
      pane.appendChild(el("p", "muted", reason));
      const pair = el("button", "primary", "Pair this request");
      pair.addEventListener("click", function () { pairNow(g); });
      pane.appendChild(pair);
    }

    const base = byId.A || byId.B || byId.anon;
    if (base && base.k === "http") {
      const row = el("div", "row");
      const replay = el("button", "", "Replay");
      replay.addEventListener("click", function () { openReplayFor(base, "plain"); });
      const diff = el("button", "", "Differential…");
      diff.addEventListener("click", function () { openReplayFor(base, "diff"); });
      row.appendChild(replay);
      row.appendChild(diff);
      pane.appendChild(row);
    }
  }

  async function pairNow(g) {
    const base = pickFor(g.by.A, g.url) || pickFor(g.by.other, g.url) || g.events[0];
    if (!base) return;
    const bAnon = !state.identities.B || !!state.identities.B.anon;
    const ref = bAnon ? X.primaryRef(base) : null;
    try {
      $("#live-detail").textContent = "pairing…";
      await cmd("replay.run", { eventId: base.id, ref: ref, bValue: "" }, 120000);
      const snap = await cmd("snapshot", {}, 30000);
      applySnapshot(snap);
      const next = groupEvents().filter(function (x) {
        return x.events.some(function (e) { return e.id === base.id; });
      })[0];
      if (next) selectGroup(next);
    } catch (e) {
      $("#live-detail").textContent = "Pairing failed: " + e.message;
    }
  }

  // ---- render: findings ---------------------------------------------------
  function renderFindings() {
    refreshMethodOptions();
    const list = $("#finding-list");
    list.textContent = "";
    const sev = $("#findings-filter").value;
    const method = ($("#findings-method").value || "").toUpperCase();
    const items = state.findings
      .filter(function (f) { return !sev || f.severity === sev; })
      .filter(function (f) { return !method || String(f.method || "").toUpperCase() === method; })
      .slice()
      .sort(function (a, b) { return (severityRank(b.severity) - severityRank(a.severity)) || ((b.ts || 0) - (a.ts || 0)); });
    items.forEach(function (f) { list.appendChild(buildFinding(f)); });
    $("#findings-empty").classList.toggle("hidden", items.length > 0);
    updateStats();
  }

  function buildFinding(f) {
    const card = el("article", "finding " + (f.severity || "low"));
    if (f.key) card.dataset.key = f.key;
    const head = el("header");
    head.appendChild(el("span", "badge " + (f.severity || "low"), f.severity || "low"));
    head.appendChild(el("span", "badge conf-" + (f.confidence || "low"), f.confidence || "low"));
    head.appendChild(el("span", "rule", f.rule));
    if (f.identity) head.appendChild(el("span", "badge conf-low", f.identity));
    if (f.count > 1) head.appendChild(el("span", "rule", "×" + f.count));
    card.appendChild(head);

    const h = el("h3", "", f.title || f.rule);
    card.appendChild(h);
    card.appendChild(el("div", "endpoint", f.endpoint));
    if (f.detail) card.appendChild(el("div", "body", f.detail));

    const actions = el("div", "actions");
    if (f.replayable && f.eventId) {
      const replay = el("button", "", "Replay");
      replay.addEventListener("click", function () { openFinding(f.eventId, "plain"); });
      const diff = el("button", "primary", "Differential…");
      diff.addEventListener("click", function () { openFinding(f.eventId, "diff"); });
      actions.appendChild(replay);
      actions.appendChild(diff);
    }
    if (f.url) {
      const locate = el("button", "", "Show on page");
      locate.title = "Open the overlay in the target tab and highlight the matching element";
      locate.addEventListener("click", function () { locateFinding(f); });
      actions.appendChild(locate);
    }
    card.appendChild(actions);

    const det = el("details");
    det.appendChild(el("summary", "", "evidence"));
    const ev = f.evidence || {};
    const pre = el("pre");
    let text = "";
    if (ev.reqHeaders) text += (f.method || "") + " " + (f.url || "") + "\n" + fmtHeaders(ev.reqHeaders) + "\n\n" + pretty(ev.reqBody);
    if (ev.resBody != null) text += "\n\n--- response " + (ev.status || "") + " ---\n" + pretty(ev.resBody);
    if (ev.variants) text += "\n\nvariants:\n" + JSON.stringify(ev.variants, null, 2);
    if (ev.responses) text += "\n\nresponses:\n" + JSON.stringify(ev.responses, null, 2);
    if (ev.cookies) text += "\n\ncookies:\n" + JSON.stringify(ev.cookies, null, 2);
    pre.textContent = text;
    det.appendChild(pre);
    card.appendChild(det);
    return card;
  }

  function upsertFinding(f) {
    if (!f || !f.key) return;
    const i = state.findings.findIndex(function (x) { return x.key === f.key; });
    if (i >= 0) state.findings[i] = f;
    else state.findings.push(f);
    updateStats();
    if ($("#tab-findings").classList.contains("active")) renderFindings();
  }

  // ---- render: identities -------------------------------------------------
  function identCard(role) {
    const id = state.identities[role];
    const card = el("div", "ident");
    card.appendChild(el("b", "", "Identity " + role + " "));
    if (!id) {
      card.appendChild(el("span", "muted", role === "B" ? "not bound (diff uses unauth)" : "not bound"));
      return card;
    }
    if (id.anon) {
      card.appendChild(el("span", "badge low", "unauthenticated"));
      return card;
    }
    card.appendChild(el("span", "", (id.host || hostOf(id.url)) + "  "));
    if (id.incognito) card.appendChild(el("span", "badge low", "incognito"));
    card.appendChild(el("div", "u", id.url || ""));
    return card;
  }

  function renderIdentities() {
    [$("#replay-identities"), $("#settings-identities")].forEach(function (wrap) {
      if (!wrap) return;
      wrap.textContent = "";
      wrap.appendChild(identCard("A"));
      wrap.appendChild(identCard("B"));
    });
    updateIdentityColumns();
  }

  function updateIdentityColumns() {
    const table = $("#live-table");
    if (!table) return;
    const bAnon = !state.identities.B || !!state.identities.B.anon;
    table.classList.toggle("hide-b", bAnon);
  }

  function renderPins() {
    const wrap = $("#pins");
    if (!wrap) return;
    wrap.textContent = "";
    (state.pins || []).forEach(function (p) {
      const card = el("div", "ident");
      card.appendChild(el("b", "", "tab " + p.tabId + " "));
      if (p.incognito) card.appendChild(el("span", "badge low", "incognito"));
      card.appendChild(el("div", "u", p.url || ""));
      wrap.appendChild(card);
    });
    const empty = (state.pins || []).length === 0;
    $("#pins-empty").classList.toggle("hidden", !empty);
    wrap.classList.toggle("hidden", empty);
  }

  function updateScope() {
    const pins = state.pins || [];
    const hosts = (state.config && state.config.allowHosts) || [];
    const ids = state.identities || {};
    const labelFor = function (tabId) {
      if (ids.A && ids.A.tabId != null && ids.A.tabId === tabId) return "A";
      if (ids.B && ids.B.tabId != null && ids.B.tabId === tabId) return "B";
      return "tab " + tabId;
    };
    $("#live-scope").textContent = !hosts.length
      ? "scope: no hosts — capture off (pin a tab or add a host)"
      : (pins.length
        ? "scope: " + pins.map(function (p) { return labelFor(p.tabId); }).join(", ")
        : "scope: " + hosts.join(", "));
    const auto = $("#live-autodiff");
    if (auto) auto.textContent = (state.config && state.config.autoDiff) ? "auto-diff: on" : "auto-diff: off";
  }

  // ---- render: replay -----------------------------------------------------
  function refreshReplayOptions() {
    const sel = $("#replay-event");
    if (!sel) return;
    const current = sel.value;
    const list = state.events
      .filter(function (e) { return e.k === "http"; })
      .slice(-150)
      .reverse();
    sel.textContent = "";
    const ph = el("option", "", "— pick a capture —");
    ph.value = "";
    sel.appendChild(ph);
    list.forEach(function (e) {
      const o = el("option", "", (e.method || "GET") + " " + pathOf(e.url) + "  [" + (e.status || "?") + "]");
      o.value = e.id;
      sel.appendChild(o);
    });
    if (current && state.events.some(function (e) { return e.id === current; })) sel.value = current;
    else if (state.replayEvent && state.replayEvent.id) sel.value = state.replayEvent.id;
  }

  async function loadReplayEvent(id) {
    if (!id) {
      state.replayEvent = null;
      setReplayRefs([], 0);
      fillEditor();
      return;
    }
    const res = await cmd("event.get", { id: id });
    state.replayEvent = res.event || null;
    fillEditor();
  }

  function headerText(pairs) {
    return (pairs || []).map(function (h) { return h[0] + ": " + h[1]; }).join("\n");
  }

  function parseHeaderText(text) {
    const pairs = [];
    String(text || "").split(/\r?\n/).forEach(function (line) {
      const i = line.indexOf(":");
      if (i > 0) {
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim();
        if (k) pairs.push([k, v]);
      }
    });
    return pairs;
  }

  function editorSpec() {
    const base = state.replayEvent;
    const method = String($("#edit-method").value || "GET").toUpperCase();
    let url = $("#edit-url").value.trim();
    try { url = new URL(url, base && base.url ? base.url : undefined).href; } catch (e) { /* keep */ }
    const headers = parseHeaderText($("#edit-headers").value);
    const body = (method === "GET" || method === "HEAD") ? null : ($("#edit-body").value || null);
    const ctPair = headers.filter(function (h) { return h[0].toLowerCase() === "content-type"; })[0];
    const contentType = (ctPair && ctPair[1]) || (base && base.reqContentType) || "";
    return { method: method, url: url, headers: headers, body: body, contentType: contentType };
  }

  function editorCap() {
    const s = editorSpec();
    return Object.assign({}, state.replayEvent || {}, {
      method: s.method,
      url: s.url,
      reqHeaders: s.headers,
      reqBody: s.body,
      reqContentType: s.contentType
    });
  }

  function fillEditor() {
    const e = state.replayEvent;
    $("#replay-source").textContent = e ? "captured from identity " + identityOf(e) : "";
    $("#edit-method").value = e ? String(e.method || "GET").toUpperCase() : "GET";
    $("#edit-url").value = e ? (e.url || "") : "";
    $("#edit-headers").value = e ? headerText(e.reqHeaders) : "";
    $("#edit-body").value = e && e.reqBody != null ? e.reqBody : "";
    $("#replay-plain-run").disabled = !e;
    $("#replay-probe").disabled = !e;
    $("#replay-plain-out").classList.add("hidden");
    $("#replay-plain-status").textContent = "";
    if (e) refreshEditorRefs(0);
  }

  function refreshEditorRefs(keepIndex) {
    const cap = editorCap();
    const refs = X.collectRefs(cap).filter(function (r) { return r.side === "req"; });
    setReplayRefs(refs, keepIndex == null ? 0 : keepIndex);
  }

  let refTimer = null;
  function scheduleRefRefresh() {
    clearTimeout(refTimer);
    refTimer = setTimeout(function () { refreshEditorRefs(); }, 400);
  }

  function refLabel(r) {
    let place;
    if (r.where === "url-path") place = "path[" + r.index + "] after " + r.key;
    else if (r.where === "url-query") place = "query " + r.key;
    else if (r.where === "body-json") place = "body " + r.path;
    else if (r.where === "body-form") place = "form " + r.key;
    else place = r.where;
    return place + " = " + r.value + "   (score " + r.score + ")";
  }

  function setReplayRefs(refs, keepIndex) {
    state.replayRefs = refs || [];
    const sel = $("#replay-ref");
    sel.textContent = "";
    state.replayRefs.forEach(function (r, i) {
      const o = el("option", "", refLabel(r));
      o.value = String(i);
      sel.appendChild(o);
    });
    let idx = keepIndex == null ? 0 : keepIndex;
    if (!state.replayRefs[idx]) idx = 0;
    state.replayRef = state.replayRefs[idx] || null;
    if (state.replayRefs.length) sel.value = String(idx);
    fillReplayFields();
  }

  function fillReplayFields() {
    const ref = state.replayRef;
    $("#replay-key").value = ref
      ? (ref.where === "url-path" ? "path[" + ref.index + "] (after " + ref.key + ")" : (ref.key || ref.path || ""))
      : "no reference — session comparison";
    $("#replay-a-value").value = ref ? ref.value : "";
    $("#replay-run").disabled = !state.replayEvent;
  }

  function ensureReplayOption(event) {
    const sel = $("#replay-event");
    if (!sel || !event || !event.id) return;
    for (let i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === event.id) { sel.value = event.id; return; }
    }
    const o = el("option", "", (event.method || "GET") + " " + pathOf(event.url) + "  [pinned]");
    o.value = event.id;
    sel.appendChild(o);
    sel.value = event.id;
  }

  async function openFinding(id, mode) {
    try {
      const res = await cmd("event.get", { id: id });
      if (!res.event) throw new Error("capture pruned");
      openReplayFor(res.event, mode);
    } catch (e) {
      alert("Could not open replay: " + e.message);
    }
  }

  async function openReplayFor(event, mode) {
    switchTab("replay");
    state.replayEvent = event;
    refreshReplayOptions();
    ensureReplayOption(event);
    fillEditor();
    $("#replay-verdict").classList.add("hidden");
    $("#replay-results").textContent = "";
    if (mode === "diff") {
      const card = $("#replay-diff-card");
      if (card && card.scrollIntoView) card.scrollIntoView({ behavior: "smooth", block: "start" });
      setTimeout(function () { const b = $("#replay-b-value"); if (b) b.focus(); }, 250);
    }
  }

  async function runPlainReplay() {
    const status = $("#replay-plain-status");
    const out = $("#replay-plain-out");
    if (!state.replayEvent) { status.textContent = "Pick a capture."; return; }
    const spec = editorSpec();
    if (!spec.url) { status.textContent = "Enter a URL."; return; }
    const auth = $("#replay-auth").value;
    const count = Math.max(1, Math.min(20, Number($("#replay-count").value) || 1));
    const parallel = $("#replay-parallel").checked && count > 1;
    if (count > 1 && !confirm("Send " + count + " " + (parallel ? "concurrent" : "sequential") +
      " copies of this request? This can create real state changes.")) return;
    status.textContent = count > 1 ? ("sending " + count + "…") : "sending…";
    out.classList.add("hidden");
    try {
      const data = await cmd("replay.custom", {
        eventId: state.replayEvent.id,
        spec: spec,
        auth: auth,
        count: count,
        parallel: parallel
      }, 120000);
      const results = data.results || [data.result || {}];
      const ok = results.filter(function (r) { return r && r.ok && r.status >= 200 && r.status < 300; }).length;
      const codes = results.map(function (r) { return r && r.status; }).join(",");
      const tabLabel = data.tab ? hostOf(data.tab.url) : (data.auth === "anon" ? "background (no cookies)" : "—");
      status.textContent = "HTTP " + codes +
        (results.length > 1 ? " · " + ok + "/" + results.length + " 2xx" : "") +
        " · " + data.ms + " ms · " + (data.auth === "anon" ? "unauthenticated" : "auth " + data.auth) +
        " · " + tabLabel;
      out.textContent = results.map(function (r, i) {
        return "--- #" + (i + 1) + " HTTP " + (r && r.status) + " ---\n" +
          (r && r.error ? ("ERROR: " + r.error)
            : (fmtHeaders((r && r.headers) || []) + "\n\n" + pretty(r && r.body)));
      }).join("\n\n");
      out.classList.remove("hidden");
    } catch (e) {
      status.textContent = "error: " + e.message;
      out.classList.add("hidden");
    }
  }

  // ---- API / OpenAPI ------------------------------------------------------
  function renderApi() {
    const list = $("#api-ops");
    list.textContent = "";
    const q = ($("#api-filter").value || "").toLowerCase().trim();
    const ops = (state.apiOperations || []).filter(function (op) {
      if (!q) return true;
      return (op.method + " " + op.path + " " + (op.summary || "")).toLowerCase().indexOf(q) !== -1;
    });
    ops.slice(0, 500).forEach(function (op) {
      const tr = document.createElement("tr");
      tr.appendChild(el("td", "m-" + op.method, op.method));
      tr.appendChild(el("td", "", op.path || pathOf(op.url)));
      tr.appendChild(el("td", "muted", op.summary || ""));
      if (state.apiSelected && state.apiSelected.url === op.url && state.apiSelected.method === op.method) {
        tr.classList.add("sel");
      }
      tr.addEventListener("click", function () { selectApiOp(op); });
      list.appendChild(tr);
    });
    $("#api-count").textContent = (state.apiOperations || []).length ? "(" + state.apiOperations.length + ")" : "";
    $("#api-empty").classList.toggle("hidden", ops.length > 0);
  }

  function selectApiOp(op) {
    state.apiSelected = op;
    $("#api-op-card").style.display = "block";
    $("#api-op-title").textContent = op.method + " " + (op.path || pathOf(op.url));
    $("#api-op-preview").textContent = op.method + " " + op.url + "\n" +
      fmtHeaders(op.headers || []) + "\n\n" + pretty(op.body);
    $("#api-probe-status").textContent = "";
    $("#probe-results").textContent = "";
    renderApi();
    const card = $("#api-op-card");
    if (card.scrollIntoView) card.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function loadSpec(url, detect) {
    const status = $("#api-status");
    if (!url) { status.textContent = "Enter a " + (detect ? "base" : "spec") + " URL."; return; }
    status.textContent = detect ? "detecting…" : "loading…";
    try {
      const data = detect
        ? await cmd("api.autodetect", { base: url }, 90000)
        : await cmd("api.load", { url: url }, 90000);
      state.apiOperations = data.operations || [];
      state.apiSelected = null;
      $("#api-op-card").style.display = "none";
      $("#api-title").textContent = [data.title, data.version].filter(Boolean).join(" · ");
      if (data.specUrl) $("#api-url").value = data.specUrl;
      if (!$("#api-base").value && data.base) $("#api-base").value = data.base;
      renderApi();
      status.textContent = state.apiOperations.length + " operation(s)";
    } catch (e) {
      status.textContent = "error: " + e.message;
    }
  }

  function openApiInReplay() {
    const op = state.apiSelected;
    if (!op) return;
    const ev = {
      id: null,
      k: "http",
      method: op.method,
      url: op.url,
      reqHeaders: (op.headers || []).map(function (h) { return [h[0], h[1]]; }),
      reqContentType: op.contentType || "",
      reqBody: op.body || null,
      status: 0,
      resHeaders: [],
      resBody: ""
    };
    openReplayFor(ev, "plain");
  }

  async function runApiProbe() {
    const op = state.apiSelected;
    if (!op) return;
    const options = {
      values: $("#probe-values").checked,
      refs: $("#probe-refs").checked,
      mass: $("#probe-mass").checked,
      unauth: $("#probe-unauth").checked
    };
    if (!options.values && !options.refs && !options.mass && !options.unauth) {
      $("#api-probe-status").textContent = "Pick at least one probe type.";
      return;
    }
    if (!confirm("Probe " + op.method + " " + (op.path || op.url) + "?\n\nThis sends mutated requests with the current session. " +
      "Enable mutation replay only if you are authorized to create/modify state.")) return;
    const status = $("#api-probe-status");
    status.textContent = "probing…";
    $("#probe-results").textContent = "";
    try {
      const data = await cmd("probe.run", { spec: op, options: options, auth: "origin" }, 180000);
      status.textContent = data.count + " variant(s) · " + data.findings + " finding(s)";
      renderProbeData(data, $("#probe-results"));
    } catch (e) {
      status.textContent = "error: " + e.message;
    }
  }

  async function runReplayProbe() {
    if (!state.replayEvent) { $("#replay-plain-status").textContent = "Pick a capture."; return; }
    const spec = editorSpec();
    if (!spec.url) { $("#replay-plain-status").textContent = "Enter a URL."; return; }
    if (!confirm("Probe values and references on " + spec.method + " " + spec.url + "?\n\n" +
      "This sends mutated requests with the current session.")) return;
    const status = $("#replay-plain-status");
    const out = $("#replay-probe-out");
    status.textContent = "probing…";
    out.textContent = "";
    try {
      const data = await cmd("probe.run", {
        eventId: state.replayEvent.id,
        spec: spec,
        options: { values: true, refs: true, mass: false, unauth: false },
        auth: "origin"
      }, 180000);
      status.textContent = data.count + " variant(s) · " + data.findings + " finding(s)";
      renderProbeData(data, out);
    } catch (e) {
      status.textContent = "error: " + e.message;
    }
  }

  function renderProbeData(data, container) {
    container.textContent = "";
    const table = el("table", "results");
    const thead = el("thead");
    const hr = el("tr");
    ["variant", "kind", "status", "bytes", "similarity"].forEach(function (h) { hr.appendChild(el("th", "", h)); });
    thead.appendChild(hr);
    table.appendChild(thead);
    const tbody = el("tbody");
    (data.results || []).forEach(function (r) {
      const tr = el("tr");
      tr.appendChild(el("td", "", r.label));
      tr.appendChild(el("td", "", r.kind || ""));
      tr.appendChild(el("td", statusClass(r.status), r.status || (r.error ? "ERR" : "")));
      tr.appendChild(el("td", "", String(r.bytes || 0)));
      tr.appendChild(el("td", "", r.kind === "base" ? "—" : Math.round((r.similarity || 0) * 100) + "%"));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    container.appendChild(table);

    const det = el("details");
    det.appendChild(el("summary", "", "variant responses"));
    const pre = el("pre");
    pre.textContent = (data.results || []).map(function (r) {
      return "===== " + r.label + " (" + (r.status || "?") + ") =====\n" + (r.error ? "ERROR: " + r.error : pretty(r.body));
    }).join("\n\n");
    det.appendChild(pre);
    container.appendChild(det);
  }

  async function runReplay() {
    const status = $("#replay-status");
    const out = $("#replay-results");
    const verdictEl = $("#replay-verdict");
    const keep = state.replayRefs.indexOf(state.replayRef);
    refreshEditorRefs(keep >= 0 ? keep : 0);
    if (!state.replayEvent) { status.textContent = "Pick a capture first."; return; }
    const aAnon = !!(state.identities.A && state.identities.A.anon);
    const bAnon = !state.identities.B || !!state.identities.B.anon;
    if (aAnon && bAnon) { status.textContent = "A and B cannot both be unauthenticated."; return; }
    const bValue = $("#replay-b-value").value.trim();
    if (!bAnon && state.replayRef && !bValue) { status.textContent = "B is authenticated and an object reference is selected: enter B's own object ID (the control)."; return; }
    const overrides = editorSpec();
    status.textContent = state.replayRef ? "running…" : "running session comparison…";
    out.textContent = "";
    try {
      const data = await cmd("replay.run", {
        eventId: state.replayEvent.id,
        ref: state.replayRef || null,
        bValue: bValue,
        overrides: overrides
      }, 120000);
      const v = data.verdict;
      verdictEl.className = "verdict " + v.verdict;
      const simLines = Object.keys(v.sim || {}).map(function (k) {
        return k.replace(/_/g, " ") + ": " + Math.round(v.sim[k] * 100) + "%";
      });
      verdictEl.textContent = [
        v.verdict.toUpperCase() + "  (" + v.confidence + " confidence)",
        v.note,
        ""
      ].concat(simLines).join("\n");
      verdictEl.classList.remove("hidden");
      status.textContent = "";

      const table = el("table", "results");
      const thead = el("thead");
      const hr = el("tr");
      ["variant", "identity", "status", "bytes", "method", "url"].forEach(function (h) { hr.appendChild(el("th", "", h)); });
      thead.appendChild(hr);
      table.appendChild(thead);
      const tbody = el("tbody");
      v.rows.forEach(function (r) {
        const spec = (data.sent || []).find(function (s) { return s.label === r.label; }) || {};
        const tr = el("tr");
        tr.appendChild(el("td", "", r.label));
        tr.appendChild(el("td", "", spec.identity || ""));
        tr.appendChild(el("td", statusClass(r.status), r.status || (r.error ? "ERR" : "")));
        tr.appendChild(el("td", "", String(r.bytes || 0)));
        tr.appendChild(el("td", "", spec.method || ""));
        tr.appendChild(el("td", "", spec.url ? pathOf(spec.url) : ""));
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      out.appendChild(table);

      const det = el("details");
      det.appendChild(el("summary", "", "response bodies"));
      const pre = el("pre");
      pre.textContent = Object.keys(data.results).map(function (k) {
        const r = data.results[k] || {};
        return "===== " + k + " (" + (r.status || "?") + ") =====\n" + (r.error ? "ERROR: " + r.error : pretty(r.body));
      }).join("\n\n");
      det.appendChild(pre);
      out.appendChild(det);

      if (data.verdict.verdict === "confirmed" || data.verdict.verdict === "possible-leak") {
        const note = el("p", "muted", "Saved as a finding. Open the Findings tab.");
        out.appendChild(note);
      }
    } catch (e) {
      status.textContent = "";
      verdictEl.className = "verdict";
      verdictEl.textContent = "Replay failed: " + e.message;
      verdictEl.classList.remove("hidden");
    }
  }

  // ---- settings -----------------------------------------------------------
  function renderSettings() {
    const c = state.config || {};
    $("#cfg-hosts").value = (c.allowHosts || []).join("\n");
    $("#cfg-active").checked = !!c.activeReplay;
    $("#cfg-mutations").checked = !!c.allowMutations;
    $("#cfg-autodiff").checked = !!c.autoDiff;
    $("#cfg-autodiff-mut").checked = !!c.autoDiffMutations;
    $("#cfg-overlay").checked = overlayOn();
    $("#cfg-allowed").value = (c.allowedSensitive || []).join(", ");
    $("#cfg-max").value = c.maxEvents || 3000;
    $("#cfg-retention").value = c.retentionHours != null ? c.retentionHours : 0;
    $("#cfg-body-limit").value = c.bodyLimit || 32768;
    $("#cfg-retain-auth").checked = c.retainAuthHeaders === true;
    $("#pause").checked = !!c.capturePaused;
    renderIdentities();
    renderPins();
    renderOverlayState();
    updateScope();
  }

  async function saveSettings() {
    const nextAuto = $("#cfg-autodiff").checked;
    if (nextAuto && !(state.config && state.config.autoDiff)) {
      if (!confirm("Enable auto-diff?\n\nEvery new in-scope request with a safe method will be replayed automatically " +
        "as B or unauthenticated. This sends real requests. It only starts with new traffic; stored history is not replayed.")) {
        $("#cfg-autodiff").checked = false;
        return;
      }
    }
    const patch = {
      allowHosts: $("#cfg-hosts").value.split(/\n+/).map(function (s) { return s.trim(); }).filter(Boolean),
      activeReplay: $("#cfg-active").checked,
      allowMutations: $("#cfg-mutations").checked,
      autoDiff: nextAuto,
      autoDiffAcknowledged: nextAuto ? true : !!(state.config && state.config.autoDiffAcknowledged),
      autoDiffMutations: $("#cfg-autodiff-mut").checked,
      overlay: $("#cfg-overlay").checked,
      allowedSensitive: $("#cfg-allowed").value.split(",").map(function (s) { return s.trim(); }).filter(Boolean),
      maxEvents: Math.max(200, Number($("#cfg-max").value) || 3000),
      retentionHours: Math.max(0, Math.min(720, Number($("#cfg-retention").value) || 0)),
      bodyLimit: Math.max(2048, Math.min(262144, Number($("#cfg-body-limit").value) || 32768)),
      retainAuthHeaders: $("#cfg-retain-auth").checked
    };
    try {
      const res = await cmd("config.set", { patch: patch }, 60000);
      state.config = res.config;
      updateScope();
      state.autoBackfillRequested = false;
      scheduleAutoBackfill();
      $("#cfg-status").textContent = "saved.";
      setTimeout(function () { $("#cfg-status").textContent = ""; }, 1800);
    } catch (e) {
      $("#cfg-status").textContent = "error: " + e.message;
    }
  }

  async function scanCookies() {
    const url = $("#cookie-url").value.trim() || (state.events.length ? state.events[state.events.length - 1].url : "");
    if (!url) { $("#cookie-status").textContent = "Enter a URL."; return; }
    $("#cookie-status").textContent = "scanning…";
    const box = $("#cookie-result");
    box.textContent = "";
    try {
      const data = await cmd("cookies.scan", { url: url });
      $("#cookie-status").textContent = data.cookies.length + " cookies, " + data.findings.length + " issues";
      const table = el("table", "results");
      const hr = el("tr");
      ["name", "domain", "httpOnly", "secure", "sameSite"].forEach(function (h) { hr.appendChild(el("th", "", h)); });
      const thead = el("thead"); thead.appendChild(hr); table.appendChild(thead);
      const tbody = el("tbody");
      data.cookies.forEach(function (c) {
        const tr = el("tr");
        tr.appendChild(el("td", "", c.name));
        tr.appendChild(el("td", "", c.domain));
        tr.appendChild(el("td", c.httpOnly ? "s-2" : "s-4", String(c.httpOnly)));
        tr.appendChild(el("td", c.secure ? "s-2" : "s-4", String(c.secure)));
        tr.appendChild(el("td", "", c.sameSite || ""));
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      box.appendChild(table);
    } catch (e) {
      $("#cookie-status").textContent = "error: " + e.message;
    }
  }

  async function exportData() {
    try {
      const data = await cmd("export", {}, 60000);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "logicproxy-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json";
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    } catch (e) {
      alert("Export failed: " + e.message);
    }
  }

  // ---- tabs ---------------------------------------------------------------
  function switchTab(name) {
    document.querySelectorAll(".tab").forEach(function (b) {
      b.classList.toggle("active", b.dataset.tab === name);
    });
    document.querySelectorAll(".tabpane").forEach(function (p) {
      p.classList.toggle("active", p.id === "tab-" + name);
    });
    if (name === "settings") renderSettings();
    if (name === "replay") { refreshReplayOptions(); renderIdentities(); }
    if (name === "api") renderApi();
    if (name === "findings") renderFindings();
    if (name === "live") renderLive();
  }

  function scheduleAutoBackfill() {
    if (!state.config || !state.config.autoDiff || !state.config.activeReplay) return;
    if (state.autoBackfillRequested) return;
    const ids = state.identities || {};
    const hasA = ids.A && !ids.A.anon && ids.A.tabId != null;
    const hasB = ids.B && !ids.B.anon && ids.B.tabId != null;
    if (!hasA && !hasB) return;
    state.autoBackfillRequested = true;
    let pass = 0;
    const runPass = function () {
      cmd("auto.existing", {}, 180000).then(async function (r) {
        if (r && r.targets >= 12 && pass < 3) {
          pass++;
          setTimeout(runPass, 800);
          return;
        }
        const snap = await cmd("snapshot", {}, 30000);
        applySnapshot(snap);
      }).catch(function () {
        // A detached tab or disabled replay should not permanently disable
        // backfill; a later snapshot can retry it.
        state.autoBackfillRequested = false;
      });
    };
    setTimeout(runPass, 700);
  }

  function applySnapshot(s) {
    state.events = (s.events || []).slice(-800);
    state.findings = s.findings || [];
    state.config = s.config || {};
    state.identities = s.identities || { A: null, B: null };
    state.pins = s.pins || [];
    if (!$("#api-base").value && state.events.length) {
      try { $("#api-base").value = new URL(state.events[state.events.length - 1].url).origin; } catch (e) { /* ignore */ }
    }
    renderLive();
    renderFindings();
    renderSettings();
    renderPins();
    updateScope();
    refreshReplayOptions();
    if (!$("#cookie-url").value && state.events.length) {
      const last = state.events[state.events.length - 1];
      $("#cookie-url").value = last.url || "";
    }
    schedulePendingFocus();
    scheduleAutoBackfill();
  }

  // ---- wiring -------------------------------------------------------------
  document.querySelectorAll(".tab").forEach(function (b) {
    b.addEventListener("click", function () { switchTab(b.dataset.tab); });
  });

  $("#live-filter").addEventListener("input", renderLive);
  $("#live-method").addEventListener("change", renderLive);
  $("#live-overlay").addEventListener("click", toggleOverlay);
  $("#findings-method").addEventListener("change", renderFindings);
  $("#live-pair").addEventListener("click", async function () {
    const btn = $("#live-pair");
    btn.disabled = true;
    btn.textContent = "pairing…";
    try {
      const r = await cmd("auto.existing", {}, 180000);
      const snap = await cmd("snapshot", {}, 30000);
      applySnapshot(snap);
      btn.textContent = "paired " + r.runs + "/" + r.targets;
    } catch (e) {
      btn.textContent = "pair failed";
      $("#live-detail").textContent = "Pairing failed: " + e.message;
    }
    setTimeout(function () { btn.disabled = false; btn.textContent = "Pair visible"; }, 2500);
  });
  $("#findings-filter").addEventListener("change", renderFindings);

  $("#pause").addEventListener("change", function () {
    const action = $("#pause").checked ? "pause" : "resume";
    cmd("capture.control", { action: action }).then(function (r) {
      state.config = r.config;
      state.pins = r.pins || state.pins;
      renderPins();
      updateScope();
    }).catch(function () {});
  });

  $("#replay-event").addEventListener("change", function () {
    loadReplayEvent(this.value).catch(function (e) { $("#replay-status").textContent = e.message; });
  });
  $("#replay-ref").addEventListener("change", function () {
    const i = Number(this.value);
    state.replayRef = state.replayRefs[i] || null;
    fillReplayFields();
  });
  $("#replay-run").addEventListener("click", runReplay);
  $("#replay-plain-run").addEventListener("click", runPlainReplay);
  $("#replay-probe").addEventListener("click", runReplayProbe);
  $("#replay-reset").addEventListener("click", fillEditor);
  ["#edit-url", "#edit-body", "#edit-headers"].forEach(function (sel) {
    $(sel).addEventListener("input", scheduleRefRefresh);
  });
  $("#edit-method").addEventListener("change", scheduleRefRefresh);

  $("#api-detect").addEventListener("click", function () { loadSpec($("#api-base").value.trim(), true); });
  $("#api-load").addEventListener("click", function () { loadSpec($("#api-url").value.trim(), false); });
  $("#api-filter").addEventListener("input", renderApi);
  $("#api-send").addEventListener("click", openApiInReplay);
  $("#api-probe").addEventListener("click", runApiProbe);

  $("#cfg-save").addEventListener("click", saveSettings);
  $("#id-clear-a").addEventListener("click", function () {
    cmd("identity.clear", { role: "A" }).then(function (r) { state.identities = r.identities; renderIdentities(); }).catch(function () {});
  });
  $("#id-clear-b").addEventListener("click", function () {
    cmd("identity.clear", { role: "B" }).then(function (r) { state.identities = r.identities; renderIdentities(); }).catch(function () {});
  });
  $("#id-anon-a").addEventListener("click", function () {
    cmd("identity.anon", { role: "A" }).then(function (r) { state.identities = r.identities; renderIdentities(); }).catch(function () {});
  });
  $("#id-anon-b").addEventListener("click", function () {
    cmd("identity.anon", { role: "B" }).then(function (r) { state.identities = r.identities; renderIdentities(); }).catch(function () {});
  });

  $("#pins-clear").addEventListener("click", function () {
    cmd("pins.clear").then(function (r) {
      state.pins = r.pins || [];
      renderPins();
      updateScope();
    }).catch(function () {});
  });

  $("#cookie-scan").addEventListener("click", scanCookies);
  $("#data-export").addEventListener("click", exportData);
  $("#data-prune").addEventListener("click", async function () {
    try {
      const r = await cmd("scope.prune", {}, 30000);
      const snap = await cmd("snapshot", {}, 30000);
      applySnapshot(snap);
      alert("Pruned " + r.removedEvents + " event(s) and " + r.removedFindings + " finding(s).");
    } catch (e) {
      alert("Prune failed: " + e.message);
    }
  });
  $("#data-rescan").addEventListener("click", async function () {
    try {
      const r = await cmd("rescan", {}, 120000);
      const snap = await cmd("snapshot", {}, 30000);
      applySnapshot(snap);
      alert("Re-scanned " + r.events + " event(s) → " + r.findings + " finding(s).");
    } catch (e) {
      alert("Re-scan failed: " + e.message);
    }
  });
  $("#data-pair").addEventListener("click", async function () {
    if (!confirm("Compare the most recent stored A requests against B/anon?\n\nThis sends replay requests through the active session and may mutate state if mutation replay is enabled.")) return;
    try {
      const r = await cmd("auto.existing", {}, 180000);
      const snap = await cmd("snapshot", {}, 30000);
      applySnapshot(snap);
      alert("Paired " + r.runs + " of " + r.targets + " endpoint(s).");
    } catch (e) {
      alert("Pairing failed: " + e.message);
    }
  });
  $("#data-clear").addEventListener("click", async function () {
    if (!confirm("Wipe all captured events and findings from this browser?")) return;
    try {
      await cmd("clear");
      state.events = [];
      state.findings = [];
      state.selectedId = null;
      renderLive();
      renderFindings();
      $("#live-detail").textContent = "Select a request to inspect it.";
    } catch (e) { alert("Clear failed: " + e.message); }
  });

  connect();
  // Draw an empty shell immediately; the snapshot arrives over the port.
  renderLive();
  renderFindings();
  renderSettings();
  renderApi();
})();
