"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "chrome", "manifest.json"), "utf8"));
const version = manifest.version;

fs.mkdirSync(DIST, { recursive: true });

function zipClient(client) {
  const out = path.join(DIST, "logicproxy-" + client + "-" + version + ".zip");
  if (fs.existsSync(out)) fs.unlinkSync(out);
  execFileSync("zip", ["-qr", out, "."], { cwd: path.join(ROOT, client) });
  const size = (fs.statSync(out).size / 1024).toFixed(1);
  console.log(path.relative(ROOT, out) + "  (" + size + " KiB)");
}

try {
  execFileSync("zip", ["-v"], { stdio: "pipe" });
} catch (e) {
  console.error("zip is required to build release archives.");
  process.exit(1);
}

zipClient("chrome");
zipClient("firefox");
console.log("Firefox signing: npm run sign:firefox (requires AMO API credentials)");
