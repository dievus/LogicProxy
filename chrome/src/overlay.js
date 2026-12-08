/* LogicProxy - in-page overlay.
 * Draws candidate findings onto the page they belong to: boxes around the
 * matching form/field/link plus a small HUD that lists everything.
 *
 * Runs in the isolated world (top frame only when used as a content script).
 * All UI lives in a shadow root so page CSS cannot leak in or out. The module
 * also works standalone (no chrome APIs) for local demos and tests:
 *
 *   LH.Overlay.setFindings([...]); LH.Overlay.setEnabled(true);
 */
(function () {
  "use strict";

  var LH = (globalThis.LH = globalThis.LH || {});
  if (LH.__overlayInstalled) return;
  LH.__overlayInstalled = true;

  var TOP = (function () {
    try { return window.top === window; } catch (e) { return false; }
  })();

  var SEV = { high: 3, medium: 2, low: 1 };
  var MAX_FINDINGS = 200;
  var MAX_FORMS = 300;
  var MAX_LINKS = 2000;
  var MAX_FIELDS = 2000;
  var MAX_MATCHES = 8;
  var MAX_BOXES = 60;
  var MIN_SCORE = 34;

  var COLLAPSE_KEY = "lp_overlay_collapsed";

  function readCollapsed() {
    try {
      return window.sessionStorage.getItem(COLLAPSE_KEY) === "1";
    } catch (e) {
      return false;
    }
  }

  function writeCollapsed(collapsed) {
    try {
      window.sessionStorage.setItem(COLLAPSE_KEY, collapsed ? "1" : "0");
    } catch (e) { /* storage unavailable */ }
  }

  var state = {
    enabled: true,
    hidden: false,
    collapsed: readCollapsed(),
    forceShow: false,
    filter: null,
    host: location.host,
    findings: [],
    groups: [],
    byKey: new Map(),
    index: new Map(),
    pageLevel: [],
    selectedKey: null,
    boxNodes: [],
    hostEl: null,
    shadow: null,
    root: null,
    boxesEl: null,
    hudEl: null,
    listEl: null,
    detailEl: null,
    observer: null,
    annotateTimer: 0,
    raf: 0,
    lastHref: location.href,
    lastAnnotate: 0
  };

  var CSS_TEXT = [
    ":host{all:initial;}",
    "*,*::before,*::after{box-sizing:border-box;}",
    "#lp-root{position:fixed;inset:0;pointer-events:none;z-index:2147483647;}",
    "#lp-boxes{position:fixed;inset:0;pointer-events:none;}",
    ".box{position:fixed;top:0;left:0;display:none;border:2px solid var(--c,#38bdf8);border-radius:4px;",
    "  pointer-events:none;box-shadow:0 0 0 1px rgba(0,0,0,.6);}",
    ".box.high{--c:#ef4444;}.box.medium{--c:#f59e0b;}.box.low{--c:#38bdf8;}",
    ".box.container{border-style:dashed;}",
    ".box .tag{position:absolute;top:0;right:-2px;transform:translateY(-100%);pointer-events:auto;",
    "  cursor:pointer;border:0;background:var(--c,#38bdf8);color:#0b0d10;padding:2px 6px 3px;",
    "  border-radius:4px 4px 0 0;font:700 10px/1.15 ui-monospace,SFMono-Regular,Consolas,monospace;",
    "  letter-spacing:.02em;white-space:nowrap;}",
    ".box.inside .tag{transform:none;border-radius:0 0 0 4px;}",
    ".box.pulse{animation:lp-pulse 1.1s ease-in-out 2;}",
    "@keyframes lp-pulse{0%,100%{box-shadow:0 0 0 1px rgba(0,0,0,.6);}",
    "  50%{box-shadow:0 0 0 5px rgba(255,255,255,.35);}}",
    "#hud{position:fixed;right:14px;bottom:14px;display:flex;flex-direction:column;",
    "  width:344px;max-width:calc(100vw - 28px);max-height:min(58vh,580px);",
    "  background:#0b0d10;color:#d7dee7;border:1px solid #2a323d;border-radius:12px;",
    "  box-shadow:0 16px 44px rgba(0,0,0,.55);pointer-events:auto;overflow:hidden;",
    "  font:12px/1.45 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;}",
    "#hud.lp-hidden{display:none;}",
    "#hud header{display:flex;align-items:center;gap:8px;padding:8px 9px;background:#11161c;",
    "  border-bottom:1px solid #252c35;flex:none;}",
    "#hud .logo{width:22px;height:22px;border-radius:6px;display:grid;place-items:center;flex:none;",
    "  background:linear-gradient(135deg,#f97316,#b91c1c);color:#fff;font:800 9px/1 system-ui;letter-spacing:-.04em;}",
    "#hud .ttl{display:flex;flex-direction:column;min-width:0;flex:1;}",
    "#hud .ttl b{font-size:11.5px;font-weight:700;}",
    "#hud .ttl span{font-size:9.5px;color:#7d8794;letter-spacing:.05em;text-transform:uppercase;}",
    "#hud .count{font-family:ui-monospace,Consolas,monospace;font-size:10px;color:#f97316;",
    "  background:#2a1a10;border:1px solid #4a2a12;border-radius:999px;padding:1px 6px;}",
    "#hud .icon{flex:none;appearance:none;border:1px solid #2a323d;background:#161b22;color:#9aa6b2;",
    "  border-radius:6px;width:22px;height:22px;padding:0;line-height:1;cursor:pointer;font:13px/1 system-ui;}",
    "#hud .icon:hover{color:#d7dee7;border-color:#3b4654;}",
    "#hud .chipbar{display:flex;gap:6px;padding:7px 9px;border-bottom:1px solid #1c232b;flex:none;flex-wrap:wrap;}",
    "#hud .chip{appearance:none;background:transparent;cursor:pointer;font:10px/1 ui-monospace,Consolas,monospace;",
    "  border:1px solid;border-radius:999px;padding:3px 7px;}",
    "#hud .chip:hover{filter:brightness(1.25);}",
    "#hud .chip.active{background:rgba(255,255,255,.14);box-shadow:0 0 0 1px currentColor inset;}",
    "#hud .chip.high{color:#ef4444;border-color:#7f1d1d;}",
    "#hud .chip.medium{color:#f59e0b;border-color:#78350f;}",
    "#hud .chip.low{color:#38bdf8;border-color:#155e75;}",
    "#hud .chip.page{color:#7d8794;border-color:#2a323d;}",
    "#hud .empty-filter{padding:14px 9px;color:#7d8794;font-size:11px;text-align:center;}",
    "#hud-list{overflow:auto;padding:5px;}",
    "#hud-list.lp-hidden{display:none;}",
    ".item{display:flex;gap:7px;align-items:flex-start;width:100%;text-align:left;border:0;",
    "  background:transparent;color:inherit;padding:6px 7px;border-radius:7px;cursor:pointer;font:inherit;}",
    ".item:hover{background:#151b22;}",
    ".item .dot{width:16px;height:16px;flex:none;border-radius:4px;margin-top:1px;background:var(--c,#38bdf8);",
    "  color:#0b0d10;font:700 9px/16px ui-monospace,Consolas,monospace;text-align:center;}",
    ".item.high{--c:#ef4444;}.item.medium{--c:#f59e0b;}.item.low{--c:#38bdf8;}",
    ".item .t{min-width:0;flex:1;display:flex;flex-direction:column;}",
    ".item .title{display:block;font-weight:600;font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}",
    ".item .meta{display:block;color:#7d8794;font-family:ui-monospace,Consolas,monospace;font-size:9.5px;",
    "  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px;}",
    ".item .where{flex:none;font:9px/1 ui-monospace,Consolas,monospace;color:#7d8794;",
    "  border:1px solid #2a323d;border-radius:4px;padding:2px 4px;margin-top:2px;}",
    ".item .where.on{color:#22c55e;border-color:#14532d;}",
    "#hud-detail{overflow:auto;padding:10px;}",
    "#hud-detail.lp-hidden{display:none;}",
    "#hud-detail .badges{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:7px;}",
    "#hud-detail .badge{font:9.5px/1 ui-monospace,Consolas,monospace;letter-spacing:.05em;",
    "  text-transform:uppercase;border:1px solid #2a323d;border-radius:4px;padding:2px 5px;color:#7d8794;}",
    "#hud-detail .badge.high{color:#ef4444;border-color:#7f1d1d;}",
    "#hud-detail .badge.medium{color:#f59e0b;border-color:#78350f;}",
    "#hud-detail .badge.low{color:#38bdf8;border-color:#155e75;}",
    "#hud-detail h4{margin:0 0 4px;font-size:12.5px;line-height:1.3;}",
    "#hud-detail .rule{font:10px/1.4 ui-monospace,Consolas,monospace;color:#f97316;word-break:break-all;}",
    "#hud-detail p{margin:7px 0;color:#b7c1cd;font-size:11.5px;}",
    "#hud-detail .kv{font:10px/1.5 ui-monospace,Consolas,monospace;color:#7d8794;word-break:break-all;}",
    "#hud-detail .kv b{color:#9aa6b2;font-weight:600;}",
    "#hud-detail .row{display:flex;gap:7px;margin-top:9px;flex-wrap:wrap;}",
    "#hud-detail .row button{appearance:none;border:1px solid #2a323d;background:#161b22;color:#d7dee7;",
    "  border-radius:6px;padding:5px 9px;cursor:pointer;font:11px/1.2 system-ui;}",
    "#hud-detail .row button:hover{border-color:#3b4654;}",
    "#hud-detail .row button.primary{border-color:#f97316;background:#f97316;color:#140a02;font-weight:700;}",
    "#hud footer{flex:none;padding:6px 9px;border-top:1px solid #1c232b;color:#6b7583;",
    "  font-size:9.5px;line-height:1.35;}",
    "#hud-mini{display:none;align-items:center;gap:7px;padding:7px 10px;cursor:pointer;",
    "  background:#0b0d10;color:#d7dee7;border:1px solid #2a323d;border-radius:999px;",
    "  box-shadow:0 10px 30px rgba(0,0,0,.5);font:11px/1 system-ui;}",
    "#hud.lp-mini{width:auto;max-height:none;border-radius:999px;}",
    "#hud.lp-mini header,#hud.lp-mini .chipbar,#hud.lp-mini #hud-list,#hud.lp-mini #hud-detail,#hud.lp-mini footer{display:none;}",
    "#hud.lp-mini #hud-mini{display:flex;}",
    "#hud-mini .dot{width:7px;height:7px;border-radius:50%;background:#f97316;}"
  ].join("\n");

  // ---- small helpers ------------------------------------------------------
  function toArray(list, max) {
    var out = [];
    if (!list) return out;
    var n = Math.min(list.length, max || list.length);
    for (var i = 0; i < n; i++) out.push(list[i]);
    return out;
  }

  function norm(v) {
    return String(v == null ? "" : v).toLowerCase().replace(/[-_\s.]/g, "");
  }

  function safeUrl(raw) {
    try { return new URL(String(raw), location.href); } catch (e) { return null; }
  }

  function resolveUrl(raw) {
    var u = safeUrl(raw);
    return u ? u.href : "";
  }

  function hostOf(raw) {
    var u = safeUrl(raw);
    return u ? u.host : "";
  }

  function pathOfUrl(raw) {
    var u = safeUrl(raw);
    return u ? u.pathname : "";
  }

  function normalizePath(p) {
    var s = String(p || "/");
    s = s.replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "/:id")
      .replace(/\/[0-9a-f]{16,}/gi, "/:id")
      .replace(/\/\d+/g, "/:id")
      .replace(/\/+$/, "");
    return s || "/";
  }

  function endpointOf(raw, method) {
    var u = safeUrl(raw);
    if (!u) return "";
    return String(method || "GET").toUpperCase() + " " + normalizePath(u.pathname);
  }

  function findingPath(f) {
    var ep = String(f && f.endpoint || "");
    var i = ep.indexOf(" ");
    return normalizePath(i >= 0 ? ep.slice(i + 1) : ep);
  }

  function fieldName(el) {
    if (!el || !el.getAttribute) return "";
    return el.getAttribute("name") || el.id || el.getAttribute("formcontrolname") || "";
  }

  function rectOf(el) {
    try { return el.getBoundingClientRect(); } catch (e) { return null; }
  }

  function visible(el) {
    if (!el) return false;
    var r = rectOf(el);
    return !!(r && (r.width > 0 || r.height > 0));
  }

  function tooBig(el) {
    var r = rectOf(el);
    if (!r) return true;
    return (r.width * r.height) > (window.innerWidth * window.innerHeight * 0.6);
  }

  function fieldTarget(el) {
    if (!el) return null;
    if (visible(el)) return el;
    var labels = null;
    try { labels = el.labels; } catch (e) { /* ignore */ }
    if (labels && labels.length) {
      for (var i = 0; i < labels.length; i++) {
        if (visible(labels[i])) return labels[i];
      }
    }
    var cur = el.parentElement;
    for (var d = 0; cur && d < 4; d++, cur = cur.parentElement) {
      if (cur.tagName === "FORM" || cur.tagName === "FIELDSET") break;
      if (visible(cur)) return cur;
    }
    var form = el.form || (el.closest ? el.closest("form") : null);
    if (form) {
      if (tooBig(form)) {
        var submit = form.querySelector("button[type='submit'],input[type='submit'],button");
        if (submit && visible(submit)) return submit;
      }
      return visible(form) ? form : null;
    }
    return null;
  }

  function formElements(form) {
    var out = [];
    try {
      var els = form.elements || [];
      for (var i = 0; i < els.length; i++) out.push(els[i]);
    } catch (e) { /* ignore */ }
    return out;
  }

  function formSubmit(form) {
    var el = null;
    try {
      el = form.querySelector("button[type='submit'],input[type='submit'],button");
    } catch (e) { /* ignore */ }
    return el && visible(el) ? el : null;
  }

  function describe(el) {
    if (!el) return "page-level";
    var tag = String(el.tagName || "").toLowerCase();
    if (tag === "a") return "link " + pathOfUrl(el.href);
    if (tag === "form") return "form " + pathOfUrl(resolveUrl(el.getAttribute("action") || ""));
    var name = fieldName(el);
    if (name) return tag + "[" + name + "]";
    if (el.id) return tag + "#" + el.id;
    return tag;
  }

  // ---- matching -----------------------------------------------------------
  function collectCandidates() {
    var out = { forms: [], links: [], fields: [] };
    try { out.forms = toArray(document.forms, MAX_FORMS); } catch (e) { /* ignore */ }
    try { out.links = toArray(document.querySelectorAll("a[href]"), MAX_LINKS); } catch (e) { /* ignore */ }
    try {
      out.fields = toArray(document.querySelectorAll("input,select,textarea,button"), MAX_FIELDS);
    } catch (e) { /* ignore */ }
    return out;
  }

  function matchFinding(f, cands) {
    var scores = new Map();
    var names = new Set();
    (f.fields || []).forEach(function (v) { var n = norm(v); if (n) names.add(n); });

    var ref = f.ref || null;
    var rule = String(f.rule || "");
    var method = String(f.method || "GET").toUpperCase();
    var fPath = findingPath(f);
    var fHost = hostOf(f.url);

    function bump(el, score) {
      if (!el || el.nodeType !== 1) return;
      if (el === state.hostEl || el === document.documentElement || el === document.body) return;
      var prev = scores.get(el) || 0;
      if (score > prev) scores.set(el, score);
    }

    var pathIsSpecific = fPath && fPath !== "/";

    cands.forms.forEach(function (form) {
      var action = resolveUrl(form.getAttribute("action") || "");
      var fm = String(form.getAttribute("method") || "GET").toUpperCase();
      var s = 0;
      if (pathIsSpecific && pathOfUrl(action) === fPath) s += 46;
      else if (pathIsSpecific && endpointOf(action, fm) === String(f.endpoint || "")) s += 36;
      if (fHost && action && hostOf(action) === fHost) s += 5;
      if (fm === method) s += 4;
      var fieldHits = 0;
      if (names.size) {
        formElements(form).forEach(function (el) {
          if (names.has(norm(fieldName(el)))) fieldHits++;
        });
        if (fieldHits) s += 28 + Math.min(18, fieldHits * 6);
      }
      var refInAction = ref && ref.value != null && action.indexOf(String(ref.value)) !== -1;
      if (refInAction) s += 26;
      if (s < MIN_SCORE) return;
      // Findings with named fields are anchored by the field pass. Endpoint-only
      // findings point at the control that fires the request, not the whole form.
      if (fieldHits) return;
      if (refInAction) bump(form, s);
      else bump(formSubmit(form) || form, s);
    });

    cands.links.forEach(function (link) {
      var href = link.href;
      var u = safeUrl(href);
      if (!u) return;
      var s = 0;
      var linkPath = normalizePath(u.pathname);
      var pathMatch = pathIsSpecific && linkPath === fPath;
      // Navigation tabs on a report page all point at the current document
      // with different #fragments. They are not anchors for an API finding.
      var sameDocument = false;
      try {
        sameDocument = linkPath === normalizePath(location.pathname) &&
          String(u.search || "") === String(location.search || "");
      } catch (e) { /* keep false */ }
      if (sameDocument && pathMatch) return;
      if (pathIsSpecific && u.pathname === fPath) s += 42;
      else if (pathMatch) s += 30;
      if (ref) {
        // A reference value alone is not enough: every tab/navigation link on
        // a report page contains the same review UUID. Only treat the link as
        // an anchor when it actually addresses the finding's endpoint.
        if (ref.where === "url-path" && pathMatch) s += 48;
        if (ref.where === "url-query" && pathMatch && u.searchParams.get(ref.key) === String(ref.value)) s += 48;
        if (ref.key && pathMatch && u.searchParams.get(ref.key) === String(ref.value)) s += 32;
      }
      if (rule === "state-change-get" && /[?&]/.test(href)) s += 12;
      if (/api-docs/.test(rule) && /(swagger|openapi|api-docs|redoc)/i.test(href)) s += 55;
      if (s >= MIN_SCORE) bump(link, s);
    });

    cands.fields.forEach(function (el) {
      var nm = norm(fieldName(el));
      if (!nm) return;
      var s = 0;
      if (names.has(nm)) s += 58;
      if (ref) {
        var rk = norm(ref.key || (ref.path ? String(ref.path).split(".").pop() : ""));
        if (rk && rk === nm) {
          s += 42;
          if (ref.value != null && String(el.value) === String(ref.value)) s += 12;
        }
      }
      if (/(price|amount|total|qty|quantity|cost|fee|discount|subtotal|unitprice|balance|points)/.test(nm)) {
        if (/price-tamper|probe-value/.test(rule)) s += 34;
        if (/mass-assign/.test(rule)) s += 18;
      }
      if (/(role|admin|permission|verified|ownerid|tenantid|balance|credit|points|status|approved|paid)/.test(nm) &&
        /mass-assign|probe-mass/.test(rule)) s += 30;
      if (s >= MIN_SCORE) bump(fieldTarget(el) || el, s);
    });

    var list = [];
    scores.forEach(function (score, el) { list.push({ el: el, score: score }); });
    list.sort(function (a, b) { return b.score - a.score; });

    var selected = [];
    list.forEach(function (hit) {
      if (selected.length >= MAX_MATCHES) return;
      var conflict = selected.some(function (s) {
        return s.el === hit.el || (s.el.contains && s.el.contains(hit.el)) ||
          (hit.el.contains && hit.el.contains(s.el));
      });
      if (!conflict) selected.push(hit);
    });
    return selected;
  }

  // ---- rendering ----------------------------------------------------------
  function ensureRoot() {
    if (state.hostEl && state.hostEl.isConnected) return;
    var mount = document.documentElement || document.body;
    if (!mount) return;
    var host = document.createElement("div");
    host.setAttribute("data-logicproxy-overlay", "1");
    host.style.cssText = "all: initial; position: fixed; top: 0; left: 0; width: 0; height: 0;" +
      " z-index: 2147483647; pointer-events: none;";
    var shadow = host.attachShadow({ mode: "open" });

    var style = document.createElement("style");
    style.textContent = CSS_TEXT;
    try {
      var sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS_TEXT);
      shadow.adoptedStyleSheets = [sheet];
    } catch (e) {
      shadow.appendChild(style);
    }

    var root = document.createElement("div");
    root.id = "lp-root";

    var boxes = document.createElement("div");
    boxes.id = "lp-boxes";
    root.appendChild(boxes);

    var hud = document.createElement("div");
    hud.id = "hud";

    var mini = document.createElement("div");
    mini.id = "hud-mini";
    mini.title = "Expand LogicProxy overlay";
    var miniDot = document.createElement("span");
    miniDot.className = "dot";
    var miniText = document.createElement("span");
    miniText.id = "hud-mini-text";
    miniText.textContent = "LogicProxy";
    mini.appendChild(miniDot);
    mini.appendChild(miniText);

    var header = document.createElement("header");
    var logo = document.createElement("span");
    logo.className = "logo";
    logo.textContent = "LP";
    var ttl = document.createElement("span");
    ttl.className = "ttl";
    var ttlName = document.createElement("b");
    ttlName.textContent = "LogicProxy";
    var ttlSub = document.createElement("span");
    ttlSub.textContent = "page overlay";
    ttl.appendChild(ttlName);
    ttl.appendChild(ttlSub);
    var count = document.createElement("span");
    count.className = "count";
    count.id = "hud-count";
    count.textContent = "0";
    var collapse = document.createElement("button");
    collapse.className = "icon";
    collapse.id = "hud-collapse";
    collapse.title = "Collapse";
    collapse.textContent = "–";
    var close = document.createElement("button");
    close.className = "icon";
    close.id = "hud-close";
    close.title = "Turn overlay off";
    close.textContent = "×";
    header.appendChild(logo);
    header.appendChild(ttl);
    header.appendChild(count);
    header.appendChild(collapse);
    header.appendChild(close);

    var chips = document.createElement("div");
    chips.className = "chipbar";
    chips.id = "hud-chips";
    var list = document.createElement("div");
    list.id = "hud-list";
    var detail = document.createElement("div");
    detail.id = "hud-detail";
    detail.className = "lp-hidden";
    var footer = document.createElement("footer");
    footer.textContent = "Suggestions from captured traffic. Verify each item before reporting.";

    hud.appendChild(mini);
    hud.appendChild(header);
    hud.appendChild(chips);
    hud.appendChild(list);
    hud.appendChild(detail);
    hud.appendChild(footer);
    root.appendChild(hud);

    shadow.appendChild(root);
    mount.appendChild(host);

    state.hostEl = host;
    state.shadow = shadow;
    state.root = root;
    state.boxesEl = root.querySelector("#lp-boxes");
    state.hudEl = root.querySelector("#hud");
    state.listEl = root.querySelector("#hud-list");
    state.detailEl = root.querySelector("#hud-detail");

    root.querySelector("#hud-collapse").addEventListener("click", function () {
      state.collapsed = true;
      writeCollapsed(true);
      renderHud();
    });
    root.querySelector("#hud-close").addEventListener("click", function () {
      state.hidden = true;
      state.forceShow = false;
      hideUi();
      // The X is a close for the whole overlay, so keep the global setting in
      // sync with what the popup and panel display.
      send({ type: "LH_OVERLAY_SET", enabled: false });
    });
    root.querySelector("#hud-mini").addEventListener("click", function () {
      state.collapsed = false;
      writeCollapsed(false);
      renderHud();
    });
    state.listEl.addEventListener("click", function (e) {
      var row = e.target && e.target.closest ? e.target.closest("[data-key]") : null;
      if (row) selectFinding(row.getAttribute("data-key"));
    });
    root.querySelector("#hud-chips").addEventListener("click", function (e) {
      var chip = e.target && e.target.closest ? e.target.closest("[data-filter]") : null;
      if (!chip) return;
      var next = chip.getAttribute("data-filter");
      setFilter(state.filter === next ? null : next);
    });
  }

  function setFilter(filter) {
    state.filter = filter || null;
    state.selectedKey = null;
    renderBoxes();
    renderHud();
    positionBoxes();
  }

  function entryVisible(entry) {
    if (!entry) return false;
    if (!state.filter) return true;
    if (state.filter === "page") return !entry.el;
    return (entry.finding.severity || "low") === state.filter;
  }

  function visibleGroups() {
    if (!state.filter) return state.groups;
    var out = [];
    state.groups.forEach(function (g) {
      var findings = g.findings.filter(function (f) {
        return state.filter === "page" ? false : (f.severity || "low") === state.filter;
      });
      if (!findings.length) return;
      var sev = 1;
      findings.forEach(function (f) { sev = Math.max(sev, SEV[f.severity] || 1); });
      out.push({ el: g.el, findings: findings, score: g.score, sev: sev });
    });
    return out;
  }

  function hideUi() {
    state.boxNodes = [];
    if (state.boxesEl) state.boxesEl.textContent = "";
    if (state.hudEl) state.hudEl.classList.add("lp-hidden");
  }

  // A form box that merely wraps highlighted fields is noise: move its
  // findings onto the best matching descendant instead of drawing both.
  function mergeFormGroups(groups) {
    groups.filter(function (g) { return g.el && g.el.tagName === "FORM"; }).forEach(function (fg) {
      const inner = groups.filter(function (g) {
        return g !== fg && g.el && fg.el.contains(g.el);
      });
      if (!inner.length) return;
      inner.sort(function (a, b) { return b.score - a.score; });
      const remaining = [];
      fg.findings.forEach(function (f) {
        const names = new Set((f.fields || []).map(norm));
        let target = null;
        for (let i = 0; i < inner.length; i++) {
          const nm = norm(fieldName(inner[i].el));
          if (nm && names.has(nm)) { target = inner[i]; break; }
        }
        if (!target) { remaining.push(f); return; }
        if (!target.findings.some(function (x) { return x.key === f.key; })) target.findings.push(f);
        target.sev = Math.max(target.sev, SEV[f.severity] || 1);
        target.score = Math.max(target.score, fg.score);
      });
      fg.findings = remaining;
      if (!fg.findings.length) fg.dead = true;
    });
    return groups.filter(function (g) { return !g.dead; });
  }

  function annotate() {
    state.lastAnnotate = Date.now();
    if (!state.enabled || state.hidden || (!state.findings.length && !state.forceShow) || !TOP) {
      hideUi();
      return;
    }
    ensureRoot();

    var cands = collectCandidates();
    var groups = [];
    var groupByEl = new Map();
    var pageLevel = [];
    var all = state.findings.slice(0, MAX_FINDINGS);

    all.forEach(function (f) {
      var fh = hostOf(f.url);
      if (fh && state.host && fh !== state.host) return;
      var hits = matchFinding(f, cands);
      if (!hits.length) {
        pageLevel.push(f);
        return;
      }
      hits.forEach(function (hit) {
        var g = groupByEl.get(hit.el);
        if (!g) {
          g = { el: hit.el, findings: [], score: 0, sev: 1 };
          groupByEl.set(hit.el, g);
          groups.push(g);
        }
        g.findings.push(f);
        g.score = Math.max(g.score, hit.score);
        g.sev = Math.max(g.sev, SEV[f.severity] || 1);
      });
    });

    groups = mergeFormGroups(groups);
    groups.forEach(function (g) {
      g.findings.sort(function (a, b) {
        return (SEV[b.severity] || 1) - (SEV[a.severity] || 1) || ((b.ts || 0) - (a.ts || 0));
      });
    });
    groups.sort(function (a, b) {
      return b.sev - a.sev || b.score - a.score || ((b.findings[0].ts || 0) - (a.findings[0].ts || 0));
    });
    groups = groups.slice(0, MAX_BOXES);

    var order = [];
    var seen = new Set();
    groups.forEach(function (g) {
      g.findings.forEach(function (f) {
        if (seen.has(f.key)) return;
        seen.add(f.key);
        order.push({ finding: f, el: g.el, group: g });
      });
    });
    pageLevel.forEach(function (f) {
      if (seen.has(f.key)) return;
      seen.add(f.key);
      order.push({ finding: f, el: null, group: null });
    });

    state.groups = groups;
    state.pageLevel = pageLevel;
    state.boxNodes = [];
    state.byKey.clear();
    state.index.clear();
    order.forEach(function (entry, i) {
      state.byKey.set(entry.finding.key, entry);
      state.index.set(entry.finding.key, i);
    });

    renderBoxes();
    renderHud();
    positionBoxes();
  }

  function renderBoxes() {
    if (!state.boxesEl) return;
    state.boxesEl.textContent = "";
    state.boxNodes = [];
    visibleGroups().forEach(function (g) {
      var primary = g.findings[0];
      var box = document.createElement("div");
      box.className = "box " + (primary.severity || "low") +
        (g.el && g.el.tagName === "FORM" ? " container" : "");
      var tag = document.createElement("button");
      tag.type = "button";
      tag.className = "tag";
      var idx = state.index.get(primary.key);
      tag.textContent = String((idx == null ? 0 : idx) + 1) +
        (g.findings.length > 1 ? "+" + (g.findings.length - 1) : "");
      tag.title = g.findings.map(function (f) { return f.title || f.rule; }).join(" • ");
      tag.addEventListener("click", function (e) {
        e.stopPropagation();
        selectFinding(primary.key);
      });
      box.appendChild(tag);
      state.boxesEl.appendChild(box);
      state.boxNodes.push({ node: box, el: g.el, group: g });
    });
  }

  function renderHud() {
    if (!state.hudEl) return;
    if ((!state.findings.length && !state.forceShow) || state.hidden) {
      state.hudEl.classList.add("lp-hidden");
      return;
    }
    state.hudEl.classList.remove("lp-hidden");
    state.hudEl.classList.toggle("lp-mini", state.collapsed);

    var counts = { high: 0, medium: 0, low: 0 };
    state.findings.forEach(function (f) {
      var s = f.severity || "low";
      if (counts[s] != null) counts[s]++;
    });
    var total = state.findings.length;

    var ordered = [];
    state.byKey.forEach(function (entry) {
      if (entryVisible(entry)) ordered.push(entry);
    });
    ordered.sort(function (a, b) {
      return (state.index.get(a.finding.key) || 0) - (state.index.get(b.finding.key) || 0);
    });
    var shown = ordered.length;
    var countText = state.filter ? shown + "/" + total : String(total);
    state.root.querySelector("#hud-count").textContent = countText;
    state.root.querySelector("#hud-mini-text").textContent =
      "LogicProxy · " + countText + (counts.high ? " · " + counts.high + " high" : "");

    var chips = state.root.querySelector("#hud-chips");
    chips.textContent = "";
    function chip(label, filter, cls) {
      var c = document.createElement("button");
      c.type = "button";
      c.className = "chip " + cls + (state.filter === filter ? " active" : "");
      c.setAttribute("data-filter", filter);
      c.setAttribute("aria-pressed", state.filter === filter ? "true" : "false");
      c.title = state.filter === filter ? "Show all severities" : "Show only " + label;
      c.textContent = label;
      chips.appendChild(c);
    }
    [["high", counts.high], ["medium", counts.medium], ["low", counts.low]].forEach(function (pair) {
      if (!pair[1] && state.filter !== pair[0]) return;
      chip(pair[1] + " " + pair[0], pair[0], pair[0]);
    });
    if (state.pageLevel.length || state.filter === "page") {
      chip(state.pageLevel.length + " page-level", "page", "page");
    }
    if (state.collapsed) return;

    var selected = state.selectedKey ? state.byKey.get(state.selectedKey) : null;
    if (selected && entryVisible(selected)) {
      state.listEl.classList.add("lp-hidden");
      state.detailEl.classList.remove("lp-hidden");
      renderDetail();
      return;
    }
    state.selectedKey = null;
    state.detailEl.classList.add("lp-hidden");
    state.listEl.classList.remove("lp-hidden");

    var frag = document.createDocumentFragment();

    ordered.forEach(function (entry) {
      var f = entry.finding;
      var row = document.createElement("button");
      row.type = "button";
      row.className = "item " + (f.severity || "low");
      row.setAttribute("data-key", f.key);
      var dot = document.createElement("span");
      dot.className = "dot";
      var idx = state.index.get(f.key);
      dot.textContent = String((idx == null ? 0 : idx) + 1);
      var t = document.createElement("span");
      t.className = "t";
      var title = document.createElement("span");
      title.className = "title";
      title.textContent = f.title || f.rule || "finding";
      var meta = document.createElement("span");
      meta.className = "meta";
      meta.textContent = (f.rule || "") + (f.endpoint ? " · " + f.endpoint : "");
      t.appendChild(title);
      t.appendChild(meta);
      var where = document.createElement("span");
      where.className = "where" + (entry.el ? " on" : "");
      where.textContent = entry.el ? "on page" : "page";
      row.appendChild(dot);
      row.appendChild(t);
      row.appendChild(where);
      frag.appendChild(row);
    });
    if (!ordered.length) {
      var empty = document.createElement("div");
      empty.className = "empty-filter";
      empty.textContent = "No findings in this filter.";
      frag.appendChild(empty);
    }
    state.listEl.textContent = "";
    state.listEl.appendChild(frag);
  }

  function renderDetail() {
    var entry = state.byKey.get(state.selectedKey);
    var el = state.detailEl;
    if (!entry) {
      el.classList.add("lp-hidden");
      return;
    }
    var f = entry.finding;
    el.textContent = "";

    var badges = document.createElement("div");
    badges.className = "badges";
    [f.severity || "low", f.confidence || "low", "count " + (f.count || 1)].forEach(function (txt, i) {
      var b = document.createElement("span");
      b.className = "badge " + (i === 0 ? (f.severity || "low") : "");
      b.textContent = txt;
      badges.appendChild(b);
    });
    el.appendChild(badges);

    var h = document.createElement("h4");
    h.textContent = f.title || f.rule || "finding";
    el.appendChild(h);

    var rule = document.createElement("div");
    rule.className = "rule";
    rule.textContent = (f.rule || "") + (f.endpoint ? " · " + f.endpoint : "");
    el.appendChild(rule);

    if (f.detail) {
      var p = document.createElement("p");
      p.textContent = f.detail;
      el.appendChild(p);
    }

    if (f.fields && f.fields.length) {
      var k1 = document.createElement("div");
      k1.className = "kv";
      k1.textContent = "fields: " + f.fields.join(", ");
      el.appendChild(k1);
    }
    if (f.ref) {
      var k2 = document.createElement("div");
      k2.className = "kv";
      k2.textContent = "ref: " + (f.ref.where || "") + " " +
        (f.ref.key || f.ref.path || "") + " = " + (f.ref.value == null ? "" : f.ref.value);
      el.appendChild(k2);
    }
    var k3 = document.createElement("div");
    k3.className = "kv";
    k3.textContent = "page: " + describe(entry.el);
    el.appendChild(k3);

    var row = document.createElement("div");
    row.className = "row";
    if (entry.el) {
      var locate = document.createElement("button");
      locate.className = "primary";
      locate.textContent = "Scroll to it";
      locate.addEventListener("click", function () {
        scrollToEl(entry.el);
        pulse(entry.el);
      });
      row.appendChild(locate);
    }
    var panel = document.createElement("button");
    panel.textContent = "Open panel";
    panel.addEventListener("click", function () {
      send({
        type: "LH_OVERLAY_OPEN",
        key: f.key,
        eventId: f.eventId,
        url: f.url,
        title: f.title
      });
    });
    row.appendChild(panel);
    var back = document.createElement("button");
    back.textContent = "Back";
    back.addEventListener("click", function () {
      state.selectedKey = null;
      renderHud();
    });
    row.appendChild(back);
    el.appendChild(row);
  }

  function selectFinding(key) {
    state.selectedKey = key;
    state.collapsed = false;
    writeCollapsed(false);
    var entry = state.byKey.get(key);
    if (entry && entry.el) {
      scrollToEl(entry.el);
      pulse(entry.el);
    }
    if (!state.hudEl) ensureRoot();
    renderHud();
  }

  function scrollToEl(el) {
    try {
      el.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
    } catch (e) {
      try { el.scrollIntoView(); } catch (e2) { /* ignore */ }
    }
    schedulePosition();
  }

  function pulse(el) {
    state.boxNodes.forEach(function (b) {
      if (b.el !== el) return;
      b.node.classList.remove("pulse");
      void b.node.offsetWidth;
      b.node.classList.add("pulse");
      setTimeout(function () { b.node.classList.remove("pulse"); }, 2400);
    });
    if (state.boxesEl) {
      // Keep the selected box above its neighbours.
      state.boxNodes.forEach(function (b) {
        if (b.el === el) b.node.parentNode.appendChild(b.node);
      });
    }
  }

  function positionBoxes() {
    if (!state.boxNodes.length) return;
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    state.boxNodes.forEach(function (b) {
      var r = rectOf(b.el);
      if (!r || (r.width === 0 && r.height === 0) ||
        r.bottom < -80 || r.top > vh + 80 || r.right < -80 || r.left > vw + 80 ||
        !b.el.isConnected) {
        b.node.style.display = "none";
        return;
      }
      var left = Math.max(0, Math.min(vw - 2, r.left));
      var top = Math.max(0, Math.min(vh - 2, r.top));
      var width = Math.max(2, Math.min(vw - left, r.width));
      var height = Math.max(2, Math.min(vh - top, r.height));
      b.node.style.display = "block";
      b.node.style.transform = "translate(" + Math.round(left) + "px," + Math.round(top) + "px)";
      b.node.style.width = Math.round(width) + "px";
      b.node.style.height = Math.round(height) + "px";
      b.node.classList.toggle("inside", r.top < 22 || height < 20);
    });
  }

  function schedulePosition() {
    if (state.raf) return;
    state.raf = requestAnimationFrame(function () {
      state.raf = 0;
      positionBoxes();
    });
  }

  function scheduleAnnotate(delay) {
    clearTimeout(state.annotateTimer);
    state.annotateTimer = setTimeout(function () {
      annotate();
    }, delay == null ? 500 : delay);
  }

  function ensureObserver() {
    if (state.observer || !window.MutationObserver || !document.documentElement) return;
    state.observer = new MutationObserver(function () {
      if (Date.now() - state.lastAnnotate < 700) {
        scheduleAnnotate(700);
      } else {
        scheduleAnnotate(350);
      }
    });
    try {
      state.observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["style", "hidden", "disabled", "href", "action", "name", "id"]
      });
    } catch (e) { /* ignore */ }
  }

  function watchViewport() {
    window.addEventListener("scroll", schedulePosition, true);
    window.addEventListener("resize", schedulePosition);
    if (window.visualViewport) {
      window.visualViewport.addEventListener("scroll", schedulePosition);
      window.visualViewport.addEventListener("resize", schedulePosition);
    }
  }

  function watchLocation() {
    setInterval(function () {
      if (location.href === state.lastHref) return;
      state.lastHref = location.href;
      state.host = location.host;
      state.selectedKey = null;
      state.filter = null;
      state.hidden = false;
      annotate();
      repull();
    }, 1200);
  }

  // ---- public API ---------------------------------------------------------
  function setFindings(list) {
    var seen = new Set();
    var out = [];
    (list || []).forEach(function (f) {
      if (!f || !f.key || seen.has(f.key)) return;
      seen.add(f.key);
      out.push(f);
    });
    state.host = location.host;
    state.findings = out.filter(function (f) {
      var h = hostOf(f.url);
      return !h || !state.host || h === state.host;
    }).slice(0, MAX_FINDINGS);
    if (state.selectedKey && !state.findings.some(function (f) { return f.key === state.selectedKey; })) {
      state.selectedKey = null;
    }
    annotate();
  }

  function setEnabled(on) {
    var was = state.enabled;
    state.enabled = !!on;
    if (!state.enabled) {
      state.forceShow = false;
      hideUi();
      return;
    }
    if (!was) {
      state.hidden = false;
      state.forceShow = true;
    }
    annotate();
  }

  function focus(key) {
    state.enabled = true;
    state.hidden = false;
    state.collapsed = false;
    writeCollapsed(false);
    state.forceShow = true;
    state.filter = null;
    annotate();
    var entry = state.byKey.get(key);
    if (entry && entry.el) {
      scrollToEl(entry.el);
      pulse(entry.el);
    }
    selectFinding(key);
  }

  function repull(attempt) {
    if (!TOP) return;
    var tries = attempt || 0;
    send({ type: "LH_OVERLAY_PULL", page: location.href }, function (res) {
      if (!res || !res.ok) {
        if (tries < 3) setTimeout(function () { repull(tries + 1); }, 1000);
        return;
      }
      setEnabled(res.enabled !== false);
      setFindings(res.findings || []);
    });
  }

  function send(msg, cb) {
    try {
      if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
        if (cb) cb(null);
        return;
      }
      chrome.runtime.sendMessage(msg, function (res) {
        void chrome.runtime.lastError;
        if (cb) cb(res);
      });
    } catch (e) {
      if (cb) cb(null);
    }
  }

  LH.Overlay = {
    setFindings: setFindings,
    setEnabled: setEnabled,
    focus: focus,
    repull: repull,
    annotate: annotate,
    state: state,
    matchFinding: matchFinding,
    collectCandidates: collectCandidates
  };

  // ---- auto-wire as a content script --------------------------------------
  if (TOP) {
    ensureObserver();
    watchViewport();
    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
        if (!msg || !msg.type) return false;
        if (msg.type === "LH_OVERLAY_DATA") {
          setEnabled(msg.enabled !== false);
          setFindings(msg.findings || []);
        } else if (msg.type === "LH_OVERLAY_FOCUS") {
          focus(msg.key);
          if (sendResponse) sendResponse({ ok: true });
        }
        return false;
      });
      watchLocation();
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", function () { repull(); }, { once: true });
      } else {
        setTimeout(repull, 0);
      }
    }
  }
})();
