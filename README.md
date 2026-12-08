# LogicProxy

In-browser business-logic proxy for authorized testing. LogicProxy captures the
traffic a site makes in your own browser, flags business-logic candidates, and
replays requests as identity **A**, identity **B**, or unauthenticated to
confirm them. It also draws those candidates directly onto the page with an
in-page overlay.

## Screenshots

![Overlay HUD](docs/images/overlay-hud.png)

![Panel showing a captured request](docs/images/panel-live.jpg)

The panel screenshot uses a private lab target; the session cookie value has
been redacted.

## Install

Chrome / Edge (Manifest V3):

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. **Load unpacked** → select the `chrome/` folder.
4. Reload any target tab that was already open.

Firefox (128+):

1. Open `about:debugging#/runtime/this-firefox`.
2. **Load Temporary Add-on** → select `firefox/manifest.json`.

Do **not** use Firefox’s normal Add-ons Manager with the unsigned
`dist/logicproxy-firefox-*.zip`: release Firefox rejects unsigned add-ons and
often reports that misleading “appears to be corrupt” message. For a permanent
install, sign it first with `npm run sign:firefox` (AMO API credentials
required), or use a Firefox build with signature enforcement disabled. Temporary
add-ons loaded through `about:debugging` are unsigned and work until Firefox
restarts.

`<all_urls>` is used because the extension has to observe the target app, but
**capture is opt-in**: nothing is captured until a host is in the allowlist.
Pinning a tab from the toolbar popup adds its host automatically. Nothing is
sent anywhere; captures and findings stay in the browser profile.

## Workflow

1. Pin the target tab (or add its host in Settings). Capture starts for that
   host only.
2. Use the app normally. Open **Findings** to review passive candidates:
   mass assignment, price/quantity tampering, object references, enumeration,
   state-changing GETs, repeat actions, CSRF/CORS gaps, workflow skips, and
   more.
3. Bind **A** to the normal tab and **B** to an incognito/container tab from the
   toolbar popup. Mark B unauthenticated instead when you want an anonymous
   comparison.
4. Use **Replay** / **Differential…** on a finding. Differential runs every
   available identity and always adds an unauthenticated control; with both A
   and B bound it sends A→A, B→B, B→A, A→B and ANON→A. Auto-diff now handles
   captures from either bound tab and uses that tab as the baseline. Enable
   mutating replay in Settings only when you intend to send
   POST/PUT/PATCH/DELETE.
5. Use **Pair visible** / **Pair stored A requests** only when you explicitly
   want to replay stored history. Auto-diff, when enabled, applies to new
   in-scope traffic only.

### Method filter

The **Live** and **Findings** toolbars have a method dropdown (all / GET / POST /
PUT / PATCH / DELETE / HEAD / OPTIONS plus any method observed in captures, such
as `COOKIE` or `WS-SEND`). The list is built from the current data, so unusual
methods show up automatically.

### Data limits

Settings control the storage footprint:

- **Max stored events** trims the oldest events.
- **Retention (hours)** deletes old events and findings on startup and
  periodically. `0` keeps them until you clear or export.
- **Max request/response body stored** truncates bodies at capture time
  (default 32 KiB, capped at 256 KiB).
- **Retain Authorization/Cookie headers** is off by default. Credential header
  values are stored and exported as `[redacted]`; existing captures are scrubbed
  on startup, and exports are scrubbed too. Enable it only when a token-only
  replay needs the original headers.

Use **Clear captured data** in the toolbar popup for a one-click wipe, or
**Export JSON** / **Wipe captured data** in Settings → Data. Captured bodies
can contain credentials and PII.

## In-page overlay

The overlay is the `chrome/src/overlay.js` content script (identical copy in
`firefox/src/overlay.js`). When a finding belongs to the page you are on, it:

- outlines the form, field, link, or submit control that best matches the
  finding, with a numbered badge;
- shows a small shadow-DOM HUD listing every finding, its severity, its rule,
  and whether it could be anchored on the page;
- lets you click a severity or `page-level` chip to filter both the HUD and the
  page boxes; click the active chip again to clear the filter;
- **Open panel** deep-links to the panel: the matching captured request is
  selected in Live with its request/response visible, or the finding card is
  highlighted when the finding has no stored request;
- opens a detail card with the finding text, fields, object reference, and a
  **Scroll to it** / **Open panel** action;
- repositions boxes on scroll/resize and re-matches after DOM changes or SPA
  navigation.

Toggle it from the toolbar popup (`Overlay: on/off`), the **Overlay** button in
the Live toolbar, or **Settings → show the in-page overlay**. Closing the HUD
with **×** turns the overlay off globally so the popup and panel stay in sync;
the collapsed/minimized state is remembered across page refreshes.

Matching is generic and best-effort:

- named request/body fields match inputs by `name`/`id`;
- URL-path and query references match links, forms, and fields;
- endpoint matches anchor forms, submit buttons, and API-doc links;
- hidden or disabled sensitive fields attach to their visible container, often
  the surrounding form;
- findings with no DOM counterpart stay in the HUD as `page-level`.

Limitations: only the top frame is annotated, closed shadow roots cannot be
inspected, and a SPA route that keeps stale DOM may place a box on an old
component until the next DOM mutation. The overlay only reads the page; it does
not submit anything.

## Auto-diff safety

Auto-diff sends real replay requests. It is off by default, and enabling it in
Settings requires an explicit confirmation. It only applies to **new** in-scope
traffic with safe methods (GET/HEAD) unless mutating auto-diff is separately
enabled. When auto-diff is on, opening the panel backfills unpaired stored
requests automatically in small batches; the Pair buttons remain available for
an explicit run. Configs upgraded from older builds with auto-diff already on
are reset until the setting is confirmed again.

## Development

```bash
npm install
npm test              # extract, rules, replay, OpenAPI and storage tests
npm run check         # syntax + manifest/icon validation for both builds
npm run lint:firefox  # web-ext lint (clean: 0 errors / 0 warnings)
npm run run:firefox   # temporary add-on in Firefox
npm run package       # dist/logicproxy-*.zip
npm run sign:firefox  # requires AMO API credentials
```

The Firefox package has also been launched headless with `web-ext run` and
installed as a temporary add-on without errors; CI keeps the lint gate.

CI runs the tests, checks, Firefox lint, and packaging on Node 20.

The storage tests use `fake-indexeddb` and cover the legacy `logichound` →
`logicproxy` migration plus batching and retention.

## Files

```
chrome/                     Chrome/Edge extension (MV3)
firefox/                    Firefox extension (same code, MV3 manifest differences)
chrome/src/background.js       service worker: capture, rules, replay, overlay fan-out
chrome/src/rules.js            passive rule engine (pure, Node-safe)
chrome/src/extract.js          field/reference extraction helpers
chrome/src/replay.js           differential replay primitives
chrome/src/store.js            IndexedDB storage, migration, batching, retention
chrome/src/overlay.js          in-page overlay and HUD
chrome/panel.*                 full panel UI (live, findings, replay, API, settings)
chrome/popup.*                 toolbar popup (bind identities, pin, overlay toggle)
chrome/icons/                  extension icons
test/                          Node test suite
scripts/                       syntax checker and release packager
```
