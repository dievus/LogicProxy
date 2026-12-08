/* LogicProxy - page-world hooks.
 * Runs before page scripts (world: MAIN, document_start) so it sees fetch/XHR
 * calls the SPA actually makes. Posts captures to the isolated content script.
 */
(function () {
  "use strict";
  if (window.__LH_INJECTED__) return;
  window.__LH_INJECTED__ = true;
  try {
    if (document.documentElement) document.documentElement.setAttribute("data-lh-hook", "1");
    console.info("[LogicProxy] page hook installed");
  } catch (e) { /* ignore */ }

  var MAX = 131072;
  var queue = [];
  var ready = false;

  function slice(s) {
    if (typeof s !== "string") return s;
    return s.length > MAX ? s.slice(0, MAX) + "…[truncated]" : s;
  }

  function id() {
    try { return crypto.randomUUID(); } catch (e) { return Date.now().toString(36) + Math.random().toString(36).slice(2); }
  }

  function interesting(url) {
    return /^https?:/i.test(String(url || ""));
  }

  function targetOrigin() {
    try {
      return /^https?:$/.test(location.protocol) ? location.origin : "*";
    } catch (e) {
      return "*";
    }
  }

  function originOk(e) {
    try {
      if (!/^https?:$/.test(location.protocol)) return true;
      return e.origin === location.origin;
    } catch (err) {
      return false;
    }
  }

  function push(ev) {
    if (!ev || !interesting(ev.url)) return;
    ev.ts = ev.ts || Date.now();
    ev.id = ev.id || id();
    queue.push(ev);
    if (queue.length > 500) queue.shift();
    if (ready) flush();
  }

  function flush() {
    while (queue.length) {
      var ev = queue.shift();
      try { window.postMessage({ __lh: 1, ev: ev }, targetOrigin()); } catch (e) { /* ignore */ }
    }
  }

  window.addEventListener("message", function (e) {
    if (e.source === window && originOk(e) && e.data && e.data.__lh === "ready") {
      ready = true;
      flush();
    }
  });

  // Safety net: if the bridge's ready ping races us, flush on the next task.
  setTimeout(function () {
    ready = true;
    try { if (document.documentElement) document.documentElement.setAttribute("data-lh-hook", "1"); } catch (e) { /* ignore */ }
    flush();
  }, 0);

  function headersToArray(h) {
    var out = [];
    if (!h) return out;
    try {
      if (typeof Headers !== "undefined" && h instanceof Headers) {
        h.forEach(function (v, k) { out.push([k, v]); });
      } else if (Array.isArray(h)) {
        h.forEach(function (pair) { if (pair && pair.length >= 2) out.push([String(pair[0]), String(pair[1])]); });
      } else if (typeof h === "object") {
        Object.keys(h).forEach(function (k) { out.push([k, String(h[k])]); });
      }
    } catch (e) { /* ignore */ }
    return out;
  }

  function contentType(headers) {
    for (var i = 0; i < headers.length; i++) {
      if (String(headers[i][0]).toLowerCase() === "content-type") return headers[i][1];
    }
    return "";
  }

  function readBody(b) {
    try {
      if (b == null) return Promise.resolve(null);
      if (typeof b === "string") return Promise.resolve(slice(b));
      if (typeof URLSearchParams !== "undefined" && b instanceof URLSearchParams) return Promise.resolve(slice(b.toString()));
      if (typeof FormData !== "undefined" && b instanceof FormData) {
        var o = {};
        b.forEach(function (v, k) { o[k] = typeof v === "string" ? v : "[file]"; });
        return Promise.resolve(slice(JSON.stringify(o)));
      }
      if (typeof Blob !== "undefined" && b instanceof Blob) {
        return b.text().then(slice).catch(function () { return null; });
      }
      if (typeof b === "object") {
        try { return Promise.resolve(slice(JSON.stringify(b))); } catch (e) { return Promise.resolve(null); }
      }
      return Promise.resolve(slice(String(b)));
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function absolute(u) {
    try { return new URL(String(u), location.href).href; } catch (e) { return String(u || ""); }
  }

  // ---- fetch --------------------------------------------------------------
  if (typeof window.fetch === "function") {
    var nativeFetch = window.fetch;
    window.fetch = async function (input, init) {
      init = init || {};
      var isReq = typeof Request !== "undefined" && input instanceof Request;
      var url = absolute(isReq ? input.url : input);
      var method = String(init.method || (isReq ? input.method : "GET") || "GET").toUpperCase();
      var reqHeaders = headersToArray(init.headers || (isReq ? input.headers : null));
      var bodyPromise = Promise.resolve(null);

      if (init.body != null) {
        bodyPromise = readBody(init.body);
      } else if (isReq && method !== "GET" && method !== "HEAD") {
        try { bodyPromise = input.clone().text().then(slice).catch(function () { return null; }); } catch (e) { /* ignore */ }
      }

      var t0 = (window.performance || Date).now();
      try {
        var res = await nativeFetch.apply(this, arguments);
        var headers = headersToArray(res.headers);
        var text = "";
        try { text = slice(await res.clone().text()); } catch (e) { text = ""; }
        push({
          k: "http", transport: "fetch", url: url, method: method,
          reqHeaders: reqHeaders, reqContentType: contentType(reqHeaders),
          reqBody: await bodyPromise,
          status: res.status, resHeaders: headers, resContentType: contentType(headers),
          resBody: text, ms: Math.round(((window.performance || Date).now() - t0))
        });
        return res;
      } catch (err) {
        push({
          k: "err", transport: "fetch", url: url, method: method,
          reqHeaders: reqHeaders, reqBody: await bodyPromise,
          status: 0, error: String(err && err.message ? err.message : err)
        });
        throw err;
      }
    };
  }

  // ---- XMLHttpRequest -----------------------------------------------------
  if (typeof XMLHttpRequest !== "undefined") {
    var XO = XMLHttpRequest.prototype.open;
    var XS = XMLHttpRequest.prototype.send;
    var XH = XMLHttpRequest.prototype.setRequestHeader;

    XMLHttpRequest.prototype.open = function (method, url) {
      this.__lh = { method: String(method || "GET").toUpperCase(), url: absolute(url), headers: [] };
      return XO.apply(this, arguments);
    };

    XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
      if (this.__lh) this.__lh.headers.push([String(k), String(v)]);
      return XH.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function (body) {
      var xhr = this;
      var meta = xhr.__lh || { method: "GET", url: "", headers: [] };
      var t0 = (window.performance || Date).now();
      var bodyPromise = readBody(body);

      xhr.addEventListener("loadend", function () {
        var resHeaders = [];
        try {
          String(xhr.getAllResponseHeaders() || "").trim().split(/[\r\n]+/).forEach(function (line) {
            var i = line.indexOf(":");
            if (i > 0) resHeaders.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
          });
        } catch (e) { /* ignore */ }
        var text = "";
        try { if (!xhr.responseType || xhr.responseType === "text") text = slice(xhr.responseText); } catch (e) { /* ignore */ }
        bodyPromise.then(function (reqBody) {
          push({
            k: "http", transport: "xhr", url: meta.url, method: meta.method,
            reqHeaders: meta.headers, reqContentType: contentType(meta.headers), reqBody: reqBody,
            status: xhr.status, resHeaders: resHeaders, resContentType: contentType(resHeaders),
            resBody: text, ms: Math.round(((window.performance || Date).now() - t0))
          });
        });
      });

      return XS.apply(this, arguments);
    };
  }

  // ---- WebSocket ----------------------------------------------------------
  if (typeof window.WebSocket === "function") {
    var NativeWS = window.WebSocket;
    var LHWS = function (url, protocols) {
      var ws = protocols === undefined ? new NativeWS(url) : new NativeWS(url, protocols);
      var urlAbs = absolute(url);
      var nativeSend = ws.send.bind(ws);
      ws.send = function (data) {
        push({ k: "ws", transport: "websocket", url: urlAbs, method: "WS-SEND", reqBody: typeof data === "string" ? slice(data) : "[binary]" });
        return nativeSend(data);
      };
      ws.addEventListener("message", function (e) {
        push({ k: "ws", transport: "websocket", url: urlAbs, method: "WS-RECV", status: 101, resBody: typeof e.data === "string" ? slice(e.data) : "[binary]" });
      });
      return ws;
    };
    LHWS.prototype = NativeWS.prototype;
    ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach(function (k) { LHWS[k] = NativeWS[k]; });
    try { window.WebSocket = LHWS; } catch (e) { /* locked down */ }
  }

  // ---- sendBeacon ---------------------------------------------------------
  if (navigator.sendBeacon) {
    try {
      var nativeBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function (url, data) {
        push({ k: "http", transport: "beacon", url: absolute(url), method: "BEACON", reqBody: typeof data === "string" ? slice(data) : "[blob]" });
        return nativeBeacon(url, data);
      };
    } catch (e) { /* locked down */ }
  }
})();
