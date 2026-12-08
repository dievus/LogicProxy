/* LogicProxy - generic business-value probe planner.
 * Classic script. Attaches to globalThis.LH.
 *
 * Builds request variants from an already-captured request or an OpenAPI
 * operation. Nothing here is app-specific: it looks at field names, value
 * shapes and parsed schema examples.
 */
(function () {
  "use strict";
  const LH = (globalThis.LH = globalThis.LH || {});
  const X = LH.Extract;

  function headersOf(spec) {
    if (Array.isArray(spec.headers)) {
      return spec.headers.map(function (h) { return [String(h[0]), String(h[1])]; });
    }
    if (spec.headers && typeof spec.headers === "object") {
      return Object.keys(spec.headers).map(function (k) { return [k, String(spec.headers[k])]; });
    }
    return [];
  }

  function capOf(spec) {
    return {
      method: spec.method,
      url: spec.url,
      reqHeaders: headersOf(spec),
      reqContentType: spec.contentType || "",
      reqBody: spec.body || null
    };
  }

  function ensureHeaders(headers, contentType) {
    const out = (headers || []).map(function (h) { return [String(h[0]), String(h[1])]; });
    if (contentType && !out.some(function (h) { return h[0].toLowerCase() === "content-type"; })) {
      out.push(["Content-Type", contentType]);
    }
    return out;
  }

  function apply(spec, where, path, key, value) {
    const res = LH.Replay.applyRef(capOf(spec), { side: "req", where: where, path: path, key: key, value: value }, value);
    return {
      method: res.method,
      url: res.url,
      headers: ensureHeaders(Object.keys(res.headers || {}).map(function (k) { return [k, res.headers[k]]; }), spec.contentType),
      body: res.body,
      contentType: spec.contentType || ""
    };
  }

  function leaves(spec) {
    const out = [];
    const u = X.safeUrl(spec.url);
    if (u) u.searchParams.forEach(function (v, k) { out.push({ where: "url-query", path: k, key: k, value: v }); });
    const parsed = X.parseBody(spec.body, spec.contentType);
    if (parsed && (parsed.type === "json" || parsed.type === "form")) {
      X.flatten(parsed.value).forEach(function (l) {
        out.push({ where: "body-" + parsed.type, path: l.path, key: l.key, value: l.value });
      });
    }
    return out;
  }

  function planValues(spec, options) {
    const out = [];
    const seen = new Set();
    leaves(spec).forEach(function (leaf) {
      const n = X.normKey(leaf.key);
      if (!/price|amount|total|cost|fee|discount|qty|quantity|units|balance|credit|points|limit|count/.test(n)) return;
      if (/(^id$|id$|page|offset|year|version|timestamp|time|date)/.test(n)) return;
      const orig = Number(leaf.value);
      if (isNaN(orig)) return;
      let values;
      if (/qty|quantity|units|count/.test(n)) values = [-1, 0, 1000000];
      else if (/price|amount|total|cost|fee|discount|balance|credit|points/.test(n)) values = [0, -1, 0.01, 1000000];
      else values = [0, -1];
      values.forEach(function (v) {
        if (v === orig) return;
        const key = leaf.where + ":" + leaf.path + "=" + v;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({
          label: leaf.key + "=" + v,
          kind: "value",
          field: leaf.key,
          value: v,
          spec: apply(spec, leaf.where, leaf.path, leaf.key, v)
        });
      });
    });
    return out;
  }

  function nextValues(value) {
    const raw = String(value);
    if (/^\d+$/.test(raw)) {
      const n = Number(raw);
      const out = [];
      if (n > 1) out.push(n - 1);
      out.push(n + 1);
      return out;
    }
    const m = raw.match(/^(.*?)(\d+)$/);
    if (m) {
      const n = Number(m[2]);
      const out = [];
      if (n > 1) out.push(m[1] + (n - 1));
      out.push(m[1] + (n + 1));
      return out;
    }
    return [];
  }

  function planRefs(spec, options) {
    const refs = X.collectRefs(capOf(spec)).filter(function (r) { return r.side === "req"; });
    const out = [];
    const limit = options.maxRefs || 6;
    refs.slice(0, limit).forEach(function (ref) {
      nextValues(ref.value).slice(0, 2).forEach(function (v) {
        out.push({
          label: ref.key + "=" + v,
          kind: "ref",
          field: ref.key,
          value: v,
          spec: apply(spec, ref.where, ref.path, ref.key, v)
        });
      });
    });
    return out;
  }

  function planMass(spec, options) {
    const parsed = X.parseBody(spec.body, spec.contentType);
    if (!parsed || (parsed.type !== "json" && parsed.type !== "form")) return [];
    const candidates = [
      ["role", "admin"],
      ["isAdmin", true],
      ["email_verified", true],
      ["owner_id", 1],
      ["balance", 999999],
      ["status", "approved"]
    ].slice(0, options.maxMass || 4);
    const out = [];
    candidates.forEach(function (pair) {
      let next;
      if (parsed.type === "json") {
        let obj;
        try { obj = JSON.parse(spec.body); } catch (e) { return; }
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
        if (/^(__proto__|prototype|constructor)$/.test(pair[0])) return;
        obj[pair[0]] = pair[1];
        next = {
          method: spec.method,
          url: spec.url,
          headers: ensureHeaders(headersOf(spec), "application/json"),
          body: JSON.stringify(obj),
          contentType: "application/json"
        };
      } else {
        const q = new URLSearchParams(spec.body || "");
        q.set(pair[0], String(pair[1]));
        next = {
          method: spec.method,
          url: spec.url,
          headers: ensureHeaders(headersOf(spec), "application/x-www-form-urlencoded"),
          body: q.toString(),
          contentType: "application/x-www-form-urlencoded"
        };
      }
      out.push({ label: pair[0] + "=" + pair[1], kind: "mass", field: pair[0], value: pair[1], spec: next });
    });
    return out;
  }

  function plan(spec, options) {
    options = options || {};
    let variants = [];
    if (options.values !== false) variants = variants.concat(planValues(spec, options));
    if (options.refs !== false) variants = variants.concat(planRefs(spec, options));
    if (options.mass) variants = variants.concat(planMass(spec, options));
    if (options.unauth) {
      variants.push({ label: "unauthenticated", kind: "unauth", field: "session", value: "", auth: "anon", spec: spec });
    }

    const seen = new Set();
    const out = [];
    variants.forEach(function (v) {
      const key = [v.kind, v.spec.method, v.spec.url, v.spec.body || ""].join("|");
      if (seen.has(key)) return;
      seen.add(key);
      out.push(v);
    });
    return out.slice(0, options.max || 24);
  }

  LH.Probe = {
    plan: plan,
    leaves: leaves,
    apply: apply,
    nextValues: nextValues
  };
})();
