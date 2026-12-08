/* LogicProxy - rule engine.
 * Pure functions. No storage, no chrome APIs. Safe to run in Node for tests.
 */
(function () {
  "use strict";
  const LH = (globalThis.LH = globalThis.LH || {});
  const X = LH.Extract;

  const FINAL_PATTERNS = /(confirm|checkout|pay|payment|finali[sz]e|complete|approve|publish|redeem|transfer|withdraw|submit|place[-_]?order|mark[-_]?paid|apply[-_]?coupon)/i;
  const PREREQ_PATTERNS = /(cart|basket|draft|create|add|validate|verify|init|start|begin|quote|estimate|preview)/i;
  const MUTATING = { POST: 1, PUT: 1, PATCH: 1, DELETE: 1 };
  const VOLATILE_KEY = /(csrf|xsrf|requestverificationtoken|antiforgery|verificationtoken|viewstate|eventvalidation|timestamp|nonce|requestid|idempotency|rand|signature|^ts$|^time$|^date$)/;
  const UNSAFE_VERB = /\/(pay|paid|mark[-_]?paid|checkout|place[-_]?order|confirm|approve|reject|refund|transfer|withdraw|deposit|redeem|claim|apply|activate|deactivate|cancel|delete|remove|update|edit|reset|verify|invite|grant|revoke|publish|unpublish|close|reopen|assign|subscribe|unsubscribe|top[-_]?up)\b/i;

  function paramsOf(cap) {
    const out = {};
    const u = X.safeUrl(cap && cap.url);
    if (u) u.searchParams.forEach(function (v, k) { out["q:" + k] = String(v); });
    const body = X.bodyOf(cap);
    if (body && (body.type === "json" || body.type === "form")) {
      X.flatten(body.value).forEach(function (l) {
        out["b:" + l.path] = String(l.value);
      });
    }
    return out;
  }

  function signatureOf(cap) {
    const p = paramsOf(cap);
    const keys = Object.keys(p).filter(function (k) {
      return !VOLATILE_KEY.test(X.normKey(k.replace(/^[qb]:/, "").split(".").pop()));
    });
    return keys.sort().map(function (k) { return k + "=" + p[k]; }).join("&");
  }

  function businessish(cap) {
    if (X.moneyLeaves(cap).length) return true;
    if (X.sensitiveWrites(cap).length) return true;
    const text = (X.pathOf(cap) + " " + Object.keys(paramsOf(cap)).join(" ")).toLowerCase();
    return /(amount|price|qty|quantity|balance|transfer|redeem|claim|coupon|promo|voucher|gift|credit|debit|refund|pay|payment|purchase|order|checkout|cart|inventory|stock|points|reward|discount|status|state|role|code|token|apply)/.test(text);
  }

  function trim(s, n) {
    if (typeof s !== "string") return s;
    n = n || 12000;
    return s.length > n ? s.slice(0, n) + "\n…[" + (s.length - n) + " bytes truncated]" : s;
  }

  function fkey(rule, cap, extra) {
    return [rule, X.hostOf(cap), X.endpointKey(cap), extra || ""].join("|");
  }

  function make(rule, cap, o) {
    o = o || {};
    return {
      id: null,
      key: o.key || fkey(rule, cap),
      rule: rule,
      title: o.title || rule,
      severity: o.severity || "medium",
      confidence: o.confidence || "medium",
      host: X.hostOf(cap),
      method: String(cap.method || "GET").toUpperCase(),
      url: cap.url,
      endpoint: X.endpointKey(cap),
      eventId: cap.id || null,
      identity: cap.identity || null,
      detail: o.detail || "",
      ref: o.ref || null,
      fields: o.fields || [],
      replayable: !!o.replayable,
      ts: Date.now(),
      count: 1,
      evidence: {
        reqHeaders: cap.reqHeaders || [],
        reqBody: trim(cap.reqBody),
        status: cap.status,
        resHeaders: cap.resHeaders || [],
        resBody: trim(cap.resBody)
      }
    };
  }

  function skip(cap) {
    if (!cap || !cap.url) return true;
    if (/^(?:chrome|moz)-extension:\/\//.test(String(cap.url))) return true;
    if (String(cap.url).indexOf("devtools://") === 0) return true;
    const m = String(cap.method || "GET").toUpperCase();
    if (m === "OPTIONS" || m === "HEAD") return true;
    return false;
  }

  // ---- rules --------------------------------------------------------------

  function massAssign(cap, ctx) {
    if (!MUTATING[String(cap.method || "").toUpperCase()]) return [];
    const writes = X.sensitiveWrites(cap);
    if (!writes.length) return [];
    const allowed = (ctx.config.allowedSensitive || []).map(X.normKey);
    const hits = writes.filter(function (w) { return allowed.indexOf(X.normKey(w.key)) === -1; });
    if (!hits.length) return [];
    const ok = cap.status >= 200 && cap.status < 300;
    let echoed = false;
    hits.forEach(function (h) { if (X.responseEchoes(cap, h.key, h.value)) echoed = true; });
    const maxWeight = Math.max.apply(null, hits.map(function (h) { return h.weight; }));
    return [make("mass-assign", cap, {
      key: fkey("mass-assign", cap, hits.map(function (h) { return X.normKey(h.key); }).sort().join(",")),
      title: "Client is writing server-owned fields",
      severity: maxWeight >= 3 ? "high" : "medium",
      confidence: ok && echoed ? "high" : (ok ? "medium" : "low"),
      detail: "Request body contains field(s) that should usually be server-controlled: " +
        hits.map(function (h) { return h.key + "=" + JSON.stringify(h.value).slice(0, 60); }).join(", ") +
        (echoed ? ". The response echoed the submitted value, so the server appears to have accepted it." : "."),
      fields: hits.map(function (h) { return h.key; }),
      replayable: true,
      ref: X.primaryRef(cap)
    })];
  }

  function priceTamper(cap, ctx) {
    if (!(cap.status >= 200 && cap.status < 300)) return [];
    const method = String(cap.method || "").toUpperCase();
    const anomalies = X.moneyAnomalies(cap);
    if (!MUTATING[method] && !(method === "GET" && anomalies.length)) return [];
    const moneyLeaves = X.moneyLeaves(cap);

    if (!anomalies.length) {
      const priceish = moneyLeaves.filter(function (leaf) {
        return /price|amount|total|discount|cost|fee|subtotal|unitprice|priceeach/.test(X.normKey(leaf.key));
      });
      if (!priceish.length) return [];
      const leaf = priceish[0];
      return [make("price-tamper", cap, {
        key: fkey("price-tamper", cap, "client:" + leaf.where + ":" + X.normKey(leaf.key)),
        title: "Client-supplied price / quantity",
        severity: "low",
        confidence: "low",
        detail: "The client sent " + leaf.key + "=" + JSON.stringify(leaf.value) + " in a mutation. " +
          "Verify the server recomputes money from its own catalog instead of trusting this value.",
        fields: [leaf.key],
        replayable: true,
        ref: { side: "req", where: leaf.where, path: leaf.path, key: leaf.key, value: String(leaf.value) }
      })];
    }

    const echoed = anomalies.some(function (a) { return X.responseEchoes(cap, a.key, a.value); });
    return [make("price-tamper", cap, {
      key: fkey("price-tamper", cap, anomalies.map(function (a) { return X.normKey(a.key) + "=" + a.value; }).sort().join(",")),
      title: "Suspicious price / quantity accepted",
      severity: "high",
      confidence: echoed ? "high" : "medium",
      detail: anomalies.map(function (a) { return a.path + "=" + a.value + " (" + a.why + ")"; }).join("; ") +
        (echoed ? ". Response reflects the tampered value." : ". Server returned 2xx; confirm whether it trusted the client value."),
      fields: anomalies.map(function (a) { return a.key; }),
      replayable: true,
      ref: (function () {
        const a = anomalies[0];
        return { side: "req", where: a.where, path: a.path, key: a.key, value: String(a.value) };
      })()
    })];
  }

  function idor(cap, ctx) {
    const method = String(cap.method || "GET").toUpperCase();
    const path = X.pathOf(cap).toLowerCase();
    const postObject = method === "POST" && /(comment|reply|note|message|attach|upload|rate|review|invite|assign|approve|reject)/.test(path);
    if (["GET", "DELETE", "PUT", "PATCH"].indexOf(method) === -1 && !postObject) return [];
    if (!(cap.status >= 200 && cap.status < 300)) return [];
    if (X.looksBinary(cap)) return [];
    const ref = X.primaryRef(cap);
    if (!ref) return [];
    if (/\/(me|session|profile|login|logout|register|signup)(\/|$)/.test(path)) return [];
    const ct = String(cap.resContentType || "").toLowerCase();
    const apiish = /json|xml|graphql/.test(ct) || /\/api\/|\/rest\/|\/graphql|\/v\d+\//.test(path);
    const nav = cap.reqType === "main_frame";
    if (!apiish && !nav && !postObject) return [];

    if (postObject && !apiish && !nav) {
      return [make("idor-candidate", cap, {
        key: fkey("idor-candidate", cap, "post:" + ref.where + ":" + ref.key),
        title: "Object-targeted POST",
        severity: "medium",
        confidence: "low",
        detail: "A POST carries an object reference in the path/body (" + ref.key + "=" + ref.value + "). " +
          "Check whether the target object belongs to the caller before the action is applied.",
        fields: [ref.key],
        replayable: true,
        ref: ref
      })];
    }

    if (nav && !apiish) {
      return [make("idor-candidate", cap, {
        key: fkey("idor-candidate", cap, "nav:" + ref.where + ":" + ref.key),
        title: "Navigation URL carries an object reference",
        severity: "medium",
        confidence: "low",
        detail: "A server-rendered page was loaded with " + ref.key + "=" + ref.value + " in the request. " +
          "Response bodies for navigations are not visible, so replay this URL as identity B to test for forced browsing / BOLA.",
        fields: [ref.key],
        replayable: true,
        ref: ref
      })];
    }

    const pii = X.hasPII(cap.resBody);
    const strong = ref.score >= 6 || pii;
    return [make("idor-candidate", cap, {
      key: fkey("idor-candidate", cap, ref.where + ":" + ref.key),
      title: pii ? "PII-bearing response behind an object reference"
        : (strong ? "High-confidence object reference" : "Object reference worth replaying"),
      severity: pii ? "high" : (strong ? "medium" : "low"),
      confidence: strong ? "medium" : "low",
      detail: "Request carries object reference " + ref.key + "=" + ref.value + " (" + ref.kind +
        "). " + (pii ? "Response looks like it contains PII. " : "") +
        "Bind an identity and run the differential replay to confirm cross-account access.",
      fields: [ref.key],
      replayable: true,
      ref: ref
    })];
  }

  function enumeration(cap, ctx) {
    const recent = ctx.recent || [];
    if (recent.length < 1) return [];
    const ref = X.primaryRef(cap);
    if (!ref || !ref.value) return [];
    const ep = X.endpointKey(cap);
    const skeleton = String(ref.value).replace(/\d+/g, "#");
    let sameSkeleton = 0;
    let distinct = 0;
    recent.forEach(function (e) {
      if (!e || e.id === cap.id) return;
      if (X.hostOf(e) !== X.hostOf(cap)) return;
      if (X.endpointKey(e) !== ep) return;
      const r = X.primaryRef(e);
      if (!r || r.key !== ref.key) return;
      if (String(r.value) === String(ref.value)) return;
      distinct++;
      if (String(r.value).replace(/\d+/g, "#") === skeleton) sameSkeleton++;
    });
    if (sameSkeleton < 1) return [];
    const lookupish = /^(code|tracking|track|invoice|order|account|acct|user|email|number|no|ref|token|id)$/.test(X.normKey(ref.key));
    return [make("enumeration", cap, {
      key: fkey("enumeration", cap, ref.where + ":" + ref.key),
      title: sameSkeleton >= 2 ? "Enumerated object references on one endpoint" : "Sequential object references on one endpoint",
      severity: lookupish ? (sameSkeleton >= 2 ? "high" : "medium") : "low",
      confidence: "medium",
      detail: sameSkeleton + " prior value(s) for " + ref.key + " on " + ep + " share the pattern " + skeleton +
        " (" + (distinct + 1) + " distinct value(s) seen including this one; current: " + ref.value +
        "). This is classic enumeration traffic; confirm with differential replay.",
      fields: [ref.key],
      replayable: true,
      ref: ref
    })];
  }

  function stateChangeGet(cap, ctx) {
    if (String(cap.method || "").toUpperCase() !== "GET") return [];
    if (!(cap.status >= 200 && cap.status < 400)) return [];
    const path = X.pathOf(cap);
    if (!UNSAFE_VERB.test(path)) return [];
    const u = X.safeUrl(cap.url);
    const hasInput = (u && Array.from(u.searchParams.keys()).length > 0) || !!cap.reqBody;
    if (!hasInput) return [];
    const money = X.moneyAnomalies(cap).length > 0;
    return [make("state-change-get", cap, {
      key: fkey("state-change-get", cap),
      title: "State-changing action over GET",
      severity: money ? "high" : "medium",
      confidence: "medium",
      detail: "A GET request hit a verb that normally mutates state. GETs are cached, prefetched and CSRF-able; the action should be a POST/PUT with CSRF protection and an ownership check.",
      fields: u ? Array.from(u.searchParams.keys()) : [],
      replayable: true,
      ref: X.primaryRef(cap)
    })];
  }

  function repeatAction(cap, ctx) {
    const method = String(cap.method || "").toUpperCase();
    if (!MUTATING[method] && method !== "GET") return [];
    if (method === "GET" && !UNSAFE_VERB.test(X.pathOf(cap))) return [];
    if (!(cap.status >= 200 && cap.status < 300)) return [];
    if (!businessish(cap)) return [];
    const sig = signatureOf(cap);
    if (!sig) return [];
    const h = X.headerMap(cap.reqHeaders);
    if (h["idempotency-key"] || h["x-idempotency-key"] || h["x-request-id"]) return [];

    const ep = X.endpointKey(cap);
    let repeats = 0;
    (ctx.recent || []).forEach(function (e) {
      if (!e || e.id === cap.id) return;
      if (!(e.status >= 200 && e.status < 300)) return;
      if (X.hostOf(e) !== X.hostOf(cap)) return;
      if (X.endpointKey(e) !== ep) return;
      if (signatureOf(e) !== sig) return;
      repeats++;
    });
    if (repeats < 1) return [];

    return [make("repeat-action", cap, {
      key: fkey("repeat-action", cap, sig.slice(0, 160)),
      title: "Repeated business action accepted",
      severity: "medium",
      confidence: "medium",
      detail: "The same " + method + " request with matching business parameters was accepted " + (repeats + 1) +
        " times and carries no idempotency key. Check single-use limits, coupon/balance consumption, and whether the action should be idempotent.",
      replayable: true,
      ref: X.primaryRef(cap)
    })];
  }

  function authNoPassword(cap, ctx) {
    if (String(cap.method || "").toUpperCase() !== "POST") return [];
    if (!(cap.status >= 200 && cap.status < 400)) return [];
    const params = paramsOf(cap);
    const keys = Object.keys(params).map(function (k) {
      return X.normKey(k.replace(/^[qb]:/, "").split(".").pop());
    });
    if (!keys.length) return [];
    const hasId = keys.some(function (k) { return /^(username|user|email|emailaddress|account|accountid|login|phone|userid)$/.test(k); });
    const hasCode = keys.some(function (k) { return /^(code|otp|pin|passcode|token|verificationcode|mfacode|securitycode|onetimecode)$/.test(k); });
    const hasPassword = keys.some(function (k) { return /^(password|passphrase|pwd|secret|currentpassword)$/.test(k); });
    const path = X.pathOf(cap).toLowerCase();
    const authish = /(login|signin|sign-in|auth|session|verify|verification|otp|mfa|2fa|challenge|code)/.test(path) || hasCode;
    if (!authish || !hasId || !hasCode || hasPassword) return [];
    return [make("auth-no-password", cap, {
      key: fkey("auth-no-password", cap),
      title: "Secondary-factor step without a primary credential",
      severity: "high",
      confidence: "medium",
      detail: "This request carries an account identifier and a short code but no password/secret. If it issues a session, the second factor can be used as the only factor.",
      replayable: false
    })];
  }

  function responseLinkHost(cap, ctx) {
    if (!(cap.status >= 200 && cap.status < 400)) return [];
    const body = String(cap.resBody || "");
    if (!body || body.length > 40000) return [];
    const ct = String(cap.resContentType || "").toLowerCase();
    if (ct && !/json|text|html|xml/.test(ct)) return [];
    const urls = body.match(/https?:\/\/[^\s"'<>)\]]+/g) || [];
    if (!urls.length) return [];
    const reqHost = X.hostOf(cap).replace(/:\d+$/, "");
    const foreign = [];
    urls.forEach(function (u) {
      try {
        const h = new URL(u).host.replace(/:\d+$/, "");
        if (h && h !== reqHost && foreign.indexOf(h) === -1) foreign.push(h);
      } catch (e) { /* ignore */ }
    });
    if (!foreign.length) return [];
    const context = (X.pathOf(cap) + " " + (cap.reqBody || "") + " " + body.slice(0, 4000) + " " + urls.join(" ")).toLowerCase();
    if (!/(reset|forgot|password|invite|verification|verify|confirm|magic|signup|register|email|token)/.test(context)) return [];
    return [make("response-link-host", cap, {
      key: fkey("response-link-host", cap, foreign.sort().join(",")),
      title: "Response builds a link on a different host",
      severity: "medium",
      confidence: "low",
      detail: "The response contains absolute URL(s) on " + foreign.join(", ") + " while the request went to " + reqHost +
        ". If that link is emailed for reset/verification, verify the host is not attacker-controlled (Host-header poisoning).",
      replayable: false
    })];
  }

  function clientTrust(cap, ctx) {
    const dom = ctx.dom;
    if (!dom) return [];
    const hits = [];
    (dom.fields || []).forEach(function (f) {
      const s = X.sensitiveScore(f.name);
      if (s >= 2 && (f.type === "hidden" || f.disabled)) hits.push(f.name);
    });
    if (!hits.length) return [];
    return [make("client-trust", cap, {
      key: fkey("client-trust", cap, hits.sort().join(",")),
      title: "Sensitive value lives in a hidden/disabled control",
      severity: "medium",
      confidence: "low",
      detail: "The page carries " + hits.join(", ") + " in hidden or disabled form controls. " +
        "Client-side controls are not an authorization boundary; check the matching request server-side.",
      fields: hits,
      replayable: false
    })];
  }

  function workflow(cap, ctx) {
    if (String(cap.method || "").toUpperCase() !== "POST") return [];
    if (!(cap.status >= 200 && cap.status < 300)) return [];
    const path = X.pathOf(cap);
    if (!FINAL_PATTERNS.test(path)) return [];
    const seq = ctx.tabSeq || [];
    const prior = seq.slice(-20);
    const hasPrereq = prior.some(function (e) { return PREREQ_PATTERNS.test(e); });
    if (hasPrereq) return [];
    return [make("workflow-skip", cap, {
      key: fkey("workflow-skip", cap),
      title: "Final step called without the usual prerequisite",
      severity: "medium",
      confidence: "low",
      detail: "This session reached " + path + " without an earlier cart/draft/create/validate step. " +
        "Try replaying this call on a fresh session to test for a workflow bypass.",
      replayable: false
    })];
  }

  function raceWindow(cap, ctx) {
    if (String(cap.method || "").toUpperCase() !== "POST") return [];
    if (!(cap.status >= 200 && cap.status < 300)) return [];
    const path = X.pathOf(cap).toLowerCase();
    const sensitive = /coupon|redeem|claim|transfer|withdraw|inventory|stock|reserve|book|vote|like|follow|gift|refund|reward|order|checkout|pay|purchase|bid|auction/i.test(path);
    const valueish = X.moneyLeaves(cap).length > 0 || X.sensitiveWrites(cap).length > 0;
    if (!sensitive && !valueish) return [];
    const h = X.headerMap(cap.reqHeaders);
    if (h["idempotency-key"] || h["x-idempotency-key"] || h["x-request-id"]) return [];
    const body = X.bodyOf(cap);
    if (body && body.type === "json" && body.value && typeof body.value === "object") {
      const keys = Object.keys(body.value).map(X.normKey);
      if (keys.indexOf("idempotencykey") !== -1 || keys.indexOf("requestid") !== -1) return [];
    }
    return [make("race-window", cap, {
      key: fkey("race-window", cap),
      title: "State-changing call with no idempotency key",
      severity: "low",
      confidence: "low",
      detail: "This endpoint mutates value-bearing state and carries no idempotency key. " +
        "Fire several copies in parallel from two identities to test for double-spend / reuse.",
      replayable: false
    })];
  }

  function apiDocs(cap, ctx) {
    if (String(cap.method || "").toUpperCase() !== "GET") return [];
    if (!(cap.status >= 200 && cap.status < 300)) return [];
    const path = X.pathOf(cap).toLowerCase();
    if (!/(^|\/)(swagger|openapi|api-docs|swagger-ui|redoc)(\.json|\.yaml|\.yml|\/|$)/.test(path)) return [];
    return [make("api-docs-exposed", cap, {
      key: fkey("api-docs-exposed", cap),
      title: "API documentation exposed",
      severity: "low",
      confidence: "high",
      detail: "A Swagger/OpenAPI/Redoc document is reachable. Use it to enumerate business operations and replay them through the proxy.",
      replayable: false
    })];
  }

  function passive(cap, ctx) {
    const out = [];
    const h = X.headerMap(cap.resHeaders);
    const path = X.pathOf(cap).toLowerCase();
    const apiish = /\/api\/|\/rest\/|\/graphql/.test(path) || /json|graphql/.test(String(cap.resContentType || "").toLowerCase());

    if (h["access-control-allow-origin"] === "*" && apiish) {
      const cred = String(h["access-control-allow-credentials"] || "").toLowerCase() === "true";
      out.push(make("cors-wildcard", cap, {
        key: fkey("cors-wildcard", cap),
        title: "Permissive CORS policy",
        severity: cred ? "high" : "medium",
        confidence: "high",
        detail: "Access-Control-Allow-Origin: *" + (cred ? " together with Allow-Credentials: true (invalid and dangerous)." : ".") ,
        replayable: false
      }));
    }

    if (MUTATING[String(cap.method || "").toUpperCase()] && (apiish || cap.reqType === "main_frame")) {
      const reqH = X.headerMap(cap.reqHeaders);
      const hasHeader = reqH["x-csrf-token"] || reqH["x-xsrf-token"] || reqH["csrf-token"];
      let hasBody = false;
      const body = X.bodyOf(cap);
      if (body && body.value && typeof body.value === "object") {
        Object.keys(body.value).forEach(function (k) { if (/csrf|xsrf/i.test(k)) hasBody = true; });
      }
      if (!hasHeader && !hasBody) {
        out.push(make("csrf-weak", cap, {
          key: fkey("csrf-weak", cap),
          title: "State-changing request with no visible CSRF token",
          severity: "low",
          confidence: "low",
          detail: "No CSRF header or body token was observed. Confirm whether the server relies on SameSite cookies alone.",
          replayable: false
        }));
      }
    }

    if (cap.status >= 500 && /traceback|stack trace|exception|sqlstate|syntax error|at\s+\w+\s+\(|node_modules|werkzeug|django|rails/i.test(String(cap.resBody || ""))) {
      out.push(make("verbose-error", cap, {
        key: fkey("verbose-error", cap),
        title: "Verbose server error",
        severity: "low",
        confidence: "medium",
        detail: "A 5xx response appears to leak stack/internal error detail.",
        replayable: false
      }));
    }

    if (/graphql/.test(path) && /__schema|__type/.test(String(cap.resBody || ""))) {
      out.push(make("graphql-introspection", cap, {
        key: fkey("graphql-introspection", cap),
        title: "GraphQL introspection enabled",
        severity: "low",
        confidence: "high",
        detail: "The response contains __schema/__type data. Map mutations before testing logic flaws.",
        replayable: false
      }));
    }
    return out;
  }

  // ---- entry point --------------------------------------------------------
  const RULES = [
    { id: "mass-assign", run: massAssign },
    { id: "price-tamper", run: priceTamper },
    { id: "idor-candidate", run: idor },
    { id: "enumeration", run: enumeration },
    { id: "state-change-get", run: stateChangeGet },
    { id: "repeat-action", run: repeatAction },
    { id: "auth-no-password", run: authNoPassword },
    { id: "response-link-host", run: responseLinkHost },
    { id: "api-docs-exposed", run: apiDocs },
    { id: "client-trust", run: clientTrust },
    { id: "workflow-skip", run: workflow },
    { id: "race-window", run: raceWindow },
    { id: "passive", run: passive }
  ];

  function runAll(cap, ctx) {
    if (skip(cap)) return [];
    ctx = ctx || {};
    ctx.config = ctx.config || {};
    const out = [];
    for (let i = 0; i < RULES.length; i++) {
      try {
        const got = RULES[i].run(cap, ctx) || [];
        for (let j = 0; j < got.length; j++) out.push(got[j]);
      } catch (e) {
        // a broken rule must never take down capture
        if (typeof console !== "undefined") console.warn("[LogicProxy] rule failed", RULES[i].id, e);
      }
    }
    return out;
  }

  // ---- cookie hygiene -----------------------------------------------------
  function checkCookies(cookies, url) {
    const out = [];
    let host = "";
    try { host = new URL(url).host; } catch (e) { /* ignore */ }
    const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
    (cookies || []).forEach(function (c) {
      const sessionish = /sess|auth|token|jwt|sid|login/i.test(c.name);
      if (!sessionish) return;
      if (!c.httpOnly) {
        out.push({
          rule: "cookie-no-httponly", severity: "high", confidence: "high",
          title: "Session cookie readable by JavaScript",
          detail: c.name + " on " + c.domain + " is missing HttpOnly.",
          value: c.name
        });
      }
      if (!c.secure && !local) {
        out.push({
          rule: "cookie-no-secure", severity: "medium", confidence: "high",
          title: "Session cookie sent over plain HTTP",
          detail: c.name + " on " + c.domain + " is missing Secure.",
          value: c.name
        });
      }
      if ((c.sameSite === "no_restriction" || c.sameSite === "none") && !c.secure) {
        out.push({
          rule: "cookie-samesite-none", severity: "medium", confidence: "high",
          title: "SameSite=None without Secure",
          detail: c.name + " on " + c.domain + " uses SameSite=None without Secure.",
          value: c.name
        });
      }
    });
    return out;
  }

  function runOne(ruleId, cap, ctx) {
    if (skip(cap)) return [];
    ctx = ctx || {};
    ctx.config = ctx.config || {};
    const rule = RULES.find(function (r) { return r.id === ruleId; });
    if (!rule) return [];
    try { return rule.run(cap, ctx) || []; } catch (e) { return []; }
  }

  LH.Rules = {
    runAll: runAll,
    runOne: runOne,
    checkCookies: checkCookies,
    FINAL_PATTERNS: FINAL_PATTERNS,
    PREREQ_PATTERNS: PREREQ_PATTERNS
  };
})();
