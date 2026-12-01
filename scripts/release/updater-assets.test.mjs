import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { aggregate, stage } from "./updater-assets.mjs";

test("one feed points at the exact staged bytes and signature for each platform", t => {
  const tmp = mkdtempSync(join(tmpdir(), "updater-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const input = join(tmp, "platforms");
  const output = join(tmp, "assets");
  for (const [platform, packages] of [
    ["windows-x86_64", ["nsis/Product 1-setup.exe"]],
    ["darwin-aarch64", ["macos/Product.app.tar.gz", "dmg/Product.dmg"]],
    ["linux-x86_64", ["appimage/Product.AppImage", "rpm/Product.rpm", "deb/Product.deb"]],
  ]) {
    const bundle = join(tmp, platform);
    const dest = join(input, platform);
    for (const file of packages) {
      mkdirSync(join(bundle, dirname(file)), { recursive: true });
      writeFileSync(join(bundle, file), platform);
    }
    assert.throws(() => stage(bundle, dest, platform));
    writeFileSync(join(bundle, packages[0] + ".sig"), "signature-" + platform + "\n");
    stage(bundle, dest, platform);
  }
  aggregate(input, output, "example/repo", "v1.2.3");
  const feed = JSON.parse(readFileSync(join(output, "latest.json")));
  assert.equal(feed.version, "1.2.3");
  assert.equal(Object.keys(feed.platforms).length, 3);
  for (const [platform, { url, signature }] of Object.entries(feed.platforms)) {
    assert.equal(signature, "signature-" + platform);
    assert.ok(url.startsWith("https://github.com/example/repo/releases/download/v1.2.3/"));
    assert.equal(readFileSync(join(output, basename(url)), "utf8"), platform);
  }
  rmSync(join(input, "linux-x86_64"), { recursive: true });
  assert.throws(() => aggregate(input, join(tmp, "missing"), "example/repo", "v1.2.3"), /Missing platform linux/);
});
