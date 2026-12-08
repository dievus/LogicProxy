/* LogicProxy - isolated-world bridge + DOM observation.
 * Relays page captures to the background worker and reports hidden/disabled
 * controls that look security-relevant.
 */
(function () {
  "use strict";

  function send(msg) {
    try {
      chrome.runtime.sendMessage(msg, function () { void chrome.runtime.lastError; });
    } catch (e) { /* extension reloaded; ignore */ }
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

  try {
    if (document.documentElement) document.documentElement.setAttribute("data-lh-bridge", "1");
    console.info("[LogicProxy] bridge ready");
  } catch (e) { /* ignore */ }
  function markBridge() {
    try { if (document.documentElement) document.documentElement.setAttribute("data-lh-bridge", "1"); } catch (e) { /* ignore */ }
  }
  document.addEventListener("DOMContentLoaded", markBridge, { once: true });

  // ---- capture relay ------------------------------------------------------
  window.addEventListener("message", function (e) {
    if (e.source !== window || !originOk(e) || !e.data || e.data.__lh !== 1 || !e.data.ev) return;
    send({
      type: "LH_EVENT",
      ev: e.data.ev,
      page: location.href,
      top: window === window.top
    });
  });

  // Tell the page hook we are listening, then flush anything it buffered.
  try { window.postMessage({ __lh: "ready" }, targetOrigin()); } catch (e) { /* ignore */ }
  document.addEventListener("DOMContentLoaded", function () {
    try { window.postMessage({ __lh: "ready" }, targetOrigin()); } catch (e) { /* ignore */ }
  }, { once: true });

  // ---- DOM observation ----------------------------------------------------
  function preview(v) {
    var s = String(v == null ? "" : v);
    return s.length > 80 ? s.slice(0, 80) + "…" : s;
  }

  function collectFields(root) {
    var out = [];
    var els;
    try { els = (root || document).querySelectorAll("input,select,textarea"); } catch (e) { return out; }
    for (var i = 0; i < els.length && out.length < 80; i++) {
      var el = els[i];
      var name = el.getAttribute("name") || el.getAttribute("id") || "";
      if (!name) continue;
      var type = (el.getAttribute("type") || el.tagName || "").toLowerCase();
      out.push({
        name: name,
        type: type,
        hidden: type === "hidden",
        disabled: !!el.disabled,
        value: type === "password" ? "[redacted]" : preview(el.value)
      });
    }
    return out;
  }

  function collectDisabled(root) {
    var out = [];
    try {
      var els = (root || document).querySelectorAll("button[disabled],[aria-disabled='true']");
      for (var i = 0; i < els.length && out.length < 20; i++) {
        out.push(preview(els[i].innerText || els[i].getAttribute("aria-label") || els[i].getAttribute("name") || "[control]"));
      }
    } catch (e) { /* ignore */ }
    return out;
  }

  function report(action, form) {
    var fields = collectFields(document);
    if (!fields.length) return;
    send({
      type: "LH_DOM",
      page: location.href,
      top: window === window.top,
      dom: {
        action: action,
        formAction: form ? (form.getAttribute("action") || location.href) : location.href,
        method: form ? String(form.getAttribute("method") || "POST").toUpperCase() : "POST",
        fields: fields,
        disabledControls: collectDisabled(document)
      }
    });
  }

  document.addEventListener("submit", function (e) {
    report("submit", e.target);
  }, true);

  document.addEventListener("click", function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var btn = t.closest("button,a[role='button'],input[type='submit'],input[type='button']");
    if (!btn) return;
    var form = btn.closest("form");
    report("click", form);
  }, true);
})();
