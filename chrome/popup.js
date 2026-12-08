/* LogicProxy - toolbar popup: bind the current tab as identity A or B. */
(function () {
  "use strict";
  const $ = function (s) { return document.querySelector(s); };
  let tab = null;
  let pins = [];
  let idents = { A: null, B: null };
  let config = {};

  function hostOf(url) {
    try { return new URL(url).host; } catch (e) { return ""; }
  }

  function send(msg) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage(msg, function (res) {
          void chrome.runtime.lastError;
          resolve(res || { ok: false, error: "no response" });
        });
      } catch (e) {
        resolve({ ok: false, error: String(e) });
      }
    });
  }

  function renderIdents(ids) {
    if (ids) idents = ids;
    const box = $("#idents");
    box.textContent = "";
    ["A", "B"].forEach(function (role) {
      const id = idents && idents[role];
      const div = document.createElement("div");
      div.className = "ident";
      const b = document.createElement("b");
      b.textContent = role + ": ";
      div.appendChild(b);
      const sp = document.createElement("span");
      if (!id) sp.textContent = role === "B" ? "not bound (diff uses unauth)" : "not bound";
      else if (id.anon) sp.textContent = "unauthenticated";
      else sp.textContent = (id.host || hostOf(id.url)) + (id.incognito ? " (incognito)" : "");
      div.appendChild(sp);
      box.appendChild(div);
    });
    renderAnon();
  }

  function renderAnon() {
    ["A", "B"].forEach(function (role) {
      const b = $("#anon-" + role.toLowerCase());
      if (!b) return;
      const on = !!(idents && idents[role] && idents[role].anon);
      b.textContent = role + (on ? ": unauth ✓" : ": unauth");
      b.className = on ? "primary" : "";
    });
  }

  function renderPin() {
    const on = !!(tab && pins.some(function (p) { return p.tabId === tab.id; }));
    const btn = $("#pin");
    btn.textContent = on ? "Unpin capture from this tab" : "Pin capture to this tab";
    btn.className = on ? "primary" : "";
    renderControls();
  }

  function renderOverlay() {
    const btn = $("#overlay");
    if (!btn) return;
    const on = config.overlay !== false;
    btn.textContent = "Overlay: " + (on ? "on" : "off");
    btn.className = on ? "primary" : "";
  }

  function renderControls() {
    const paused = !!(config && config.capturePaused);
    const n = (pins || []).length;
    const scoped = ((config && config.allowHosts) || []).length > 0;
    const on = !!(tab && pins.some(function (p) { return p.tabId === tab.id; }));
    let state;
    if (!scoped) state = "off · no hosts in allowlist";
    else if (paused) state = n ? "paused · " + n + " pinned tab" + (n > 1 ? "s" : "") : "stopped";
    else state = n ? "running · " + n + " pinned tab" + (n > 1 ? "s" : "") : "running · all in-scope tabs";
    if (n && !on) state += " · this tab not captured";
    $("#cap-state").textContent = "capture: " + state;
    $("#cap-state").className = "status " + ((paused || !scoped) ? "warn" : "ok");
    const canStart = !!(tab && /^https?:/i.test(String(tab.url || "")));
    $("#cap-start").disabled = !canStart || (!paused && on);
    $("#cap-pause").disabled = paused;
    $("#cap-stop").disabled = paused && n === 0;
  }

  function bind(role) {
    if (!tab) return;
    if (/^(?:chrome|moz)-extension:/.test(String(tab.url || ""))) {
      $("#status").textContent = "This is the LogicProxy panel, not the target site.";
      $("#status").className = "status warn";
      return;
    }
    send({ type: "LH_BIND_IDENTITY", role: role, tab: { id: tab.id, url: tab.url, title: tab.title, incognito: !!tab.incognito } }).then(function (res) {
      if (res.ok) {
        $("#status").textContent = "Bound current tab as identity " + role + ".";
        $("#status").className = "status ok";
        renderIdents(res.identities);
      } else {
        $("#status").textContent = res.error || "Bind failed.";
        $("#status").className = "status bad";
      }
    });
  }

  function anon(role) {
    send({ type: "LH_SET_ANON", role: role }).then(function (res) {
      if (res.ok) {
        renderIdents(res.identities);
        $("#status").textContent = "Identity " + role + " toggled to unauthenticated/cleared.";
        $("#status").className = "status ok";
      } else {
        $("#status").textContent = res.error || "Could not update identity.";
        $("#status").className = "status bad";
      }
    });
  }

  function control(action) {
    const payload = { type: "LH_CAPTURE_CONTROL", action: action };
    if (action === "start" && tab) {
      payload.tab = { id: tab.id, url: tab.url, title: tab.title, incognito: !!tab.incognito };
    }
    send(payload).then(function (res) {
      if (res.ok) {
        config = res.config || config;
        pins = res.pins || pins;
        renderControls();
        renderPin();
        $("#status").textContent = action === "start" ? "Capture started."
          : action === "pause" ? "Capture paused." : "Capture stopped; pins cleared.";
        $("#status").className = "status " + (action === "pause" || action === "stop" ? "warn" : "ok");
      } else {
        $("#status").textContent = res.error || "Capture control failed.";
        $("#status").className = "status bad";
      }
    });
  }

  renderControls();
  renderOverlay();

  chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
    tab = tabs && tabs[0] ? tabs[0] : null;
    if (!tab) return;
    $("#site-url").textContent = tab.url || "";
    $("#site-host").textContent = hostOf(tab.url) + (tab.incognito ? "  · incognito" : "");
    renderControls();
    if (tab.incognito) {
      $("#status").textContent = "Incognito window: good for identity B.";
      $("#status").className = "status ok";
    }
    send({ type: "LH_GET_STATUS" }).then(function (res) {
      if (res && res.ok) {
        renderIdents(res.identities);
        pins = res.pins || [];
        config = res.config || {};
        renderPin();
        renderControls();
        renderOverlay();
        const host = hostOf(tab.url);
        const hostForMatch = host.replace(/:\d+$/, "");
        const allowed = (res.config.allowHosts || []).some(function (h) {
          h = String(h).trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "");
          if (h.indexOf("*.") === 0) h = h.slice(2);
          return h && (hostForMatch === h || hostForMatch.endsWith("." + h));
        });
        if (!allowed) {
          $("#status").textContent = "Capture is off for " + host +
            " — pin this tab (adds the host) or add it in the panel's Settings.";
          $("#status").className = "status warn";
        } else if (!res.config.activeReplay) {
          $("#status").textContent = "Active replay is off — enable it in Settings.";
          $("#status").className = "status warn";
        }
      }
    });
  });

  $("#cap-start").addEventListener("click", function () { control("start"); });
  $("#cap-pause").addEventListener("click", function () { control("pause"); });
  $("#cap-stop").addEventListener("click", function () { control("stop"); });
  $("#bind-a").addEventListener("click", function () { bind("A"); });
  $("#bind-b").addEventListener("click", function () { bind("B"); });
  $("#anon-a").addEventListener("click", function () { anon("A"); });
  $("#anon-b").addEventListener("click", function () { anon("B"); });
  $("#pin").addEventListener("click", function () {
    if (!tab) return;
    send({
      type: "LH_TOGGLE_PIN",
      tab: { id: tab.id, url: tab.url, title: tab.title, incognito: !!tab.incognito }
    }).then(function (res) {
      if (res.ok) {
        pins = res.pins || [];
        config = res.config || config;
        renderPin();
        renderControls();
        $("#status").textContent = pins.length
          ? "Capture pinned to " + pins.length + " tab(s); this host is in scope."
          : "Capture is back to all in-scope tabs.";
        $("#status").className = "status ok";
      } else {
        $("#status").textContent = res.error || "Could not update pin.";
        $("#status").className = "status bad";
      }
    });
  });
  $("#overlay").addEventListener("click", function () {
    const next = !(config.overlay !== false);
    send({
      type: "LH_OVERLAY_SET",
      enabled: next,
      tabId: tab && tab.id != null ? tab.id : null
    }).then(function (res) {
      if (res.ok) {
        config = res.config || config;
        renderOverlay();
        $("#status").textContent = next ? "In-page overlay enabled." : "In-page overlay hidden.";
        $("#status").className = "status ok";
      } else {
        $("#status").textContent = res.error || "Could not update the overlay.";
        $("#status").className = "status bad";
      }
    });
  });
  $("#clear-data").addEventListener("click", function () {
    if (!confirm("Wipe all captured events and findings from this browser?\n\nThis cannot be undone.")) return;
    const btn = $("#clear-data");
    btn.disabled = true;
    btn.textContent = "clearing…";
    send({ type: "LH_CLEAR_DATA" }).then(function (res) {
      btn.disabled = false;
      btn.textContent = "Clear captured data";
      if (res.ok) {
        $("#status").textContent = "Captured events and findings cleared.";
        $("#status").className = "status ok";
      } else {
        $("#status").textContent = res.error || "Could not clear captured data.";
        $("#status").className = "status bad";
      }
    });
  });
  $("#diag").addEventListener("click", function () {
    const out = $("#diag-out");
    if (!tab) return;
    out.textContent = "checking…";
    out.className = "status";
    send({ type: "LH_DIAG_TAB", tabId: tab.id }).then(function (res) {
      if (!res.ok) {
        out.textContent = "ERROR: " + (res.error || "check failed");
        out.className = "status bad";
        return;
      }
      const d = res.data;
      const hook = d.hook ? "hook: yes" : "hook: NO";
      const bridge = d.bridge === "1" ? "bridge: yes" : "bridge: NO";
      out.textContent = hook + " · " + bridge + " · captures: " + d.captures +
        (d.paused ? " · CAPTURE PAUSED" : "") +
        (d.last ? " · last " + new Date(d.last).toLocaleTimeString() : "");
      out.className = "status " + (d.hook && d.bridge ? "ok" : "bad");
      if (!d.hook || !d.bridge) {
        out.textContent += " — reload the page after install/update; check Site access = On all sites.";
      }
    }).catch(function (e) {
      out.textContent = "ERROR: " + e.message;
      out.className = "status bad";
    });
  });
  $("#open-panel").addEventListener("click", function () {
    send({ type: "LH_OPEN_PANEL" }).then(function () { window.close(); });
  });
})();
