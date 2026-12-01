import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const prepare = fileURLToPath(new URL("./prepare-release.mjs", import.meta.url));

test("release preparation validates the branch, clean tree, flags and tag before changing files", t => {
  const cwd = mkdtempSync(join(tmpdir(), "release-controls-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "fixture");
  const check = (version, flags, success, message) => {
    const run = spawnSync(process.execPath, [prepare, version, "--dry-run", ...flags], {cwd, encoding: "utf8"});
    assert.equal(run.status === 0, success, run.stdout + run.stderr);
    assert.match(run.stdout + run.stderr, message);
  };
  check("1.2.3", ["--tag"], false, /--tag requires --commit/);
  check("01.2.3", [], false, /Invalid version/);
  check("1.2.3", ["--push"], false, /--push requires --tag/);
  const release = ["--commit", "--tag", "--push"];
  check("1.2.3", release, true, /git push --atomic/);
  git("checkout", "-qb", "topic");
  check("1.2.3", release, false, /on main/);
  git("checkout", "-q", "main");
  git("tag", "v1.2.2");
  check("1.2.2", release, false, /already exists/);
  writeFileSync(join(cwd, "uncommitted-source"), "change");
  check("1.2.3", [...release, "--allow-dirty"], false, /clean starting tree/);
  assert.equal(git("tag", "--list").toString().trim(), "v1.2.2");
});
