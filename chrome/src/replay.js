/* LogicProxy - differential replay primitives.
 * Replay happens *inside the authenticated tab* so cookies, SameSite and
 * origin behave natively. The service worker only orchestrates.
 */
(function () {
  "use strict";
  const LH = (globalThis.LH = globalThis.LH || {});
  const X = LH.Extract;

  const FORBIDDEN = {
    cookie: 1, host: 1, "content-length": 1, origin: 1, referer: 1,
    connection: 1, "keep-alive": 1, "proxy-authorization": 1, te: 1,
    trailer: 1, "transfer-encoding": 1, upgrade: 1, "user-agent": 1
  };

  function headersFrom(cap) {
    const out = {};
    (cap.reqHeaders || []).forEach(function (h) {
      if (!Array.isArray(h)) return;
      const k = String(h[0]).toLowerCase();
      if (FORBIDDEN[k]) return;
      if (/^sec-/.test(k) || /^proxy-/.test(k)) return;
      out[h[0]] = h[1];
    });
    return out;
  }

  function specOf(cap) {
    const headers = headersFrom(cap);
    if (cap.reqContentType && !Object.keys(headers).some(function (k) { return k.toLowerCase() === "content-type"; })) {
      headers["content-type"] = cap.reqContentType;
    }
    const method = String(cap.method || "GET").toUpperCase();
    return {
      url: cap.url,
      method: method,
      headers: headers,
      body: (method === "GET" || method === "HEAD") ? null : (cap.reqBody || null)
    };
  }

  function applyRef(cap, ref, value) {
    const u = X.safeUrl(cap.url);
    let body = cap.reqBody || null;
    const headers = headersFrom(cap);
    if (cap.reqContentType && !Object.keys(headers).some(function (k) { return k.toLowerCase() === "content-type"; })) {
      headers["content-type"] = cap.reqContentType;
    }
    if (ref.where === "url-path") {
      const segs = u.pathname.split("/");
      segs[ref.index] = encodeURIComponent(String(value));
      u.pathname = segs.join("/");
    } else if (ref.where === "url-query") {
      u.searchParams.set(ref.key, String(value));
    } else if (ref.where === "body-json") {
      const parsed = X.parseBody(cap.reqBody, cap.reqContentType);
      const obj = parsed && parsed.value && typeof parsed.value === "object" ? parsed.value : {};
      X.setPath(obj, ref.path, castLike(X.getPath(obj, ref.path), value));
      body = JSON.stringify(obj);
    } else if (ref.where === "body-form") {
      const params = new URLSearchParams(cap.reqBody || "");
      params.set(ref.key, String(value));
      body = params.toString();
    }
    return {
      url: u.href,
      method: String(cap.method || "GET").toUpperCase(),
      headers: headers,
      body: body
    };
  }

  function castLike(original, value) {
    if (typeof original === "number") {
      const n = Number(value);
      return isNaN(n) ? value : n;
    }
    if (typeof original === "boolean") return value === true || value === "true";
    return value;
  }

  // Runs in the page. Must be fully self-contained: it is serialized.
  function pageFetch(spec) {
    const init = {
      method: spec.method,
      headers: spec.headers,
      credentials: spec.credentials || "include",
      redirect: "follow",
      cache: "no-store"
    };
    if (spec.method !== "GET" && spec.method !== "HEAD" && spec.body != null) init.body = spec.body;
    return fetch(spec.url, init).then(function (r) {
      return r.text().then(function (text) {
        return {
          ok: true,
          status: r.status,
          statusText: r.statusText,
          finalUrl: r.url,
          headers: Array.from(r.headers.entries()),
          body: text.slice(0, 200000)
        };
      }).catch(function () {
        return { ok: true, status: r.status, finalUrl: r.url, headers: [], body: "" };
      });
    }).catch(function (e) {
      return { ok: false, status: 0, error: String(e && e.message ? e.message : e) };
    });
  }

  function execInTab(tabId, spec) {
    return new Promise(function (resolve, reject) {
      if (!chrome.scripting || !chrome.scripting.executeScript) {
        return reject(new Error("chrome.scripting is unavailable"));
      }
      chrome.scripting.executeScript({
        target: { tabId: tabId },
        world: "MAIN",
        func: pageFetch,
        args: [spec]
      }, function (res) {
        const err = chrome.runtime.lastError;
        if (err) return reject(new Error(err.message));
        resolve(res && res[0] ? res[0].result : null);
      });
    });
  }

  const AUTH_HEADER_RE = /^(authorization|cookie|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token)$/i;

  function anonize(spec) {
    const headers = {};
    Object.keys(spec.headers || {}).forEach(function (k) {
      if (AUTH_HEADER_RE.test(k)) return;
      headers[k] = spec.headers[k];
    });
    return Object.assign({}, spec, { headers: headers, credentials: "omit" });
  }

  function execInBackground(spec) {
    const init = {
      method: spec.method,
      headers: spec.headers || {},
      credentials: spec.credentials || "omit",
      redirect: "follow",
      cache: "no-store"
    };
    if (spec.method !== "GET" && spec.method !== "HEAD" && spec.body != null) init.body = spec.body;
    return fetch(spec.url, init).then(function (r) {
      return r.text().then(function (text) {
        return {
          ok: true,
          status: r.status,
          statusText: r.statusText,
          finalUrl: r.url,
          headers: Array.from(r.headers.entries()),
          body: text.slice(0, 200000)
        };
      }).catch(function () {
        return { ok: true, status: r.status, finalUrl: r.url, headers: [], body: "" };
      });
    }).catch(function (e) {
      return { ok: false, status: 0, error: String(e && e.message ? e.message : e) };
    });
  }

  // ---- comparison ---------------------------------------------------------
  function scalarSet(body) {
    const parsed = (function () {
      try { return { json: JSON.parse(body) }; } catch (e) { return null; }
    })();
    if (parsed) {
      const leaves = X.flatten(parsed.json);
      const set = new Set();
      leaves.forEach(function (l) {
        const v = String(l.value);
        if (v.length > 160) return;
        const key = String(l.path).split(".").pop().replace(/\[\d+\]/g, "").toLowerCase();
        if (/^(timestamp|time|date|createdat|updatedat|requestid|traceid|nonce|server|elapsed|duration|expires|exp|iat)$/.test(key)) return;
        if (/^\d{4}-\d{2}-\d{2}t/i.test(v)) return;
        set.add(l.path + "=" + typeof l.value + ":" + v);
      });
      return { kind: "json", set: set, size: leaves.length };
    }
    const tokens = String(body || "").toLowerCase().match(/[a-z0-9_.@:-]{3,}/g) || [];
    return { kind: "text", set: new Set(tokens), size: tokens.length };
  }

  function similarity(a, b) {
    if (!a || !b) return 0;
    const A = scalarSet(a);
    const B = scalarSet(b);
    if (!A.set.size || !B.set.size) return 0;
    let inter = 0;
    A.set.forEach(function (v) { if (B.set.has(v)) inter++; });
    const union = A.set.size + B.set.size - inter;
    return union ? inter / union : 0;
  }

  function is2xx(status) { return status >= 200 && status < 300; }

  function rowsOf(r) {
    return Object.keys(r).map(function (label) {
      const x = r[label] || {};
      return {
        label: label,
        status: x.status,
        bytes: x.body ? x.body.length : 0,
        ok: !!x.ok,
        error: x.error || null
      };
    });
  }

  function verdictRank(v) {
    switch (v) {
      case "confirmed": return 6;
      case "possible-leak": return 5;
      case "public-resource": return 4;
      case "protected": return 3;
      case "inconclusive": return 2;
      default: return 1;
    }
  }

  function mergeVerdicts(first, second, allResults) {
    const best = verdictRank(first.verdict) >= verdictRank(second.verdict) ? first : second;
    const notes = [];
    [first.note, second.note].forEach(function (n) {
      if (n && notes.indexOf(n) === -1) notes.push(n);
    });
    return {
      verdict: best.verdict,
      confidence: best.confidence,
      note: notes.join(" "),
      sim: Object.assign({}, second.sim || {}, first.sim || {}),
      rows: rowsOf(allResults),
      mode: best.mode,
      baselineLabel: best.baselineLabel,
      testLabel: best.testLabel,
      combined: true
    };
  }

  function diff(r) {
    const aA = r["A→A"], bB = r["B→B"], bA = r["B→A"], aB = r["A→B"];
    const sim = {};
    sim.BA_vs_AA = bA && aA ? similarity(bA.body, aA.body) : 0;
    sim.BA_vs_BB = bA && bB ? similarity(bA.body, bB.body) : 0;
    sim.AB_vs_BB = aB && bB ? similarity(aB.body, bB.body) : 0;

    let verdict = "inconclusive";
    let confidence = "low";
    let note = "";

    const anonLabel = r["ANON→A"] ? "ANON→A" : (r["ANON→B"] ? "ANON→B" : null);

    // With both sessions bound we now also run an unauthenticated control.
    // Evaluate that and the cross-account comparison independently, then keep
    // the stronger verdict.
    if (anonLabel && (bA || aB)) {
      const anonResults = {};
      if (aA) anonResults["A→A"] = aA;
      if (bB) anonResults["B→B"] = bB;
      anonResults[anonLabel] = r[anonLabel];
      const crossResults = {};
      if (aA) crossResults["A→A"] = aA;
      if (bB) crossResults["B→B"] = bB;
      if (bA) crossResults["B→A"] = bA;
      if (aB) crossResults["A→B"] = aB;
      return mergeVerdicts(diff(anonResults), diff(crossResults), r);
    }

    if (anonLabel) {
      const baselineLabel = anonLabel === "ANON→A" ? "A→A" : "B→B";
      const base = r[baselineLabel];
      const test = r[anonLabel];
      const simA = {};
      simA.ANON_vs_BASE = test && base ? similarity(test.body, base.body) : 0;

      if (!base || !test) {
        verdict = "error";
        note = "The " + baselineLabel + " baseline or the unauthenticated variant did not return a result.";
      } else if (!base.ok || !test.ok) {
        verdict = "error";
        note = "Replay failed at the network layer: " + ((test.error) || (base.error) || "unknown");
      } else if (!is2xx(base.status)) {
        verdict = "inconclusive";
        note = "The authenticated baseline (" + baselineLabel + ") returned " + base.status + "; no healthy control.";
      } else if (test.status === 401 || test.status === 403 || test.status === 404) {
        verdict = "protected";
        confidence = "high";
        note = "The unauthenticated request was denied (" + test.status + "). Authorization looks enforced here.";
      } else if (is2xx(test.status) && /<html/i.test(String(test.body || "")) && /sign\s?in|log\s?in|unauthorized|access denied/i.test(String(test.body || ""))) {
        verdict = "error";
        note = "The unauthenticated request got a login/denied page, not the object.";
      } else if (is2xx(test.status) && simA.ANON_vs_BASE >= 0.75) {
        verdict = "confirmed";
        confidence = simA.ANON_vs_BASE >= 0.9 ? "high" : "medium";
        note = "An unauthenticated request received a 2xx response that is " +
          Math.round(simA.ANON_vs_BASE * 100) + "% identical to the authenticated baseline. This is a likely unauthenticated object access.";
      } else if (is2xx(test.status) && X.hasPII(test.body)) {
        verdict = "possible-leak";
        confidence = "low";
        note = "The unauthenticated request got a 2xx response with PII, but it differs from the authenticated view. Inspect it manually.";
      } else if (is2xx(test.status)) {
        verdict = "inconclusive";
        note = "The unauthenticated request got " + test.status + " but does not clearly match the baseline.";
      } else {
        verdict = "inconclusive";
        note = "The unauthenticated request returned " + test.status + ".";
      }

      return {
        verdict: verdict,
        confidence: confidence,
        note: note,
        sim: simA,
        rows: rowsOf(r),
        mode: "anon",
        baselineLabel: baselineLabel,
        testLabel: anonLabel
      };
    }

    if (bA && !bB && !aB) {
      const simC = { CROSS_vs_BASE: bA && aA ? similarity(bA.body, aA.body) : 0 };
      let cv = "inconclusive";
      let cc = "low";
      let cn = "";
      if (!aA || !bA) {
        cv = "error";
        cn = "The baseline or B variant did not return a result.";
      } else if (!aA.ok || !bA.ok) {
        cv = "error";
        cn = "Replay failed at the network layer: " + (bA.error || aA.error || "unknown");
      } else if (!is2xx(aA.status)) {
        cv = "inconclusive";
        cn = "The baseline (A→A) returned " + aA.status + ".";
      } else if (bA.status === 401 || bA.status === 403 || bA.status === 404) {
        cv = "protected";
        cc = "high";
        cn = "Identity B was denied (" + bA.status + "). Authorization or a session boundary looks enforced.";
      } else if (is2xx(bA.status) && /<html/i.test(String(bA.body || "")) && /sign\s?in|log\s?in|unauthorized|access denied/i.test(String(bA.body || ""))) {
        cv = "error";
        cn = "Identity B received a login/denied page.";
      } else if (is2xx(bA.status) && simC.CROSS_vs_BASE >= 0.75) {
        cv = "possible-leak";
        cc = "low";
        cn = "Identity B got a 2xx response " + Math.round(simC.CROSS_vs_BASE * 100) +
          "% similar to A. There is no B control because no object reference was selected; this may be a shared authenticated endpoint. Verify manually.";
      } else if (is2xx(bA.status) && X.hasPII(bA.body)) {
        cv = "possible-leak";
        cc = "low";
        cn = "Identity B got a 2xx response containing PII, but it differs from A's response.";
      } else if (is2xx(bA.status)) {
        cv = "inconclusive";
        cn = "Identity B got " + bA.status + " but the response does not clearly match A's.";
      } else {
        cv = "inconclusive";
        cn = "Identity B returned " + bA.status + ".";
      }
      return { verdict: cv, confidence: cc, note: cn, sim: simC, rows: rowsOf(r), mode: "cross" };
    }

    if (aB && bB && !bA) {
      const simR = { AB_vs_BB: similarity(aB.body, bB.body) };
      let rv = "inconclusive";
      let rc = "low";
      let rn = "";
      if (!aB || !bB) {
        rv = "error";
        rn = "The A→B variant or the B baseline did not return a result.";
      } else if (!aB.ok || !bB.ok) {
        rv = "error";
        rn = "Replay failed at the network layer: " + (aB.error || bB.error || "unknown");
      } else if (!is2xx(bB.status)) {
        rv = "inconclusive";
        rn = "The B baseline (B→B) returned " + bB.status + ".";
      } else if (aB.status === 401 || aB.status === 403 || aB.status === 404) {
        rv = "protected";
        rc = "high";
        rn = "Identity A was denied (" + aB.status + ") when requesting B's object.";
      } else if (is2xx(aB.status) && /<html/i.test(String(aB.body || "")) && /sign\s?in|log\s?in|unauthorized|access denied/i.test(String(aB.body || ""))) {
        rv = "error";
        rn = "Identity A received a login/denied page.";
      } else if (is2xx(aB.status) && simR.AB_vs_BB >= 0.75) {
        rv = "confirmed";
        rc = simR.AB_vs_BB >= 0.9 ? "high" : "medium";
        rn = "Identity A received B's object: the response is " + Math.round(simR.AB_vs_BB * 100) +
          "% identical to B's own object. This is a likely BOLA/IDOR.";
      } else if (is2xx(aB.status) && X.hasPII(aB.body)) {
        rv = "possible-leak";
        rc = "low";
        rn = "Identity A got a 2xx response containing PII when requesting B's object. Inspect manually.";
      } else if (is2xx(aB.status)) {
        rv = "inconclusive";
        rn = "Identity A got " + aB.status + " but the response does not clearly match B's object.";
      } else {
        rv = "inconclusive";
        rn = "Identity A received " + aB.status + ".";
      }
      return { verdict: rv, confidence: rc, note: rn, sim: simR, rows: rowsOf(r), mode: "cross", reverse: true };
    }

    if (!aA || !bB || !bA) {
      verdict = "error";
      note = "One or more variants did not return a result. Check that both identity tabs are still logged in.";
    } else if (!aA.ok || !bA.ok) {
      verdict = "error";
      note = "Replay request failed at the network/CORS layer: " + ((bA && bA.error) || (aA && aA.error) || "unknown");
    } else if (!is2xx(aA.status)) {
      verdict = "inconclusive";
      note = "The baseline request (A→A) returned " + aA.status + "; there is no healthy control to compare against.";
    } else if (bA.status === 401 || bA.status === 403 || bA.status === 404) {
      verdict = "protected";
      confidence = "high";
      note = "Identity B was denied (" + bA.status + ") when requesting A's object. Authorization looks enforced here.";
    } else if (is2xx(bA.status) && /<html/i.test(String(bA.body || "")) && /sign\s?in|log\s?in|unauthorized|access denied/i.test(String(bA.body || ""))) {
      verdict = "error";
      note = "Identity B received what looks like a login or access-denied page. Re-login in the B tab and retry.";
    } else if (is2xx(bA.status) && sim.BA_vs_AA >= 0.75 && sim.BA_vs_BB < 0.75) {
      verdict = "confirmed";
      confidence = sim.BA_vs_AA >= 0.9 ? "high" : "medium";
      note = "Identity B received a 2xx response that is " + Math.round(sim.BA_vs_AA * 100) +
        "% identical to A's own object, and only " + Math.round(sim.BA_vs_BB * 100) +
        "% similar to B's own object. This is a likely BOLA/IDOR.";
    } else if (is2xx(bA.status) && sim.BA_vs_AA >= 0.75 && sim.BA_vs_BB >= 0.75) {
      verdict = "public-resource";
      note = "B received the same representation it already has. The object is likely public/shared rather than access-controlled.";
    } else if (is2xx(bA.status) && X.hasPII(bA.body)) {
      verdict = "possible-leak";
      confidence = "low";
      note = "B got a 2xx response containing PII, but the payload differs from A's own view. Inspect manually; it may be a different object or a filtered representation.";
    } else if (is2xx(bA.status)) {
      verdict = "inconclusive";
      note = "B got " + bA.status + " but the response does not clearly match A's object. Inspect the bodies below.";
    } else {
      verdict = "inconclusive";
      note = "B received " + bA.status + ". Inspect the bodies.";
    }

    return { verdict: verdict, confidence: confidence, note: note, sim: sim, rows: rowsOf(r), mode: "differential" };
  }

  function variantSpec(cap, ref, value) {
    return ref ? applyRef(cap, ref, value) : specOf(cap);
  }

  function buildVariants(cap, ref, bValue, opts) {
    opts = opts || {};
    const baseRole = opts.baseRole === "B" ? "B" : "A";
    const aAnon = !!opts.aAnon;
    const bAnon = !!opts.bAnon;
    const both = !aAnon && !bAnon;
    const hasAValue = opts.aValue != null && String(opts.aValue) !== "";
    const aValue = baseRole === "B"
      ? (hasAValue ? opts.aValue : null)
      : (ref ? ref.value : null);
    const bOwn = baseRole === "B"
      ? (ref ? ref.value : null)
      : bValue;
    const plan = [];

    // Every available identity runs, and an unauthenticated variant always
    // runs as an additional control. Captures from either bound tab use that
    // tab as the baseline, so A and B both get populated for either source.
    if (ref) {
      if (!aAnon && baseRole === "B" && aValue == null) {
        plan.push({ label: "B→B", identity: "B", value: bOwn });
        if (both) plan.push({ label: "A→B", identity: "A", value: bOwn });
        plan.push({ label: "ANON→B", identity: "anon", value: bOwn });
      } else if (!aAnon) {
        plan.push({ label: "A→A", identity: "A", value: aValue });
        if (both) {
          plan.push({ label: "B→B", identity: "B", value: bOwn });
          plan.push({ label: "B→A", identity: "B", value: aValue });
          plan.push({ label: "A→B", identity: "A", value: bOwn });
        }
        plan.push({ label: baseRole === "B" ? "ANON→B" : "ANON→A", identity: "anon",
          value: baseRole === "B" ? bOwn : aValue });
      } else if (!bAnon) {
        plan.push({ label: "B→B", identity: "B", value: bOwn });
        plan.push({ label: "ANON→B", identity: "anon", value: bOwn });
      }
    } else if (!aAnon) {
      if (both && baseRole === "B") {
        plan.push({ label: "B→B", identity: "B" });
        plan.push({ label: "A→B", identity: "A" });
        plan.push({ label: "ANON→B", identity: "anon" });
      } else {
        plan.push({ label: "A→A", identity: "A" });
        if (both) plan.push({ label: "B→A", identity: "B" });
        plan.push({ label: "ANON→A", identity: "anon" });
      }
    } else if (!bAnon) {
      plan.push({ label: "B→B", identity: "B" });
      plan.push({ label: "ANON→B", identity: "anon" });
    }

    return plan.map(function (p) {
      const spec = variantSpec(cap, ref, p.value);
      return {
        label: p.label,
        identity: p.identity,
        spec: p.identity === "anon" ? anonize(spec) : spec
      };
    });
  }

  LH.Replay = {
    spec: specOf,
    anonize: anonize,
    applyRef: applyRef,
    buildVariants: buildVariants,
    execInTab: execInTab,
    execInBackground: execInBackground,
    diff: diff,
    similarity: similarity
  };
})();
