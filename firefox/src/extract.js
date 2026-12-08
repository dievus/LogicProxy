/* LogicProxy - street-level extraction helpers.
 * Classic script. Attaches to globalThis.LH so it can be used by the
 * service worker, event pages and plain extension pages alike.
 *
 * No build step. No dependencies.
 */
(function () {
  "use strict";
  const LH = (globalThis.LH = globalThis.LH || {});

  // ---- sensitive field handling ------------------------------------------
  // norm key => weight (3 = "definitely server-owned", 2 = "should not be
  // client-controlled for this kind of app")
  const SENSITIVE = {
    role: 3, roles: 3, isadmin: 3, admin: 3, isstaff: 3, issuperuser: 3,
    permissions: 3, permission: 3, permissionlist: 3, acl: 3,
    scope: 2, scopes: 2, group: 2, groups: 2,
    verified: 2, emailverified: 2, phoneverified: 2, isverified: 2,
    balance: 3, credit: 3, credits: 3, wallet: 3, points: 2,
    tier: 2, plan: 2,
    ownerid: 2, userid: 2, tenantid: 2, orgid: 2, organizationid: 2,
    accountid: 2, customerid: 2, status: 2, approved: 2, isapproved: 2,
    paid: 2, ispaid: 2, refunded: 2
  };

  const NON_ID_KEYS = new Set([
    "page", "limit", "offset", "size", "perpage", "version", "v", "ts", "t",
    "timestamp", "nonce", "signature", "sig", "hash", "status", "qty",
    "quantity", "count", "total", "amount", "price", "width", "height",
    "timeout", "retry", "attempt"
  ]);

  const ENTITY_RE = /user|account|org|tenant|order|invoice|txn|transaction|payment|item|product|doc|document|file|ticket|report|customer|member|project|post|comment|message|card|wallet|profile|contact|booking|reservation|shipment/i;

  function normKey(k) {
    return String(k == null ? "" : k).toLowerCase().replace(/[-_\s.]/g, "");
  }

  function sensitiveScore(key) {
    return SENSITIVE[normKey(key)] || 0;
  }

  function idKeyScore(key) {
    const n = normKey(key);
    if (!n) return 0;
    if (/^(id|uuid|guid|ref|code|number|no)$/.test(n)) return 3;
    if (/(id|uuid|guid|ref|code|number|no|key|token|tracking|track|invoice|order|account|acct|slug|email|username)$/.test(n)) return 2;
    return 0;
  }

  function entityScore(text) {
    return ENTITY_RE.test(String(text || "")) ? 1 : 0;
  }

  // ---- value classification ----------------------------------------------
  function classifyValue(v) {
    if (typeof v === "number" && Number.isInteger(v) && Math.abs(v) >= 10) return "num";
    if (typeof v !== "string") return null;
    const s = v.trim();
    if (!s || s.length > 200) return null;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s)) return "uuid";
    if (/^\d{3,}$/.test(s)) return "num";
    if (/^[0-9a-f]{16,}$/i.test(s)) return "hex";
    if (/^[A-Za-z0-9_-]{16,}={0,2}$/.test(s)) return "b64";
    if (/^[A-Za-z0-9][A-Za-z0-9._-]{5,79}$/.test(s) && /\d{2,}/.test(s) && /[A-Za-z]/.test(s)) return "prefixed";
    if (/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(s)) return "email";
    return null;
  }

  function baseScore(kind) {
    switch (kind) {
      case "uuid": return 3;
      case "num": return 2;
      case "hex": return 2;
      case "b64": return 2;
      case "prefixed": return 2;
      case "email": return 1;
      default: return 0;
    }
  }

  // ---- parsing ------------------------------------------------------------
  function parseBody(text, contentType) {
    if (typeof text !== "string" || !text) return null;
    const ct = String(contentType || "").toLowerCase();
    const trimmed = text.trim();
    if (ct.indexOf("json") !== -1 || trimmed[0] === "{" || trimmed[0] === "[") {
      try { return { type: "json", value: JSON.parse(text) }; } catch (e) { /* fall through */ }
    }
    if (ct.indexOf("x-www-form-urlencoded") !== -1 || /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(trimmed)) {
      try {
        const out = {};
        new URLSearchParams(text).forEach(function (v, k) { out[k] = v; });
        return { type: "form", value: out };
      } catch (e) { /* fall through */ }
    }
    return { type: "text", value: text };
  }

  function bodyOf(cap) {
    if (!cap || !cap.reqBody) return null;
    return parseBody(cap.reqBody, cap.reqContentType);
  }

  function responseOf(cap) {
    if (!cap || !cap.resBody) return null;
    return parseBody(cap.resBody, cap.resContentType);
  }

  function flatten(value, prefix, out, depth) {
    out = out || [];
    depth = depth || 0;
    if (value == null || depth > 8) return out;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) flatten(value[i], prefix + "[" + i + "]", out, depth + 1);
      return out;
    }
    if (typeof value === "object") {
      const keys = Object.keys(value);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        flatten(value[k], prefix ? prefix + "." + k : k, out, depth + 1);
      }
      return out;
    }
    out.push({ path: prefix || "", key: String(prefix || "").split(".").pop().replace(/\[\d+\]/g, ""), value: value });
    return out;
  }

  // ---- path helpers -------------------------------------------------------
  const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "prototype", "constructor"]);

  function splitPath(path) {
    return String(path).replace(/\[(\d+)\]/g, ".$1").split(".").filter(function (p) { return p !== ""; });
  }

  function getPath(obj, path) {
    const parts = splitPath(path);
    let cur = obj;
    for (let i = 0; i < parts.length; i++) {
      if (cur == null) return undefined;
      if (FORBIDDEN_PATH_KEYS.has(parts[i])) return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }

  function setPath(obj, path, value) {
    const parts = splitPath(path);
    if (!parts.length) return obj;
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      const p = parts[i];
      if (FORBIDDEN_PATH_KEYS.has(p)) return obj;
      if (cur[p] == null) cur[p] = /^\d+$/.test(parts[i + 1]) ? [] : {};
      cur = cur[p];
    }
    const last = parts[parts.length - 1];
    if (FORBIDDEN_PATH_KEYS.has(last)) return obj;
    cur[last] = value;
    return obj;
  }

  // ---- object reference extraction ---------------------------------------
  function headerMap(headers) {
    const out = {};
    (headers || []).forEach(function (h) {
      if (Array.isArray(h) && h.length >= 2) out[String(h[0]).toLowerCase()] = h[1];
    });
    return out;
  }

  function collectRefs(cap) {
    const refs = [];
    const u = safeUrl(cap && cap.url);
    if (u) {
      const segs = u.pathname.split("/");
      segs.forEach(function (seg, i) {
        if (!seg || NON_ID_KEYS.has(normKey(seg))) return;
        const prev = segs[i - 1] || "";
        let kind = classifyValue(seg);
        if (!kind && /^\d{1,2}$/.test(seg) && (entityScore(prev) || idKeyScore(prev) > 0)) kind = "num";
        if (!kind || kind === "email") return;
        const score = baseScore(kind) + entityScore(prev + "/" + u.pathname) + 1;
        if (score >= 4) {
          refs.push({
            side: "req", where: "url-path", index: i, key: prev || "path",
            value: String(seg), kind: kind, score: score
          });
        }
      });
      u.searchParams.forEach(function (v, k) {
        if (NON_ID_KEYS.has(normKey(k))) return;
        let kind = classifyValue(v);
        if (!kind && /^\d{1,2}$/.test(v) && idKeyScore(k) > 0) kind = "num";
        if (!kind || kind === "email") return;
        const score = baseScore(kind) + idKeyScore(k) + entityScore(k) + 1;
        if (score >= 4) {
          refs.push({
            side: "req", where: "url-query", key: k,
            value: String(v), kind: kind, score: score
          });
        }
      });
    }

    const body = bodyOf(cap);
    if (body && (body.type === "json" || body.type === "form")) {
      flatten(body.value).forEach(function (leaf) {
        if (!leaf.path || NON_ID_KEYS.has(normKey(leaf.key))) return;
        let kind = classifyValue(leaf.value);
        if (!kind && /^\d{1,2}$/.test(String(leaf.value)) && idKeyScore(leaf.key) > 0) kind = "num";
        if (!kind || kind === "email") return;
        const score = baseScore(kind) + idKeyScore(leaf.key) + entityScore(leaf.path) + 1;
        if (score >= 4) {
          refs.push({
            side: "req", where: "body-" + body.type, path: leaf.path,
            key: leaf.key, value: String(leaf.value), kind: kind, score: score
          });
        }
      });
    }

    const res = responseOf(cap);
    if (res && (res.type === "json" || res.type === "form")) {
      flatten(res.value).forEach(function (leaf) {
        if (!leaf.path || NON_ID_KEYS.has(normKey(leaf.key))) return;
        const kind = classifyValue(leaf.value);
        if (!kind || kind === "email") return;
        const score = baseScore(kind) + idKeyScore(leaf.key) + entityScore(leaf.path) + 1;
        if (score >= 4) {
          refs.push({
            side: "res", where: "res-" + res.type, path: leaf.path,
            key: leaf.key, value: String(leaf.value), kind: kind, score: score
          });
        }
      });
    }

    refs.sort(function (a, b) { return b.score - a.score; });
    return refs;
  }

  function primaryRef(cap) {
    const req = collectRefs(cap).filter(function (r) { return r.side === "req"; });
    return req.length ? req[0] : null;
  }

  // ---- url / endpoint helpers --------------------------------------------
  function safeUrl(raw) {
    try { return new URL(raw, "http://localhost/"); } catch (e) { return null; }
  }

  function hostOf(cap) {
    const u = safeUrl(cap && cap.url);
    return u ? u.host : "";
  }

  function endpointKey(cap) {
    const u = safeUrl(cap && cap.url);
    const path = u ? u.pathname : "";
    const norm = path
      .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "/:id")
      .replace(/\/\d+/g, "/:id")
      .replace(/\/[0-9a-f]{16,}/gi, "/:id");
    return String(cap && cap.method || "GET").toUpperCase() + " " + norm;
  }

  function pathOf(cap) {
    const u = safeUrl(cap && cap.url);
    return u ? u.pathname : "";
  }

  // ---- misc signals -------------------------------------------------------
  const PII_PATTERNS = [
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
    /\b\d{3}-\d{2}-\d{4}\b/,
    /\b\+?\d{1,3}[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/,
    /\b\d{1,5}\s+[A-Z][A-Za-z0-9.'-]*(?:\s+[A-Z][A-Za-z0-9.'-]*)*\s+(?:Street|St|Avenue|Ave|Road|Rd|Lane|Ln|Drive|Dr|Boulevard|Blvd)\b/
  ];

  function hasPII(text) {
    if (typeof text !== "string" || !text) return false;
    for (let i = 0; i < PII_PATTERNS.length; i++) {
      if (PII_PATTERNS[i].test(text)) return true;
    }
    return false;
  }

  function looksBinary(cap) {
    const ct = String(cap && cap.resContentType || "").toLowerCase();
    if (!ct) return false;
    return !/json|text|xml|javascript|x-www-form-urlencoded|graphql|html/.test(ct);
  }

  function collectValues(cap) {
    const out = [];
    const u = safeUrl(cap && cap.url);
    if (u) {
      u.searchParams.forEach(function (v, k) {
        out.push({ where: "url-query", path: k, key: k, value: v });
      });
    }
    const body = bodyOf(cap);
    if (body && (body.type === "json" || body.type === "form")) {
      flatten(body.value).forEach(function (l) {
        out.push({ where: "body-" + body.type, path: l.path, key: l.key, value: l.value });
      });
    }
    return out;
  }

  function moneyLeaves(cap) {
    return collectValues(cap).filter(function (l) {
      const n = normKey(l.key);
      if (!/price|amount|total|discount|cost|fee|subtotal|unitprice|priceeach|qty|quantity|units/.test(n)) return false;
      const v = Number(l.value);
      return l.value !== "" && l.value != null && !isNaN(v);
    });
  }

  function moneyAnomalies(cap) {
    const out = [];
    moneyLeaves(cap).forEach(function (l) {
      const n = normKey(l.key);
      const v = Number(l.value);
      const isMoney = /price|amount|total|discount|cost|fee|subtotal|unitprice|priceeach/.test(n);
      const isQty = /qty|quantity|units/.test(n);
      if (isMoney && v < 0) out.push({ where: l.where, path: l.path, key: l.key, value: l.value, why: "negative money value" });
      else if (isMoney && v === 0) out.push({ where: l.where, path: l.path, key: l.key, value: l.value, why: "zero money value" });
      else if (isQty && (!Number.isInteger(v) || v < 0)) out.push({ where: l.where, path: l.path, key: l.key, value: l.value, why: "invalid quantity" });
      else if (Math.abs(v) > 1000000) out.push({ where: l.where, path: l.path, key: l.key, value: l.value, why: "absurd magnitude" });
    });
    return out;
  }

  function sensitiveWrites(cap) {
    return collectValues(cap).map(function (l) {
      const s = sensitiveScore(l.key);
      return s ? { where: l.where, path: l.path, key: l.key, value: l.value, weight: s } : null;
    }).filter(Boolean);
  }

  // ---- header privacy -----------------------------------------------------
  const SENSITIVE_HEADER = /^(authorization|cookie|set-cookie|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token)$/i;

  function redactHeaders(headers) {
    return (headers || []).map(function (h) {
      if (!Array.isArray(h) || h.length < 2) return h;
      return [h[0], SENSITIVE_HEADER.test(String(h[0])) ? "[redacted]" : h[1]];
    });
  }

  // ---- bounded body snapshots --------------------------------------------
  // Truncating JSON blindly produces invalid JSON and breaks the rule engine.
  // Shrink long strings/arrays while keeping a parseable structure.
  function shrinkValue(value, strLimit, depth) {
    if (depth > 8) return null;
    if (typeof value === "string") {
      return value.length > strLimit ? value.slice(0, strLimit) + "…" : value;
    }
    if (Array.isArray(value)) {
      return value.slice(0, 50).map(function (v) { return shrinkValue(v, strLimit, depth + 1); });
    }
    if (value && typeof value === "object") {
      const out = {};
      Object.keys(value).forEach(function (k) {
        out[k] = shrinkValue(value[k], strLimit, depth + 1);
      });
      return out;
    }
    return value;
  }

  function shrinkBody(body, limit, contentType) {
    if (typeof body !== "string" || !body || body.length <= limit) return body;
    const ct = String(contentType || "").toLowerCase();
    const trimmed = body.trim();
    const jsonish = ct.indexOf("json") !== -1 || trimmed[0] === "{" || trimmed[0] === "[";
    if (jsonish) {
      try {
        const parsed = JSON.parse(body);
        const caps = [4096, 2048, 512, 128, 32];
        for (let i = 0; i < caps.length; i++) {
          const candidate = JSON.stringify(shrinkValue(parsed, caps[i], 0));
          if (candidate.length <= limit) return candidate;
        }
      } catch (e) { /* not valid JSON; fall through */ }
      const preview = body.slice(0, Math.max(0, limit - 80));
      return JSON.stringify({ __logicproxy_truncated: true, preview: preview });
    }

    const formish = ct.indexOf("x-www-form-urlencoded") !== -1 ||
      /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(trimmed);
    if (formish) {
      try {
        const src = new URLSearchParams(body);
        const out = new URLSearchParams();
        let used = 0;
        for (const pair of src.entries()) {
          const key = pair[0];
          let value = pair[1];
          if (value.length > 2048) value = value.slice(0, 2048) + "…";
          const piece = encodeURIComponent(key).length + encodeURIComponent(value).length + 2;
          if (used + piece > limit) break;
          out.append(key, value);
          used += piece;
        }
        return out.toString();
      } catch (e) { /* fall through */ }
    }

    return body.slice(0, Math.max(0, limit)) + "…[truncated]";
  }

  function responseEchoes(cap, key, value) {
    const res = responseOf(cap);
    if (!res) return false;
    const target = normKey(key);
    let found = false;
    flatten(res.value).forEach(function (leaf) {
      if (normKey(leaf.key) === target && String(leaf.value) === String(value)) found = true;
    });
    return found;
  }

  LH.Extract = {
    SENSITIVE: SENSITIVE,
    NON_ID_KEYS: NON_ID_KEYS,
    normKey: normKey,
    sensitiveScore: sensitiveScore,
    idKeyScore: idKeyScore,
    classifyValue: classifyValue,
    parseBody: parseBody,
    bodyOf: bodyOf,
    responseOf: responseOf,
    flatten: flatten,
    getPath: getPath,
    setPath: setPath,
    headerMap: headerMap,
    collectRefs: collectRefs,
    primaryRef: primaryRef,
    safeUrl: safeUrl,
    hostOf: hostOf,
    endpointKey: endpointKey,
    pathOf: pathOf,
    hasPII: hasPII,
    looksBinary: looksBinary,
    moneyAnomalies: moneyAnomalies,
    moneyLeaves: moneyLeaves,
    sensitiveWrites: sensitiveWrites,
    responseEchoes: responseEchoes,
    shrinkBody: shrinkBody,
    redactHeaders: redactHeaders
  };
})();
