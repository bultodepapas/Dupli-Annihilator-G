import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { JSDOM } from "jsdom";

const dist = new URL("../dist/", import.meta.url);
const indexHtml = readFileSync(new URL("index.html", dist), "utf8");
const entryUrl = new URL(indexHtml.match(/<script type="module"[^>]* src="([^"]+)"/)[1].replace(/^\//, ""), dist);
const entrySource = readFileSync(entryUrl, "utf8");
const chunkImportPattern = /\bimport\((["'])(\.\/[^"']+\.js)\1\)/g;
// JSDOM's eval does not implement ESM imports. Resolve the built chunks with Node's ESM loader.
const script = entrySource.replace(chunkImportPattern, (_, quote, specifier) => `window.importDesktopChunk(${quote}${specifier}${quote})`);
const defaultPath = "/tmp/desktop-result.csv";
const inactive = { isRunning: false, activeJobId: null };

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function until(predicate, description) {
  const stop = Date.now() + 3_000;
  while (Date.now() < stop) {
    const value = predicate();
    if (value) return value;
    await delay(10);
  }
  assert.fail(description);
}

async function mount(t, commands = {}, options = {}) {
  const dom = new JSDOM("<!doctype html><html lang='en'><body><div id='root'></div></body></html>", {
    url: "http://localhost",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const requestedChunks = [];
  window.importDesktopChunk = (specifier) => {
    const url = new URL(specifier, entryUrl);
    requestedChunks.push(url);
    return options.importChunk ? options.importChunk(url) : import(url);
  };
  if (options.savedLocale) window.localStorage.setItem("dupli.locale", options.savedLocale);
  const calls = [];
  const events = [];
  const intervals = new Map();
  const schedule = window.setInterval.bind(window);
  const clear = window.clearInterval.bind(window);
  window.setInterval = (callback, ms, ...args) => {
    const id = schedule(callback, ms, ...args);
    intervals.set(id, ms);
    return id;
  };
  window.clearInterval = (id) => {
    intervals.delete(id);
    clear(id);
  };
  const callbacks = new Map();
  const listeners = new Map();
  let nextId = 1;
  window.isTauri = true;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: (_event, id) => {
      listeners.delete(id);
      callbacks.delete(id);
    },
  };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback: (callback) => {
      const id = nextId++;
      callbacks.set(id, callback);
      return id;
    },
    unregisterCallback: (id) => callbacks.delete(id),
    invoke: async (name, args) => {
      calls.push({ name, args });
      if (Object.hasOwn(commands, name)) return commands[name](args);
      switch (name) {
        case "get_app_info": return null;
        case "get_runtime_state": return inactive;
        case "prepare_auxiliary_operation": return undefined;
        case "next_events": return events.splice(0, args.req.maxEvents);
        case "default_output_path": return defaultPath;
        case "plugin:event|listen":
          listeners.set(args.handler, args.event);
          return args.handler;
        case "plugin:event|unlisten": return undefined;
        default: throw new Error("Unexpected desktop command " + name);
      }
    },
  };
  options.beforeStart?.(window);
  window.eval(script);

  const query = (selector) => window.document.querySelector(selector);
  const button = (text, root = window.document) =>
    Array.from(root.querySelectorAll("button")).find((element) => element.textContent.trim() === text);
  function enter(element, value) {
    assert.ok(element);
    const prototype = {
      INPUT: window.HTMLInputElement,
      SELECT: window.HTMLSelectElement,
      TEXTAREA: window.HTMLTextAreaElement,
    }[element.tagName].prototype;
    Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, value);
    element.dispatchEvent(new window.Event(element.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  }
  function nativeEvent(event, payload) {
    for (const [id, name] of listeners) {
      if (name === event) callbacks.get(id)?.({ event, id, payload });
    }
  }
  const output = await until(() => query(".drop-zone")?.closest(".card").querySelector("input"), "input panel mounted");
  await until(() => output.value.length > 0, "default output resolved");
  return {
    window, calls, events, intervals, listeners, nativeEvent, query, button, enter, output, requestedChunks,
    inputs: () => query(".drop-zone textarea"),
    sent: (command) => calls.filter(({ name }) => name === command).map(({ args }) => args),
    async startExact() {
      enter(query(".drop-zone textarea"), "/tmp/source.txt");
      (await until(() => {
        const candidate = button("RUN") ?? button("RUN AGAIN") ?? button("RETRY");
        return candidate && !candidate.disabled ? candidate : null;
      }, "Run available")).click();
      await until(() => query(".app-running") && !button("CANCEL").disabled, "running with usable Cancel");
    },
    async completeExact(id, summary = {}) {
      events.push(
        jobEvent("done", id),
        jobEvent("summary", id, { summary: { job_id: id, status: "success", output_path: defaultPath, ...summary } }),
      );
      await until(() => query(".summary-main"), "mission report shown");
    },
  };
}

function jobEvent(name, id, properties = {}) {
  return { topic: "job://" + name, payload: { job_id: id, ...properties } };
}

test("a slow start admits one run, and stale events cannot end its successor", async (t) => {
  const start = deferred();
  let starts = 0;
  const app = await mount(t, {
    start_job: () => ++starts === 1 ? start.promise : { jobId: 2 },
    cancel_job: () => ({ acknowledged: true }),
  });
  app.enter(app.inputs(), "/tmp/source.txt");
  const run = await until(() => app.button("RUN") && !app.button("RUN").disabled && app.button("RUN"), "Run enabled");
  run.click();
  run.click();
  await until(() => app.sent("start_job").length === 1, "only one start sent while awaiting IPC");
  await until(() => run.textContent === "Starting job..." && run.disabled && run.getAttribute("aria-busy") === "true", "pending admission is visible");
  start.resolve({ jobId: 1 });
  await until(() => app.query(".app-running") && !app.button("CANCEL").disabled, "first job has Cancel");
  await app.completeExact(1);
  app.button("RUN AGAIN").click();
  await until(() => starts === 2 && app.query(".app-running"), "second job starts");

  app.events.push(
    jobEvent("started", 1),
    jobEvent("done", 1),
    jobEvent("summary", 1, { summary: { job_id: 1, status: "success" } }),
    jobEvent("stage", 2, { stage: "ReducingBuckets" }),
    jobEvent("progress", 2, { files_done: 1, files_total: 1, stage_items_done: 2, stage_items_total: 8, progress_ppm: 250_000 }),
  );
  const progress = await until(() => {
    const bar = app.query('[role="progressbar"]');
    return bar?.getAttribute("aria-valuenow") === "25" && bar;
  }, "bucket reduction uses bucket progress, not completed file count");
  app.events.push(jobEvent("stage", 2, { stage: "WritingOutput" }));
  await until(() => !progress.hasAttribute("aria-valuenow"), "writing stays indeterminate until commit");

  app.button("CANCEL").click();
  assert.deepEqual(app.sent("cancel_job").map(({ req }) => req.jobId), [2]);
  app.events.push(
    jobEvent("canceled", 2),
    jobEvent("summary", 2, { summary: { job_id: 2, status: "canceled" } }),
  );
  await until(() => app.query(".summary-main")?.textContent.includes("Run Canceled"), "cancellation report");
});

test("keyboard focus follows the exact run and terminal report, with one cancel request per job", async (t) => {
  const cancelResponse = deferred();
  const app = await mount(t, {
    start_job: () => ({ jobId: 1 }),
    cancel_job: () => cancelResponse.promise,
  });
  const workspace = app.query("main.workspace");
  assert.deepEqual([...workspace.children].map((part) => part.classList[0]), ["workspace-main", "workspace-focus", "workspace-tools"]);
  assert.deepEqual([...app.query(".workspace-main").children].map((part) => part.tagName), ["SECTION", "SECTION"]);

  await app.startExact();
  const cancel = app.query(".output-cancel-cta");
  assert.equal(app.window.document.activeElement, cancel);
  assert.equal(app.query(".workspace-main").hasAttribute("inert"), true);
  assert.equal(app.query(".workspace-tools").hasAttribute("inert"), true);
  cancel.click();
  cancel.click();
  assert.equal(app.sent("cancel_job").length, 1);
  await until(() => cancel.getAttribute("aria-disabled") === "true", "Cancel is blocked while request is pending");
  assert.equal(app.window.document.activeElement, cancel);

  cancelResponse.resolve({ acknowledged: false });
  await until(() => app.query("#exact-cancel-status").textContent.includes("Waiting for the result"), "late cancellation feedback appears in the running view");
  app.events.push(
    jobEvent("canceled", 1),
    jobEvent("summary", 1, { summary: { job_id: 1, status: "canceled", output_path: defaultPath } }),
  );
  const summary = await until(() => app.query(".summary-main"), "terminal report shown");
  assert.equal(app.window.document.activeElement, summary.querySelector("#summary-title"));
  const open = app.button("OPEN OUTPUT", summary);
  assert.equal(open.disabled, true);
  open.click();
  assert.equal(app.sent("open_output").length, 0);

  app.button("Edit settings", summary).click();
  await until(() => app.inputs() && app.window.document.activeElement === app.inputs(), "input focus restored after close");
  assert.equal(app.query(".workspace-tools").hasAttribute("inert"), false);
});

test("temporary progress IPC failure is visible during a run and clears on recovery", async (t) => {
  let interrupted = false;
  const next = [];
  const app = await mount(t, {
    start_job: () => ({ jobId: 1 }),
    next_events: () => {
      if (interrupted) throw new Error("test IPC interruption");
      return next.splice(0, 64);
    },
  });
  await app.startExact();
  const emptyAttempts = app.sent("next_events").length;
  await delay(330);
  assert.ok(app.sent("next_events").length - emptyAttempts <= 2, "immediate empty replies do not spin");
  interrupted = true;
  const note = app.query("#exact-cancel-status");
  await until(() => note.textContent.includes("Reconnecting"), "running view exposes lost IPC");
  const failedAttempts = app.sent("next_events").length;
  await delay(620);
  assert.ok(app.sent("next_events").length - failedAttempts <= 3, "IPC retries are paced");
  interrupted = false;
  next.push(jobEvent("stage", 1, { stage: "WritingOutput" }));
  await until(() => !note.textContent.includes("Reconnecting"), "recovering IPC clears the reconnecting status");
});

test("length filter exposes separate bounds and blocks invalid input before IPC", async (t) => {
  const app = await mount(t, { start_job: () => ({ jobId: 1 }) });
  app.enter(app.inputs(), "/tmp/source.txt");
  [...app.window.document.querySelectorAll(".flags-grid input")][2].click();
  const minimum = await until(() => app.query('input[aria-label="Minimum word length"]'), "minimum bound is labeled");
  const maximum = app.query('input[aria-label="Maximum word length"]');
  app.enter(minimum, "4");
  await until(() => minimum.getAttribute("aria-invalid") === "true" && app.button("RUN").disabled, "inverted range is rejected");
  app.button("RUN").click();
  assert.equal(app.sent("start_job").length, 0);
  app.enter(maximum, "10");
  await until(() => minimum.getAttribute("aria-invalid") === "false" && !app.button("RUN").disabled, "valid range enables Run");
});

test("Run lists missing requirements and links to fields with associated errors", async (t) => {
  const app = await mount(t);
  assert.equal(app.button("RUN").disabled, true);
  assert.notEqual(app.inputs().getAttribute("aria-invalid"), "true");
  assert.equal(app.query(".telemetry .errors"), null, "blank initial configuration is not a telemetry error");
  const inputsLink = app.query('.output-card a[href="#input-paths"]');
  assert.ok(inputsLink, "Run identifies missing inputs before an attempt");
  inputsLink.focus();
  inputsLink.click();
  assert.equal(app.window.document.activeElement, app.inputs());

  app.enter(app.inputs(), "/tmp/source.txt");
  app.enter(app.output, "");
  const separator = app.query(".output-card input");
  app.enter(separator, "");
  const separatorLink = await until(() => app.query('.output-card a[href="#output-separator"]'), "Run identifies the empty separator");
  for (const field of [app.output, separator]) {
    assert.equal(field.getAttribute("aria-invalid"), "true");
    const description = app.window.document.getElementById(field.getAttribute("aria-describedby"));
    assert.ok(description?.textContent, "invalid field points to its visible correction");
  }
  separatorLink.click();
  assert.equal(app.window.document.activeElement, separator);
  app.button("RUN").click();
  assert.equal(app.sent("start_job").length, 0);

  app.enter(app.output, "/tmp/result.txt");
  app.enter(separator, " ");
  await until(() => !app.button("RUN").disabled, "a literal space separator is valid");
  assert.equal(app.query(".validation-feedback"), null);

  app.query("#input-review-toggle").click();
  (await until(() => app.query("[data-input-index]"), "input review opened")).click();
  const reviewLink = await until(() => app.query('.output-card a[href="#input-paths"]'), "Run identifies the empty review");
  reviewLink.click();
  await until(() => app.inputs() && app.window.document.activeElement === app.inputs(), "the link reopens and focuses the editor");
  assert.match(app.inputs().getAttribute("aria-describedby"), /input-paths-error/);
});

test("disk limits follow Rust, and Auto preserves editable disk tuning", async (t) => {
  const app = await mount(t, { start_job: () => ({ jobId: 1 }) }, { savedLocale: "es" });
  app.enter(app.inputs(), "/tmp/source.txt");
  const processing = app.query(".workspace-main > section:nth-child(2)");
  const [mode] = processing.querySelectorAll("select");
  app.enter(mode, "disk");
  const buckets = await until(() => processing.querySelector('input[type="number"]'), "Disk exposes the tuning controls");
  const run = app.query(".output-card .primary");

  app.enter(buckets, "4097");
  await until(() => run.disabled, "a bucket count greater than Rust's maximum cannot start");
  const error = app.window.document.getElementById(buckets.getAttribute("aria-describedby"));
  assert.match(error?.textContent ?? "", /enteros.*8.*4[.\s]?096/u, "the correction is localized in Spanish");
  assert.equal(buckets.max, "4096");
  app.enter(buckets, "");
  assert.equal(buckets.value, "", "a cleared number is not replaced with zero");
  app.enter(mode, "ram");
  await until(() => !run.disabled && !app.query("#disk-buckets"), "RAM ignores hidden disk settings");
  app.enter(mode, "auto");
  await until(() => app.query('.output-card a[href="#disk-buckets"]'), "Auto still validates and exposes edited disk settings");
  app.query('.output-card a[href="#disk-buckets"]').click();
  const autoBuckets = app.query("#disk-buckets");
  assert.equal(app.window.document.activeElement, autoBuckets);
  assert.equal(run.disabled, true);
  app.enter(autoBuckets, "4096");
  const bytes = app.query("#disk-run-bytes");
  app.enter(bytes, "1000000.5");
  await until(() => app.query('.output-card a[href="#disk-run-bytes"]'), "byte count must be an integer");
  app.enter(bytes, "9007199254740992");
  assert.equal(run.disabled, true, "unsafe integer cannot be transported in JSON");
  app.enter(bytes, "1000000");
  app.enter(processing.querySelectorAll("select")[2], "global_perfect");
  await until(() => !run.disabled, "inclusive Rust boundaries allow the run");
  run.click();
  const [{ req: { config } }] = await until(() => {
    const requests = app.sent("start_job");
    return requests.length && requests;
  }, "Auto reaches native start with the corrected tuning");
  assert.equal(config.mode, "auto");
  assert.equal(config.diskBuckets, 4096);
  assert.equal(config.diskRunBytes, 1_000_000);
  assert.equal(config.diskAlphabeticalMode, "global_perfect");
});

test("polling drains immediately at startup, then keeps one timed wait until the report", async (t) => {
  const waits = [];
  const app = await mount(t, {
    start_job: () => ({ jobId: 1 }),
    next_events: ({ req }) => {
      if (!req.timeoutMs) return [];
      assert.equal(req.progressIntervalMs, 300);
      const wait = deferred();
      waits.push(wait);
      return wait.promise;
    },
  });
  const cadence = () => [...app.intervals.values()];
  const polled = () => app.sent("next_events").length;
  await until(() => cadence().includes(3_000), "idle polling is installed");
  assert.deepEqual(cadence(), [3_000]);
  assert.equal(polled(), 1);
  await delay(650);
  assert.equal(polled(), 1, "idle does not poll on the active 300 ms cadence");

  await app.startExact();
  await until(() => waits.length === 1, "active view uses a timed wait");
  assert.equal(app.sent("next_events").filter(({ req }) => !req.timeoutMs).length, 2, "start flushes events immediately");
  assert.deepEqual(cadence(), []);
  await delay(350);
  assert.equal(waits.length, 1, "slow native wait does not spawn a second reader");
  waits[0].resolve([jobEvent("stage", 1, { stage: "Tokenizing" })]);
  await until(() => app.query(".output-focus-title").textContent.includes("Scanning and deduplicating"), "phase rendered");
  await until(() => waits.length === 2, "next wait armed");

  waits[1].resolve([jobEvent("done", 1)]);
  await until(() => app.query(".status-done"), "terminal event processed before its report arrives");
  assert.ok(app.query(".app-running"));
  assert.deepEqual(cadence(), []);
  await until(() => waits.length === 3, "terminal result keeps the reader waiting for its report");
  waits[2].resolve([jobEvent("summary", 1, { summary: { job_id: 1, status: "success", output_path: defaultPath } })]);
  await until(() => app.query(".summary-main") && cadence().includes(3_000), "report returns to idle cadence");
  assert.deepEqual(cadence(), [3_000]);
  assert.equal(waits.length, 3, "completed report does not start an obsolete timed wait");
});

test("an obsolete wait cannot delay restart or discard a fast cancellation during admission", async (t) => {
  const waits = [];
  const nextJob = deferred();
  let starts = 0;
  const app = await mount(t, {
    start_job: () => ++starts === 1 ? { jobId: 1 } : nextJob.promise,
    next_events: ({ req }) => {
      if (!req.timeoutMs) return [];
      const wait = deferred();
      waits.push(wait);
      return wait.promise;
    },
  });
  const schedule = app.window.setTimeout.bind(app.window);
  app.window.setTimeout = (callback, ms, ...args) => schedule(callback, ms === 5_000 ? 70 : ms, ...args);
  await app.startExact();
  await until(() => waits.length === 1, "first timed wait armed");
  waits[0].resolve([jobEvent("done", 1)]);
  await until(() => waits.length === 2, "second timed wait pending for old summary");
  const runAgain = await until(() => {
    const button = app.button("RUN AGAIN");
    return button && !button.disabled && button;
  }, "retry enabled after the old summary deadline");
  runAgain.click();
  await until(() => starts === 2, "restart reaches native code while the previous request is still pending");
  waits[1].resolve([
    jobEvent("summary", 1, { summary: { job_id: 1, status: "success" } }),
    jobEvent("summary", 2, { summary: { job_id: 2, status: "canceled" } }),
  ]);
  await delay(20);
  assert.equal(app.query(".summary-main"), null, "events are held while the new job id is pending");
  nextJob.resolve({ jobId: 2 });
  await until(() => app.query(".summary-main")?.textContent.includes("Run Canceled"), "the new summary completes the brief canceled run");
});

test("overwrite requires confirmation for the latest destination and retries only that path", async (t) => {
  const outcomes = ["Cancel", "Ok", "Ok"];
  const selections = ["/tmp/picked.csv"];
  const conflict = { category: "output_exists", message: "output already exists", detail: null };
  const app = await mount(t, {
    "plugin:dialog|save": () => selections.shift(),
    "plugin:dialog|message": () => outcomes.shift(),
    run_fuzzy_cluster: ({ req }) => {
      if (!req.allowOverwrite) throw conflict;
      return { tokensSeen: 2, exactUnique: 2, clustersFound: 1, elapsedMs: 2, outputPath: req.output };
    },
    run_set_op: ({ req }) => {
      if (!req.allowOverwrite) throw conflict;
      return { tokensSeen: 2, uniqueTokens: 1, elapsedMs: 2, outputPath: req.output };
    },
    start_job: ({ req }) => {
      if (!req.config.allowOverwrite) throw conflict;
      return { jobId: 1 };
    },
  });

  const fuzzy = app.query(".fuzzy-inputs-area");
  const fuzzyPanel = fuzzy.closest("section");
  const fuzzyOutput = fuzzyPanel.querySelector('input[placeholder="Output file"]');
  app.enter(fuzzy, "/tmp/source.txt");
  app.enter(fuzzyOutput, "/tmp/typed.csv");
  app.button("RUN FUZZY CLUSTER").click();
  await until(() => fuzzyPanel.textContent.includes("Start canceled"), "fuzzy refusal rendered");
  assert.deepEqual(app.sent("run_fuzzy_cluster").map(({ req }) => [req.output, req.allowOverwrite]), [["/tmp/typed.csv", false]]);
  app.button("PICK OUTPUT", fuzzyPanel).click();
  await until(() => fuzzyOutput.value === "/tmp/picked.csv", "picker destination populated");
  app.button("RUN FUZZY CLUSTER").click();
  await until(() => fuzzyPanel.querySelector(".fuzzy-result-line"), "fuzzy retry completes");
  assert.deepEqual(app.sent("run_fuzzy_cluster").map(({ req }) => [req.output, req.allowOverwrite]), [
    ["/tmp/typed.csv", false], ["/tmp/picked.csv", false], ["/tmp/picked.csv", true],
  ]);

  const setop = app.query("#setop-left-inputs");
  app.enter(setop, "/tmp/source.txt");
  app.enter(setop.closest("section").querySelector('input[placeholder="Output file"]'), "/tmp/set.csv");
  app.button("RUN SET OP").click();
  await until(() => setop.closest("section").querySelector(".setop-result-line"), "set retry completes");
  assert.deepEqual(app.sent("run_set_op").map(({ req }) => [req.output, req.allowOverwrite]), [
    ["/tmp/set.csv", false], ["/tmp/set.csv", true],
  ]);

  outcomes.push("Ok");
  await app.startExact();
  assert.deepEqual(app.sent("start_job").map(({ req }) => req.config.allowOverwrite), [false, true]);
  assert.deepEqual(app.sent("plugin:dialog|message").map(({ message }) =>
    message.split("\n")[1]), ["/tmp/typed.csv", "/tmp/picked.csv", "/tmp/set.csv", defaultPath]);
});

test("left and right set selectors preserve multiple picks when edited", async (t) => {
  const selections = [["/tmp/left A.txt", "/tmp/left B.txt"], ["/tmp/right A.txt", "/tmp/right B.txt"]];
  const app = await mount(t, {
    "plugin:dialog|open": () => selections.shift(),
    run_set_op: () => ({ tokensSeen: 2, uniqueTokens: 1, elapsedMs: 2, outputPath: defaultPath }),
  });
  const left = app.query("#setop-left-inputs");
  const right = app.query("#setop-right-inputs");
  assert.equal(left.labels[0].textContent, "Left (A)");
  assert.equal(right.labels[0].textContent, "Right (B)");
  left.closest(".setop-side").querySelector("button").click();
  await until(() => left.value === "/tmp/left A.txt\n/tmp/left B.txt", "left paths kept");
  right.closest(".setop-side").querySelector("button").click();
  await until(() => right.value === "/tmp/right A.txt\n/tmp/right B.txt", "right paths kept");
  app.enter(left, left.value.replace("left A", "left edited"));
  app.enter(right, right.value.replace("right B", "right edited"));
  app.enter(left.closest("section").querySelector('input[placeholder="Output file"]'), defaultPath);
  app.button("RUN SET OP").click();
  await until(() => app.sent("run_set_op").length, "set request sent");
  const { req } = app.sent("run_set_op")[0];
  assert.deepEqual(Array.from(req.left), ["/tmp/left edited.txt", "/tmp/left B.txt"]);
  assert.deepEqual(Array.from(req.right), ["/tmp/right A.txt", "/tmp/right edited.txt"]);
});

test("Cancel before a tool registers reaches its token before processing begins", async (t) => {
  const registration = deferred();
  const canceled = new Set();
  let registrations = 0;
  const app = await mount(t, {
    prepare_auxiliary_operation: () => ++registrations === 1 ? registration.promise : undefined,
    cancel_auxiliary_operation: ({ operationId }) => {
      canceled.add(operationId);
      return { acknowledged: true };
    },
    run_frequency_analysis: ({ operationId }) => {
      if (canceled.has(operationId)) throw { category: "canceled", message: "Operation canceled" };
      return { entries: [{ token: "alpha", count: 3 }], tokensSeen: 3, uniqueTokens: 1 };
    },
  });
  const panel = app.button("ANALYZE").closest("section");
  app.enter(panel.querySelector("textarea"), "/tmp/source.txt");
  const analyze = app.button("ANALYZE");
  analyze.focus();
  analyze.click();
  const cancel = await until(() => app.button("CANCEL", panel), "tool can be canceled during registration");
  assert.equal(app.window.document.activeElement, cancel);
  cancel.click();
  assert.equal(app.sent("cancel_auxiliary_operation").length, 0);
  assert.equal(app.sent("run_frequency_analysis").length, 0);

  registration.resolve();
  await until(() => panel.textContent.includes("Canceled"), "tool reports cancellation");
  const first = app.sent("prepare_auxiliary_operation")[0].operationId;
  assert.equal(app.sent("cancel_auxiliary_operation")[0].operationId, first);
  assert.equal(app.sent("run_frequency_analysis")[0].operationId, first);
  assert.equal(app.button("CANCEL", panel), undefined);
  assert.equal(app.window.document.activeElement, analyze);

  app.button("ANALYZE").click();
  await until(() => panel.textContent.includes("1 unique"), "a later operation completes normally");
  assert.notEqual(app.sent("run_frequency_analysis")[1].operationId, first);
});

test("checker edits invalidate the loaded list and do not accept obsolete load results", async (t) => {
  const firstLoad = deferred();
  const app = await mount(t, {
    "plugin:dialog|open": () => "/tmp/picked.txt",
    load_wordlist_for_checker: ({ path }) => {
      if (path === "/tmp/slow.txt") return firstLoad.promise;
      if (path === "/tmp/missing.txt") throw { category: "io_error", message: "Missing wordlist", detail: null };
      return { wordCount: 1 };
    },
    check_word: () => ({ found: true, wordCount: 1 }),
  });
  const path = app.query('input[placeholder="Path to wordlist file..."]');
  app.enter(path, "/tmp/slow.txt");
  app.button("LOAD").click();
  await until(() => app.sent("load_wordlist_for_checker").length === 1, "first load pending");
  app.enter(path, "/tmp/missing.txt");
  firstLoad.resolve({ wordCount: 99 });
  await until(() => app.button("LOAD") && !app.button("LOAD").disabled, "loading lock released");
  assert.equal(app.button("CHECK"), undefined);
  app.button("LOAD").click();
  await until(() => path.closest("section").textContent.includes("Missing wordlist"), "structured rejection visible");
  assert.equal(app.button("CHECK"), undefined);

  app.button("PICK FILE", path.closest("section")).click();
  await until(() => path.value === "/tmp/picked.txt", "picker updates selected path");
  app.button("LOAD").click();
  await until(() => app.button("CHECK"), "picker list loaded");
  app.enter(app.query('input[placeholder="Enter a word to check..."]'), "alpha");
  app.button("CHECK").click();
  await until(() => app.query(".checker-found"), "checker result shown");
  app.enter(path, "/tmp/other.txt");
  await until(() => !app.button("CHECK"), "manual edit invalidates loaded list");
  assert.equal(app.query(".checker-found"), null);
  assert.equal(app.sent("check_word").length, 1);
});

test("native file drop uses Tauri paths and the drop zone at physical pixel scale", async (t) => {
  const app = await mount(t);
  await until(() => [...app.listeners.values()].includes("tauri://drag-drop"), "native listener registered");
  const zone = app.query(".drop-zone");
  zone.getBoundingClientRect = () => ({ left: 40, top: 20, right: 90, bottom: 80 });
  Object.defineProperty(app.window, "devicePixelRatio", { value: 2 });
  const paths = ["C:\\data\\Café notes.txt", "C:\\data\\本 and notes"];
  app.nativeEvent("tauri://drag-drop", { paths, position: { x: 10, y: 10 } });
  assert.equal(app.inputs().value, "");
  app.nativeEvent("tauri://drag-drop", { paths, position: { x: 100, y: 60 } });
  await until(() => app.inputs().value === paths.join("\n"), "native file and directory populated");
});

test("full summary export preserves Auto decisions and report actions expose errors in place", async (t) => {
  let exportResult;
  const app = await mount(t, {
    start_job: () => ({ jobId: 1 }),
    open_output: () => { throw { category: "io_error", message: "The output is unavailable.", detail: null }; },
    "plugin:dialog|save": () => "/tmp/report.json",
    export_summary_json: ({ req }) => { exportResult = JSON.parse(req.content); },
  });
  // Captured with --mode auto --benchmark-json using a small, disposable text file.
  const rawSummary = JSON.parse(readFileSync(new URL("fixtures/auto-summary.json", import.meta.url), "utf8"));
  await app.startExact();
  await app.completeExact(rawSummary.job_id, rawSummary);
  app.button("OPEN OUTPUT").click();
  await until(() => app.query(".summary-action-message")?.textContent.includes("The output is unavailable."), "report open error rendered");
  app.button("EXPORT JSON").click();
  await until(() => exportResult, "report forwarded to JSON writer");
  assert.equal(exportResult.summary.jobId, rawSummary.job_id);
  assert.equal(exportResult.summary.outputPath, rawSummary.output_path);
  assert.equal(exportResult.summary.modeEffective, rawSummary.mode_effective);
  assert.equal(exportResult.rawSummarySchemaVersion, 1);
  assert.deepEqual(exportResult.rawSummary, rawSummary);
  assert.equal(app.query("#summary-title").textContent, "Run Complete");
});

test("frequency pagination limits DOM rows, keeps focus, and resets on the next result", async (t) => {
  let runs = 0;
  const app = await mount(t, {
    run_frequency_analysis: () => {
      const prefix = ++runs === 1 ? "first" : "second";
      const entries = Array.from({ length: 205 }, (_, index) => ({ token: `${prefix}-${index + 1}`, count: 1 }));
      return { entries, tokensSeen: entries.length, uniqueTokens: entries.length };
    },
  });
  const panel = app.button("ANALYZE").closest("section");
  app.enter(panel.querySelector("textarea"), "/tmp/source.txt");
  app.button("ANALYZE").click();
  const region = await until(() => panel.querySelector(".freq-table-wrap"), "frequency table rendered");
  const ranks = () => [...region.querySelectorAll("tbody tr")].map((row) => row.cells[0].textContent);
  assert.equal(ranks().length, 100);
  assert.equal(ranks()[0], "1");
  const nav = panel.querySelector(".table-pagination");
  const next = app.button("Next page", nav);
  const previous = app.button("Previous page", nav);
  assert.equal(previous.getAttribute("aria-disabled"), "true");
  next.focus();
  region.scrollTop = 800;
  next.click();
  await until(() => ranks()[0] === "101", "second page starts at absolute rank 101");
  assert.equal(ranks().length, 100);
  assert.equal(region.scrollTop, 0);
  assert.equal(app.window.document.activeElement, next);
  next.click();
  await until(() => ranks()[0] === "201", "last page starts at absolute rank 201");
  assert.equal(ranks().length, 5);
  assert.equal(nav.querySelector('[role="status"]').textContent, "Rows 201–205 of 205");
  assert.equal(next.getAttribute("aria-disabled"), "true");
  assert.equal(app.window.document.activeElement, next);

  app.button("ANALYZE").click();
  await until(() => panel.querySelector("tbody tr")?.textContent.includes("second-1"), "new result opens on first page");
  assert.equal(panel.querySelector('.table-pagination [role="status"]').textContent, "Rows 1–100 of 205");
});

test("per-file pagination shows absolute ranks and exports all rows", async (t) => {
  let exported;
  const app = await mount(t, {
    start_job: () => ({ jobId: 1 }),
    "plugin:dialog|save": () => "/tmp/report.json",
    export_summary_json: ({ req }) => { exported = JSON.parse(req.content); },
  });
  const perFile = Array.from({ length: 205 }, (_, index) => ({ path: `/tmp/file-${index + 1}.txt`, file_bytes: 5, tokens_seen: 1, duplicates: 0, unique_new: 1, filtered_by_length: 0 }));
  await app.startExact();
  await app.completeExact(1, {
    per_file: perFile, ordering: "alphabetical", ordering_effective: "bucket_local_alphabetical",
  });
  assert.match(app.query(".summary-main").textContent, /Alphabetical within each bucket/);
  const table = app.query(".summary-per-file-table");
  assert.equal(table.querySelectorAll("tbody tr").length, 100);
  app.button("Next page", table.parentElement).click();
  await until(() => table.querySelector("tbody td").textContent === "101", "file rows continue numbering across pages");
  assert.match(table.querySelector("tbody tr").textContent, /file-101\.txt/);
  app.button("EXPORT JSON").click();
  await until(() => exported, "export sent with paginated view open");
  assert.equal(exported.summary.ordering, "alphabetical");
  assert.equal(exported.summary.orderingEffective, "bucket_local_alphabetical");
  assert.equal(exported.summary.perFile.length, 205);
  assert.deepEqual(exported.rawSummary.per_file, perFile);
});

test("install uses its approved handle and restart is blocked during a subsequent job", async (t) => {
  let checks = 0;
  const app = await mount(t, {
    get_app_info: () => ({ appName: "Dupli", appVersion: "2.9.11", backendVersion: "2.9.11", updateChannel: "stable" }),
    "plugin:updater|check": () => ++checks === 1
      ? { rid: 11, currentVersion: "2.9.11", version: "2.9.12" }
      : { rid: 22, currentVersion: "2.9.11", version: "3.0.0" },
    "plugin:updater|download_and_install": () => undefined,
    "plugin:resources|close": () => undefined,
    "plugin:process|restart": () => undefined,
    start_job: () => ({ jobId: 1 }),
  });
  app.button("CHECK UPDATES").click();
  (await until(() => app.button("INSTALL UPDATE"), "minor update offered")).click();
  await until(() => app.button("RESTART TO APPLY"), "approved update installed");
  assert.equal(checks, 1);
  assert.deepEqual(app.sent("plugin:updater|download_and_install").map(({ rid }) => rid), [11]);
  await until(() => app.sent("plugin:resources|close").some(({ rid }) => rid === 11), "approved handle released");
  await app.startExact();
  assert.equal(app.button("RESTART TO APPLY").disabled, true);
  app.button("RESTART TO APPLY").click();
  assert.equal(app.sent("plugin:process|restart").length, 0);
  await app.completeExact(1);
  app.button("RESTART TO APPLY").click();
  await until(() => app.sent("plugin:process|restart").length === 1, "idle restart allowed");
});

test("manual update fallback reports the current version even when the run report is open", async (t) => {
  const app = await mount(t, {
    get_app_info: () => ({ appName: "Dupli", appVersion: "2.9.11", backendVersion: "2.9.11", updateChannel: "stable" }),
    "plugin:updater|check": () => { throw new Error("native updater disabled in this build"); },
    start_job: () => ({ jobId: 1 }),
  });
  app.window.fetch = async () => ({ ok: true, json: async () => ({ tag_name: "v2.9.11" }) });
  await app.startExact();
  await app.completeExact(1);

  app.button("CHECK UPDATES").click();
  await until(() => app.query("header [role='status']").textContent.includes("latest version"), "update feedback visible above report");
  assert.ok(app.query(".summary-main"));
});

test("locale updates HTML semantics and reset clears tools without overwriting a typed destination", async (t) => {
  let pendingDefault = null;
  const app = await mount(t, {
    default_output_path: () => pendingDefault ? pendingDefault.promise : defaultPath,
    run_frequency_analysis: () => ({ tokensSeen: 3, uniqueTokens: 1, entries: [{ token: "alpha", count: 3 }] }),
    start_job: () => ({ jobId: 1 }),
  });
  const locale = app.window.document.querySelector("header select");
  app.enter(locale, "ar");
  await until(() => app.window.document.documentElement.lang === "ar", "doc language Arabic");
  assert.equal(app.window.document.documentElement.dir, "rtl");
  assert.equal(app.inputs().dir, "ltr");
  app.enter(locale, "ur");
  await until(() => app.window.document.documentElement.lang === "ur", "doc language Urdu");
  assert.equal(app.window.document.documentElement.dir, "rtl");
  app.enter(locale, "en");
  await until(() => app.window.document.documentElement.dir === "ltr", "doc direction restored");

  const frequency = app.button("ANALYZE").closest("section");
  app.enter(frequency.querySelector("textarea"), "/tmp/alpha.txt");
  app.button("ANALYZE").click();
  await until(() => frequency.textContent.includes("1 unique"), "prior tool result displayed");
  await app.startExact();
  await app.completeExact(1);
  pendingDefault = deferred();
  app.button("RESET").click();
  await until(() => app.inputs(), "fresh form displayed");
  const output = app.query(".drop-zone").closest(".card").querySelector("input");
  app.enter(output, "/tmp/typed-before-default.csv");
  pendingDefault.resolve("/tmp/stale-default.csv");
  await delay(30);
  assert.equal(output.value, "/tmp/typed-before-default.csv");
  assert.equal(app.inputs().value, "");
  assert.equal(app.button("ANALYZE").closest("section").querySelector("textarea").value, "");
  assert.ok(!app.button("ANALYZE").closest("section").textContent.includes("1 unique"));
  assert.ok(app.button("RUN"));
});

test("production output contains independent local language chunks and English starts without loading them", async (t) => {
  const specifiers = [...entrySource.matchAll(chunkImportPattern)].map((match) => match[2]);
  const chunkNames = specifiers.map((value) => value.match(/^\.\/([A-Za-z]+)-/)[1]).sort();
  assert.deepEqual(chunkNames, ["ar", "bn", "es", "fr", "hi", "pt", "ru", "ur", "zhCn"]);
  for (const chunk of specifiers) {
    const dictionaryModule = await import(new URL(chunk, entryUrl));
    assert.ok(Object.values(dictionaryModule).some((dictionary) => typeof dictionary["lang.name"] === "string"));
  }

  const app = await mount(t);
  assert.equal(app.window.document.documentElement.lang, "en");
  assert.deepEqual(app.requestedChunks, []);
  assert.equal(app.query("header select").options.length, 10);
  assert.equal(app.query('option[value="ar"]').textContent, "العربية");
});

test("a saved RTL language applies to the first rendered controls", async (t) => {
  let startingWindow;
  let requestedChunk;
  let firstToolbar;
  const chunkReady = deferred();
  const mounted = mount(t, {}, {
    savedLocale: "ar",
    beforeStart: (window) => {
      startingWindow = window;
      const root = window.document.getElementById("root");
      const observer = new window.MutationObserver(() => {
        const language = root.querySelector(".lang-control");
        if (!language) return;
        firstToolbar = {
          lang: window.document.documentElement.lang,
          dir: window.document.documentElement.dir,
          label: language.querySelector("span").textContent,
        };
        observer.disconnect();
      });
      observer.observe(root, { childList: true, subtree: true });
    },
    importChunk: (url) => {
      requestedChunk = url;
      return chunkReady.promise.then(() => import(url));
    },
  });

  await until(() => requestedChunk, "saved Arabic chunk requested");
  assert.match(requestedChunk.pathname, /\/ar-.*\.js$/);
  assert.equal(startingWindow.document.querySelector("header"), null, "workspace waits for the saved dictionary");
  chunkReady.resolve();
  const app = await mounted;
  assert.deepEqual(firstToolbar, { lang: "ar", dir: "rtl", label: "اللغة" });
  assert.equal(app.query("header select").value, "ar");
  assert.equal(app.requestedChunks.length, 1);
});

test("only the newest language selection updates the renderer and saved choice", async (t) => {
  const arabicReady = deferred();
  const spanishReady = deferred();
  const arabicImported = deferred();
  const app = await mount(t, {}, {
    importChunk: async (url) => {
      if (/\/ar-/.test(url.pathname)) {
        await arabicReady.promise;
        const chunk = await import(url);
        arabicImported.resolve();
        return chunk;
      }
      await spanishReady.promise;
      return import(url);
    },
  });
  const select = app.query("header select");
  app.enter(select, "ar");
  app.enter(select, "es");
  assert.equal(app.window.document.documentElement.lang, "en");
  assert.equal(select.value, "es");

  spanishReady.resolve();
  await until(() => app.window.document.documentElement.lang === "es", "latest language appears as soon as its chunk arrives");
  arabicReady.resolve();
  await arabicImported.promise;
  await delay(20);
  assert.equal(app.window.document.documentElement.lang, "es");
  assert.equal(app.window.document.documentElement.dir, "ltr");
  assert.equal(select.value, "es");
  assert.equal(app.window.localStorage.getItem("dupli.locale"), "es");

  app.enter(select, "ar");
  await until(() => app.window.document.documentElement.dir === "rtl", "previous chunk remains available for future selection");
  assert.equal(app.requestedChunks.length, 2);
});

test("a failed saved-language chunk falls back to English and preserves the preference", async (t) => {
  const errors = [];
  const app = await mount(t, {}, {
    savedLocale: "ur",
    beforeStart: (window) => { window.console.error = (...args) => errors.push(args); },
    importChunk: async () => { throw new Error("test unavailable chunk"); },
  });
  assert.equal(app.window.document.documentElement.lang, "en");
  assert.equal(app.window.document.documentElement.dir, "ltr");
  assert.equal(app.query("header select").value, "en");
  assert.equal(app.window.localStorage.getItem("dupli.locale"), "ur");
  assert.equal(errors.length, 1);
});

test("a missing translated key uses English without changing the active language", async (t) => {
  const app = await mount(t, {}, {
    savedLocale: "es",
    importChunk: async (url) => {
      const module = await import(url);
      const es = { ...module.es };
      delete es["field.language"];
      return { ...module, es };
    },
  });
  assert.equal(app.window.document.documentElement.lang, "es");
  assert.equal(app.query("header .lang-control span").textContent, "Language");
  assert.equal(app.query(".workspace-main h2").textContent, "Entradas");
});

test("a loaded language interpolates the output path into the native overwrite dialog", async (t) => {
  const app = await mount(t, {
    start_job: () => { throw { category: "output_exists", message: "already exists" }; },
    "plugin:dialog|message": () => "Cancel",
  }, { savedLocale: "es" });

  app.enter(app.inputs(), "/tmp/source.txt");
  await until(() => !app.query(".output-card button.primary").disabled, "dedupe ready");
  app.query(".output-card button.primary").click();
  const dialog = await until(() => app.sent("plugin:dialog|message")[0], "native confirmation sent");
  assert.match(dialog.title, /sobrescritura/i);
  assert.match(dialog.message, /archivo de salida/);
  assert.ok(dialog.message.includes(defaultPath));
  assert.ok(!dialog.message.includes("{path}"));
  assert.equal(app.sent("start_job")[0].req.config.output, defaultPath);
});

test("input review removes the chosen occurrence, preserves the page and submits the edited selection", async (t) => {
  const app = await mount(t, { start_job: () => ({ jobId: 1 }) });
  const paths = Array.from({ length: 102 }, (_, i) => `/tmp/folder ${i}/same.txt`);
  paths[100] = paths[0];
  const original = "  " + paths.join("\r\n") + "\n\n";
  app.enter(app.inputs(), original);
  const toggle = app.query("#input-review-toggle");
  toggle.click();
  await until(() => app.query(".input-paths-list li"), "the review is open");
  assert.equal(app.query(".input-paths-list").children.length, 100);
  const region = app.query("#input-paths-view");
  app.button("Next page", region).click();
  const duplicate = await until(() => app.query('[data-input-index="100"]'), "second page");
  assert.equal(duplicate.getAttribute("aria-label"), "Remove " + paths[0]);
  duplicate.click();
  await until(() => app.query(".input-paths-list").children.length === 1, "removal keeps the current page");
  assert.equal(app.query('[data-input-index="100"]').getAttribute("aria-label"), "Remove " + paths[101]);
  assert.equal(app.window.document.activeElement, app.query('[data-input-index="100"]'));
  app.query('[data-input-index="100"]').click();
  await until(() => app.query(".input-paths-list").children.length === 100, "removing the last page clamps the page");
  assert.equal(app.window.document.activeElement, app.query('[data-input-index="99"]'));
  app.button("RUN").click();
  await until(() => app.sent("start_job").length, "the reviewed selection reaches the bridge");
  assert.deepEqual(Array.from(app.sent("start_job")[0].req.config.inputs), paths.slice(0, 100));
});

test("clearing and undoing input paths preserves formatting, and new edits invalidate undo", async (t) => {
  const app = await mount(t);
  const original = "/tmp/one.txt\n\n  /tmp/two words.txt  \n";
  app.enter(app.inputs(), original);
  const toggle = await until(() => app.query("#input-review-toggle"), "review available");
  toggle.click();
  (await until(() => app.button("Clear list"), "can clear input selection")).click();
  await until(() => app.button("RUN").disabled, "empty selection prevents execution");
  app.button("Edit paths").click();
  await until(() => app.window.document.activeElement === app.inputs(), "editing focuses the textarea");
  app.button("Undo").click();
  await until(() => app.inputs().value === original, "original text restored exactly");
  app.query("#input-review-toggle").click();
  (await until(() => app.button("Clear list"), "can clear again")).click();
  (await until(() => app.button("Edit paths"), "edit empty selection")).click();
  await until(() => app.inputs(), "editor restored");
  app.enter(app.inputs(), "/tmp/replacement.txt");
  await until(() => !app.button("Undo"), "a new edit supersedes the previous removal");
  assert.equal(app.output.value, defaultPath);
});

test("editing one auxiliary configuration retires just its result", async (t) => {
  const app = await mount(t, {
    run_frequency_analysis: () => ({ entries: [{ token: "alpha", count: 3 }], tokensSeen: 3, uniqueTokens: 1 }),
    run_fuzzy_cluster: ({ req }) => ({ tokensSeen: 3, exactUnique: 2, clustersFound: 1, elapsedMs: 2, outputPath: req.output }),
    run_set_op: ({ req }) => ({ tokensSeen: 3, uniqueTokens: 2, elapsedMs: 2, outputPath: req.output }),
    "plugin:dialog|save": () => "/tmp/fuzzy-picked.csv",
  });
  const frequency = app.query("#frequency-title").closest("section");
  const fuzzy = app.query("#fuzzy-title").closest("section");
  const set = app.query("#setop-title").closest("section");
  const output = (panel) => panel.querySelector('input[placeholder="Output file"]');

  app.enter(frequency.querySelector("textarea"), "/tmp/source.txt");
  app.button("ANALYZE", frequency).click();
  const frequencyResult = await until(() => frequency.querySelector(".freq-table"), "frequency result shown");

  app.enter(fuzzy.querySelector("textarea"), "/tmp/source.txt");
  app.enter(output(fuzzy), "/tmp/fuzzy.csv");
  app.button("RUN FUZZY CLUSTER", fuzzy).click();
  const fuzzyResult = await until(() => fuzzy.querySelector(".fuzzy-result-line"), "fuzzy result shown");

  app.enter(set.querySelector("#setop-left-inputs"), "/tmp/source.txt");
  app.enter(output(set), "/tmp/set.csv");
  app.button("RUN SET OP", set).click();
  const setResult = await until(() => set.querySelector(".setop-result-line"), "set result shown");

  app.enter(app.inputs(), "/tmp/unrelated-exact-input.txt");
  await until(() => !app.query(".output-card button.primary").disabled, "the exact form edit has applied");
  assert.equal(frequency.querySelector(".freq-table"), frequencyResult);
  assert.equal(fuzzy.querySelector(".fuzzy-result-line"), fuzzyResult);
  assert.equal(set.querySelector(".setop-result-line"), setResult);

  app.enter(frequency.querySelector("#frequency-top-n"), "15");
  await until(() => !frequency.querySelector(".freq-table"), "changing Top N retires the frequency result");
  assert.equal(fuzzy.querySelector(".fuzzy-result-line"), fuzzyResult);
  assert.equal(set.querySelector(".setop-result-line"), setResult);
  assert.equal(fuzzy.querySelectorAll("p.message").length, 1, "fuzzy success appears once");
  assert.equal(set.querySelectorAll("p.message").length, 1, "set success appears once");

  app.button("PICK OUTPUT", fuzzy).click();
  await until(() => output(fuzzy).value === "/tmp/fuzzy-picked.csv", "new fuzzy destination applied");
  assert.equal(fuzzy.querySelector(".fuzzy-result-line"), null);
  assert.equal(set.querySelector(".setop-result-line"), setResult);

  app.enter(set.querySelector("#setop-operation"), "union");
  await until(() => !set.querySelector(".setop-result-line"), "changing the set operator retires its result");
});

test("an old picker response cannot change a running tool's newer request", async (t) => {
  const dialog = deferred();
  const result = deferred();
  const app = await mount(t, {
    "plugin:dialog|save": () => dialog.promise,
    run_fuzzy_cluster: () => result.promise,
  });
  const fuzzy = app.query("#fuzzy-title").closest("section");
  const output = fuzzy.querySelector('input[placeholder="Output file"]');
  app.enter(fuzzy.querySelector("textarea"), "/tmp/source.txt");
  app.enter(output, "/tmp/original.csv");
  app.button("PICK OUTPUT", fuzzy).click();
  await until(() => app.sent("plugin:dialog|save").length === 1, "first dialog pending");

  app.enter(output, "/tmp/newer.csv");
  app.button("RUN FUZZY CLUSTER", fuzzy).click();
  await until(() => app.sent("run_fuzzy_cluster").length === 1, "newer destination sent to engine");
  assert.equal(app.sent("run_fuzzy_cluster")[0].req.output, "/tmp/newer.csv");

  dialog.resolve("/tmp/stale.csv");
  result.resolve({ tokensSeen: 3, exactUnique: 2, clustersFound: 1, elapsedMs: 2, outputPath: "/tmp/newer.csv" });
  await until(() => fuzzy.querySelector(".fuzzy-result-line"), "newer request completed");
  assert.equal(output.value, "/tmp/newer.csv");
});

test("an old exact output dialog cannot overwrite a typed destination or an admitted job", async (t) => {
  const first = deferred();
  const admitted = deferred();
  const resetting = deferred();
  const selections = [first.promise, admitted.promise, resetting.promise];
  let job = 0;
  const app = await mount(t, {
    "plugin:dialog|save": () => selections.shift(),
    start_job: () => ({ jobId: ++job }),
  });
  const output = () => app.query(".drop-zone").closest(".card").querySelector("input");
  const pick = () => app.button("PICK OUTPUT", output().closest("section")).click();

  pick();
  app.enter(output(), "/tmp/typed.csv");
  first.resolve("/tmp/stale-first.csv");
  await delay(30);
  assert.equal(output().value, "/tmp/typed.csv");

  pick();
  await app.startExact();
  admitted.resolve("/tmp/stale-admitted.csv");
  await delay(30);
  assert.equal(app.query(".output-focus-path").textContent, "/tmp/typed.csv");
  await app.completeExact(1);
  app.button("CLOSE REPORT").click();
  await until(() => app.inputs(), "workspace returns");

  pick();
  await app.startExact();
  await app.completeExact(2);
  app.button("RESET").click();
  await until(() => app.inputs() && output().value === defaultPath, "reset restores the default destination");
  resetting.resolve("/tmp/stale-after-reset.csv");
  await delay(30);
  assert.equal(output().value, defaultPath);
});

test("canceling an exact output dialog lets the pending default destination apply", async (t) => {
  const defaultLookup = deferred();
  const dialog = deferred();
  let startingWindow;
  const mounted = mount(t, {
    default_output_path: () => defaultLookup.promise,
    "plugin:dialog|save": () => dialog.promise,
  }, { beforeStart: (window) => { startingWindow = window; } });

  const pick = await until(() => [...startingWindow.document.querySelectorAll(".workspace-main button")]
    .find((button) => button.textContent.trim() === "PICK OUTPUT"), "exact picker mounted before default lookup");
  pick.click();
  dialog.resolve(null);
  defaultLookup.resolve(defaultPath);
  const app = await mounted;
  assert.equal(app.output.value, defaultPath);
});

test("an old checker dialog and query cannot replace the newer loaded list", async (t) => {
  const oldDialog = deferred();
  const oldQuery = deferred();
  const app = await mount(t, {
    "plugin:dialog|open": () => oldDialog.promise,
    load_wordlist_for_checker: ({ path }) => ({ wordCount: path.includes("newer") ? 2 : 1 }),
    check_word: () => oldQuery.promise,
  });
  const path = app.query('input[placeholder="Path to wordlist file..."]');
  const checker = path.closest("section");
  app.enter(path, "/tmp/initial.txt");
  app.button("LOAD", checker).click();
  await until(() => app.button("CHECK", checker), "first list loaded");

  app.button("PICK FILE", checker).click();
  app.enter(app.query('input[placeholder="Enter a word to check..."]'), "alpha");
  app.button("CHECK", checker).click();
  await until(() => app.sent("check_word").length === 1, "old query is pending");

  app.enter(path, "/tmp/newer.txt");
  app.button("LOAD", checker).click();
  await until(() => app.button("CHECK", checker) && checker.textContent.includes("2 words"), "newer list loaded");
  oldDialog.resolve("/tmp/stale-dictionary.txt");
  oldQuery.resolve({ found: true, wordCount: 1 });
  await delay(30);
  assert.equal(path.value, "/tmp/newer.txt");
  assert.equal(checker.querySelector(".checker-found"), null);
  assert.ok(app.button("CHECK", checker));
});

test("a rejected start explains the problem beside Retry until the configuration changes", async (t) => {
  const app = await mount(t, {
    start_job: () => { throw { category: "invalid_input", message: "No compatible files in folder /tmp/empty" }; },
  });
  app.enter(app.inputs(), "/tmp/empty");
  (await until(() => !app.button("RUN").disabled && app.button("RUN"), "Run available")).click();
  const error = await until(() => app.query(".output-card #admission-error"), "admission failure shown near Run");
  assert.match(error.textContent, /No compatible files in folder/);
  assert.equal(app.button("RETRY").getAttribute("aria-describedby"), error.id);
  assert.ok(!app.query(".telemetry").textContent.includes("No compatible files"));
  app.enter(app.inputs(), "/tmp/valid.txt");
  await until(() => !app.query("#admission-error"), "edited settings clear the old rejection");
  assert.equal(app.button("Last report"), undefined);
});

test("a failed report preserves its reason, warning pages and original settings across navigation", async (t) => {
  let exportResult;
  const app = await mount(t, {
    start_job: () => ({ jobId: 1 }),
    "plugin:dialog|save": () => "/tmp/report.json",
    export_summary_json: ({ req }) => { exportResult = JSON.parse(req.content); },
  });
  await app.startExact();
  const reason = "Invalid PDF header in /tmp/source.txt";
  const warnings = Array.from({ length: 205 }, (_, i) => "Warning " + (i + 1));
  app.events.push(jobEvent("error", 1, { message: reason }), jobEvent("summary", 1, { summary: {
    job_id: 1, status: "error", error_message: reason, output_path: defaultPath,
    elapsed_ms: 41, stage_durations_ms: { Planning: 12 }, warnings,
  } }));
  const report = await until(() => app.query(".summary-main"), "failed report shown");
  assert.equal(report.querySelector("#report-outcome-detail").textContent, reason);
  assert.equal(report.querySelector(".summary-hero-value"), null);
  assert.match(report.textContent, /41 ms/);
  assert.match(report.textContent, /12 ms/);
  assert.equal(report.querySelectorAll(".report-warning-list li").length, 100);
  app.button("Next page", report).click();
  await until(() => report.querySelector(".report-warning-list li").textContent === "Warning 101", "next warning page");
  app.button("EXPORT JSON").click();
  await until(() => exportResult, "export received all warnings");
  assert.equal(exportResult.rawSummary.warnings.length, 205);

  app.button("Edit settings").click();
  await until(() => app.inputs()?.value === "/tmp/source.txt", "form restored");
  app.enter(app.inputs(), "/tmp/new.txt");
  app.button("Last report").click();
  await until(() => app.query("#report-outcome-detail")?.textContent === reason, "historical report reopens");
  assert.ok(!app.button("RUN AGAIN"), "prior report cannot run silently with edited settings");
  app.button("Edit settings").click();
  await until(() => app.inputs()?.value === "/tmp/new.txt", "browsing the report preserves edits");
});

test("a late report action cannot overwrite feedback from a later action", async (t) => {
  const oldOpen = deferred();
  const app = await mount(t, {
    start_job: () => ({ jobId: 1 }),
    open_output: async () => {
      await oldOpen.promise;
      throw new Error("stale open failure");
    },
    "plugin:dialog|save": () => "/tmp/current-report.json",
    export_summary_json: () => {},
  });
  await app.startExact();
  await app.completeExact(1, { warnings: ["A formatting warning"] });
  app.button("Warnings (1)").click();
  assert.equal(app.window.document.activeElement, app.query("#report-warnings"));
  app.button("OPEN OUTPUT").click();
  app.button("EXPORT JSON").click();
  const message = await until(() => app.query(".summary-action-message")?.textContent.match(/exported/i)?.[0], "current export confirmed");
  oldOpen.resolve();
  await delay(30);
  assert.ok(app.query(".summary-action-message").textContent.includes(message));
});
