#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
node --input-type=module - "${1:-}" <<'NODE'
import {readFileSync} from "node:fs";
const text = path => readFileSync(path, "utf8");
const json = path => JSON.parse(text(path));
const base = json("apps/desktop/package.json").version;
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(base)) throw Error("Invalid version " + base);
function check(source, value) {
  if (value !== base) throw Error(`${source} has ${value}, expected ${base}`);
}
const npm = json("apps/desktop/package-lock.json");
check("npm lock version", npm.version);
check("npm lock root package", npm.packages[""].version);
check("tauri.conf.json", json("apps/desktop/src-tauri/tauri.conf.json").version);
const entries = new Map();
for (const dir of ["apps/cli", "crates/core", "crates/job_runner", "crates/backend", "apps/desktop/src-tauri"]) {
  const manifest = text(dir + "/Cargo.toml").split(/^\[package\]\s*$/m)[1]?.split(/^\[/m)[0] ?? "";
  const name = /^name\s*=\s*"([^"]+)"/m.exec(manifest)?.[1];
  if (!name) throw Error("Missing package in " + dir);
  check(dir, /^version\s*=\s*"([^"]+)"/m.exec(manifest)?.[1]);
  entries.set(dir, name);
}
for (const [lock, omitted] of [["Cargo.lock", "apps/desktop/src-tauri"], ["apps/desktop/src-tauri/Cargo.lock", "apps/cli"]]) {
  const blocks = text(lock).split(/^\[\[package\]\]\s*$/m).slice(1).filter(b => !/^source\s*=/m.test(b));
  for (const [dir, name] of entries) {
    if (dir === omitted) continue;
    const matches = blocks.filter(b => /^name = "([^"]+)"/m.exec(b)?.[1] === name);
    if (matches.length !== 1) throw Error(`Missing or duplicate ${name} in ${lock}`);
    check(lock + " " + name, /^version = "([^"]+)"/m.exec(matches[0])?.[1]);
  }
}
const tag = process.argv[2];
if (tag && tag !== "v" + base) throw Error("Version mismatch with tag " + tag);
console.log("Release versions agree at " + base);
NODE
