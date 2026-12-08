"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const clients = ["chrome", "firefox"];
const required = [
  "manifest.json",
  "panel.html",
  "panel.js",
  "panel.css",
  "popup.html",
  "popup.js",
  "icons/icon16.png",
  "icons/icon32.png",
  "icons/icon48.png",
  "icons/icon128.png",
  "src/background.js",
  "src/content.js",
  "src/extract.js",
  "src/inject.js",
  "src/openapi.js",
  "src/overlay.js",
  "src/probe.js",
  "src/replay.js",
  "src/rules.js",
  "src/store.js"
];

let failed = 0;
let jsCount = 0;
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
let version = null;

function fail(message) {
  failed++;
  console.error("FAIL " + message);
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(function (entry) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return [full];
  });
}

clients.forEach(function (client) {
  const dir = path.join(ROOT, client);
  required.forEach(function (file) {
    if (!fs.existsSync(path.join(dir, file))) fail(client + "/" + file + " is missing");
  });

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  } catch (e) {
    fail(client + "/manifest.json is not valid JSON: " + e.message);
  }
  if (manifest) {
    if (manifest.manifest_version !== 3) fail(client + " is not Manifest V3");
    if (version == null) version = manifest.version;
    else if (manifest.version !== version) fail(client + " version differs from the other client");
    if (manifest.version !== pkg.version) fail(client + " version differs from package.json");
    if (!manifest.icons || !manifest.icons["128"]) fail(client + " manifest has no 128px icon");
    if (!manifest.action || !manifest.action.default_icon) fail(client + " action has no default_icon");
    const scripts = (manifest.content_scripts || []).reduce(function (all, cs) {
      return all.concat(cs.js || []);
    }, []);
    if (scripts.indexOf("src/overlay.js") === -1) fail(client + " does not load src/overlay.js");
  }

  walk(dir).filter(function (file) { return /\.js$/.test(file); }).forEach(function (file) {
    try {
      execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
      jsCount++;
    } catch (e) {
      fail(path.relative(ROOT, file) + " has a syntax error\n" + String(e.stderr || e.message));
    }
  });
});

if (failed) {
  console.error(failed + " check(s) failed");
  process.exit(1);
}
console.log("checked " + jsCount + " scripts and both manifests");
