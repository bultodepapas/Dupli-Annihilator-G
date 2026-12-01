import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { preview } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const summary = JSON.parse(await readFile(new URL("fixtures/auto-summary.json", import.meta.url), "utf8"));

function installBridge(locale) {
  localStorage.setItem("dupli.locale", locale);
  window.isTauri = true;
  window.events = [];
  let callbackId = 0;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback: () => ++callbackId,
    unregisterCallback() {},
    async invoke(command, args) {
      switch (command) {
        case "plugin:event|listen": return args.handler;
        case "plugin:event|unlisten":
        case "plugin:resources|close": return;
        case "get_app_info": return { appName: "Dupli", appVersion: "2.0.0", updateChannel: "stable" };
        case "get_runtime_state": return { isRunning: false, activeJobId: null };
        case "default_output_path": return "/tmp/desktop-layout/output.txt";
        case "path_exists": return false;
        case "start_job": return { jobId: 1 };
        case "next_events": return window.events.splice(0, args.req.maxEvents);
        case "plugin:updater|check": return { rid: 42, currentVersion: "2.0.0", version: "2.0.1" };
        default: throw new Error("Unexpected IPC command " + command);
      }
    },
  };
}

async function assertFits(page, selectors) {
  const overflow = await page.locator(selectors).evaluateAll((elements) =>
    elements.filter((e) => e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 1).map((e) => e.className)
  );
  assert.deepEqual(overflow, [], "horizontal overflow in " + selectors);
}

test("desktop controls remain reachable when the window size or layout direction changes", async (t) => {
  const app = await preview({ root, configFile: false, logLevel: "silent", preview: { host: "127.0.0.1", port: 0 } });
  t.after(() => app.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());

  for (const [width, height, locale] of [[1440, 838, "en"], [1080, 760, "es"], [768, 700, "ar"], [390, 700, "es"], [320, 568, "en"], [1440, 500, "en"]]) {
    await t.test(`${width}×${height} ${locale}`, async (subtest) => {
      const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
      subtest.after(() => page.close());
      await page.addInitScript(installBridge, locale);
      await page.goto(app.resolvedUrls.local[0]);
      await page.locator(".drop-zone textarea").fill("/tmp/desktop-layout/source.txt");
      const toggle = page.locator("#input-review-toggle");
      await toggle.click();
      const selection = page.locator("#input-paths-view");
      await selection.locator('[data-input-index="0"]').click();
      await page.waitForFunction(() => document.querySelector(".output-card button.primary").disabled);
      await selection.locator(".input-list-actions button").click();
      await assertFits(page, ".workspace, .input-list-heading, .input-paths-list, .input-list-actions");
      await toggle.click();
      assert.equal(await page.locator("#input-paths").inputValue(), "/tmp/desktop-layout/source.txt");
      const check = page.locator(".output-card .checkbox input").first();
      const checkBox = await check.boundingBox();
      assert.ok(checkBox.width <= checkBox.height * 1.25, "checkbox has a compact square hit indicator");
      if (width === 390) {
        await page.locator(".workspace-main > section").first().locator('input').fill("/tmp/" + "nested/".repeat(80) + "output.txt");
        await page.locator(".output-card input").first().fill("custom".repeat(45));
        await assertFits(page, ".app, .output-card, .field");
      }
      const run = page.locator(".output-card button.primary");
      if (width >= 1080 && height > 640) {
        const rect = await run.boundingBox();
        assert.ok(rect.y >= 0 && rect.y + rect.height <= height, "Run is in the initial viewport");
      }
      await run.click();
      const cancel = page.locator(".output-cancel-cta");
      await cancel.waitFor();
      assert.equal(await cancel.evaluate((e) => document.activeElement === e), true, "Cancel receives focus");
      await cancel.click({ trial: true });
      await assertFits(page, ".app, .output-focus-hero, .output-config-item, .output-focus-section, .telemetry-focus");
      if (width >= 1080) {
        const live = await page.locator(".workspace-focus").boundingBox();
        const metrics = await page.locator(".telemetry-dock").boundingBox();
        assert.ok(live.width > width / 2 && metrics.y < live.y + live.height, "live status and telemetry share the desktop row");
      }

      await page.evaluate((fixture) => {
        window.events.push(
          { topic: "job://done", payload: { job_id: 1 } },
          { topic: "job://summary", payload: { job_id: 1, summary: { ...fixture, job_id: 1 } } },
        );
      }, summary);
      await page.locator(".summary-main").waitFor();
      await assertFits(page, ".app, .summary-grid, .summary-header, .summary-footer");
      await page.locator(".topbar-btn").click();
      const banner = page.locator(".update-banner");
      await banner.waitFor();
      const headerBox = await page.locator(".topbar").boundingBox();
      const bannerBox = await banner.boundingBox();
      assert.ok(bannerBox.y >= headerBox.y + headerBox.height - 1, "update banner clears header actions");
      for (const button of await page.locator(".summary-footer button:enabled").all()) {
        await button.click({ trial: true });
      }
      await banner.locator(".toast-close").click();
      await page.locator(".summary-footer .primary").click();
      await page.locator(".output-cancel-cta").waitFor();
      await page.evaluate(() => {
        window.events.push(
          { topic: "job://error", payload: { job_id: 1, message: "Invalid PDF header" } },
          { topic: "job://summary", payload: { job_id: 1, summary: {
            job_id: 1, status: "error", error_message: "Invalid PDF header", output_path: "/tmp/desktop-layout/output.txt",
          } } },
        );
      });
      const reason = page.locator("#report-outcome-detail");
      await reason.waitFor();
      const reasonBox = await reason.boundingBox();
      assert.ok(reasonBox.y >= 0 && reasonBox.y + reasonBox.height <= height, "failure reason appears in the first viewport");
      await assertFits(page, ".report-outcome, .summary-interrupted");
      await page.locator(".report-outcome button").click();
      assert.equal(await page.locator("#input-paths").inputValue(), "/tmp/desktop-layout/source.txt");
      await page.locator(".last-report-button").click();
      assert.equal(await reason.textContent(), "Invalid PDF header");
    });
  }
});
