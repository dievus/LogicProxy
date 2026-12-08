"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");

function load(files) {
  files.forEach(function (file) {
    const full = path.join(ROOT, file);
    vm.runInThisContext(fs.readFileSync(full, "utf8"), { filename: full });
  });
  return globalThis.LH;
}

function readJSON(file) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
}

module.exports = { ROOT, load, readJSON };
