#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";

const args = process.argv.slice(2);
const targetVersion = args[0];
const flags = new Set(args.slice(1));

const allowDirty = flags.has("--allow-dirty");
const dryRun = flags.has("--dry-run");
const skipBuild = flags.has("--skip-build");
const skipTests = flags.has("--skip-tests");
const doCommit = flags.has("--commit");
const doTag = flags.has("--tag");
const doPush = flags.has("--push");

if (!targetVersion) {
  console.error(
    "Usage: node scripts/release/prepare-release.mjs <X.Y.Z> [--allow-dirty] [--dry-run] [--skip-build] [--skip-tests] [--commit] [--tag] [--push]",
  );
  process.exit(1);
}

if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(targetVersion)) {
  console.error(`Invalid version '${targetVersion}'. Expected strict semver format X.Y.Z.`);
  process.exit(1);
}

if (doPush && !doTag) {
  console.error("--push requires --tag.");
  process.exit(1);
}

const allowed = new Set(["--allow-dirty", "--dry-run", "--skip-build", "--skip-tests", "--commit", "--tag", "--push"]);
for (const flag of flags) if (!allowed.has(flag)) throw Error("Unknown option " + flag);
if (doTag && !doCommit) throw Error("--tag requires --commit");
if (doTag && (skipBuild || skipTests)) throw Error("Tagged releases require build and tests");
if (doTag && execFileSync("git", ["branch", "--show-current"], { encoding: "utf8" }).trim() !== "main") {
  throw Error("A release tag must be prepared on main");
}
if (doTag && execFileSync("git", ["tag", "--list", "v" + targetVersion], { encoding: "utf8" }).trim()) {
  throw Error("Release tag already exists");
}
function run([exe, ...args]) {
  console.log("$ " + [exe, ...args].join(" "));
  if (dryRun) return;
  if (exe === "npm" && process.platform === "win32") {
    const npmCli = resolve(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
    execFileSync(process.execPath, [npmCli, ...args], { stdio: "inherit" });
  } else {
    execFileSync(exe, args, { stdio: "inherit" });
  }
}

if (!allowDirty || doTag) {
  const status = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim();
  if (status.length > 0) {
    console.error(doTag ? "Tagged releases require a clean starting tree so the tested code enters the tag." : "Working tree is dirty. Use --allow-dirty for local preparation.");
    process.exit(1);
  }
}

const bumpArgs = ["node", "scripts/release/bump-version.mjs", targetVersion];
if (allowDirty) {
  bumpArgs.push("--allow-dirty");
}
if (dryRun) {
  bumpArgs.push("--dry-run");
}
run(bumpArgs);

run(["bash", "scripts/ci/verify-release-consistency.sh", "v" + targetVersion]);
for (const manifest of ["Cargo.toml", "apps/desktop/src-tauri/Cargo.toml"]) {
  run(["cargo", "tree", "--locked", "--depth", "0", "--manifest-path", manifest]);
}
if (!skipBuild || !skipTests) run(["npm", "ci", "--prefix", "apps/desktop"]);
if (!skipBuild) run(["npm", "--prefix", "apps/desktop", "run", "build"]);
if (!skipTests) {
  run(["node", "--test", "apps/desktop/tests/desktop.test.mjs"]);
  run(["cargo", "test", "--workspace", "--locked"]);
  run(["cargo", "test", "--manifest-path", "apps/desktop/src-tauri/Cargo.toml", "--locked"]);
}

const releaseFiles = [
  "Cargo.lock",
  "apps/desktop/package.json",
  "apps/desktop/package-lock.json",
  "apps/desktop/src-tauri/tauri.conf.json",
  "apps/desktop/src-tauri/Cargo.toml",
  "apps/desktop/src-tauri/Cargo.lock",
  "crates/core/Cargo.toml",
  "crates/job_runner/Cargo.toml",
  "crates/backend/Cargo.toml",
  "apps/cli/Cargo.toml",
  "README.md",
];

if (doCommit) {
  run(["git", "add", ...releaseFiles]);
  run(["git", "commit", "--only", "-m", `chore(release): prepare v${targetVersion}`, "--", ...releaseFiles]);
}

if (doTag) {
  // A hook or concurrent edit must not substitute a different tree between
  // testing the worktree and tagging the release commit.
  if (!dryRun && execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim()) {
    throw Error("Working tree changed during preparation. Verify the release commit before tagging.");
  }
  run(["git", "tag", "-a", `v${targetVersion}`, "-m", `Release v${targetVersion}`]);
}

if (doPush) {
  run(["git", "push", "--atomic", "origin", "HEAD:refs/heads/main", `refs/tags/v${targetVersion}`]);
}

console.log(dryRun ? "Dry run completed. Commands above were not executed." : "Release preparation completed.");
