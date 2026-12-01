import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { JSDOM } from "jsdom";

const assets = new URL("../dist/assets/", import.meta.url);
const script = readFileSync(new URL(readdirSync(assets).find((name) => name.endsWith(".js")), assets), "utf8");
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

async function mount(t, commands = {}) {
  const dom = new JSDOM("<!doctype html><html lang='en'><body><div id='root'></div></body></html>", {
    url: "http://localhost",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const { window } = dom;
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
    window, calls, events, intervals, listeners, nativeEvent, query, button, enter, output,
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

  app.button("CLOSE REPORT", summary).click();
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
  interrupted = true;
  const note = app.query("#exact-cancel-status");
  await until(() => note.textContent.includes("Reconnecting"), "running view exposes lost IPC");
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

test("polling is immediate at startup and start, fast until the report, and slow when idle", async (t) => {
  const app = await mount(t, { start_job: () => ({ jobId: 1 }) });
  const cadence = () => [...app.intervals.values()];
  const polled = () => app.sent("next_events").length;
  await until(() => cadence().includes(3_000), "idle polling is installed");
  assert.deepEqual(cadence(), [3_000]);
  assert.equal(polled(), 1);
  await delay(650);
  assert.equal(polled(), 1, "idle does not poll on the active 300 ms cadence");

  await app.startExact();
  assert.ok(polled() >= 2, "start immediately flushes events");
  await until(() => cadence().includes(300), "active polling is installed");
  assert.deepEqual(cadence(), [300]);
  const started = polled();
  await until(() => polled() >= started + 2, "renderer continues polling during the run");

  app.events.push(jobEvent("done", 1));
  await until(() => app.query(".status-done"), "terminal event processed before its report arrives");
  assert.ok(app.query(".app-running"));
  assert.deepEqual(cadence(), [300]);
  app.events.push(jobEvent("summary", 1, { summary: { job_id: 1, status: "success", output_path: defaultPath } }));
  await until(() => app.query(".summary-main") && cadence().includes(3_000), "report returns to idle cadence");
  assert.deepEqual(cadence(), [3_000]);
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
  assert.match(app.query(".summary-main").textContent, /MISSION REPORT/);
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
