import React from "react";
import { createRoot } from "react-dom/client";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { confirm, open, save } from "@tauri-apps/plugin-dialog";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { isSupportedLocale, loadLocale, localeNames, type I18nKey, type Locale, supportedLocales, t } from "./i18n";
import "./styles.css";

type AppInfo = {
  appName: string;
  appVersion: string;
  backendVersion: string;
  updateChannel: string;
};

const GITHUB_LATEST_RELEASE_API = "https://api.github.com/repos/bultodepapas/Dupli-Annihilator-G/releases/latest";
const GITHUB_LATEST_RELEASE_URL = "https://github.com/bultodepapas/Dupli-Annihilator-G/releases/latest";

type GitHubRelease = {
  tag_name: string;
  html_url: string;
  name?: string | null;
  draft?: boolean;
  prerelease?: boolean;
};

type AvailableUpdate = {
  version: string;
  tag: string;
  url: string;
  isMajor: boolean;
};

type UpdateStatus = "idle" | "checking" | "up_to_date" | "available" | "downloading" | "ready_to_restart" | "error";
type UpdaterProgressEvent =
  | { event: "Started"; data: { contentLength?: number } }
  | { event: "Progress"; data: { chunkLength?: number } }
  | { event: "Finished" };

type RuntimeState = {
  isRunning: boolean;
  activeJobId: number | null;
};

type EmittedEvent = {
  topic: string;
  payload: Record<string, unknown>;
};

type AuxiliaryTool = "checker" | "frequency" | "fuzzy" | "set";

type AuxiliaryRequest = {
  id: string;
  registration: Promise<void>;
  cancelRequest: Promise<void> | null;
};

function commandErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}

function commandErrorHasCategory(error: unknown, category: string): boolean {
  return !!error && typeof error === "object" && "category" in error && error.category === category;
}

async function runWithOverwrite<T>(
  path: string,
  allowOverwrite: boolean,
  locale: Locale,
  run: (allowOverwrite: boolean) => Promise<T>,
): Promise<T | undefined> {
  try {
    return await run(allowOverwrite);
  } catch (error) {
    if (allowOverwrite || !commandErrorHasCategory(error, "output_exists")) throw error;
    const confirmed = await confirm(t(locale, "confirm.overwrite.body", { path }), {
      title: t(locale, "confirm.overwrite.title"),
      kind: "warning",
    });
    return confirmed ? run(true) : undefined;
  }
}

function closeUpdate(update: Update | null): void {
  if (update) void update.close().catch(() => null);
}

type ProgressSnapshot = {
  stage: string;
  filesDone: number;
  filesTotal: number;
  stageItemsDone: number;
  stageItemsTotal: number;
  progressPpm: number | null;
  currentInputPath: string | null;
  tokensSeen: number;
  uniqueTokens: number;
  duplicates: number;
  throughputTps: number;
  elapsedMs: number;
  etaMs: number | null;
};

type FileStatsSnapshot = {
  path: string;
  fileBytes: number | null;
  tokensSeen: number;
  duplicates: number;
  uniqueNew: number;
  filteredByLength: number;
};

type RunSummary = {
  raw: Record<string, unknown>;
  jobId: number;
  status: "success" | "error" | "canceled";
  startedAt: string;
  finishedAt: string;
  filesTotal: number;
  filesDone: number;
  tokensSeen: number;
  uniqueTokens: number;
  duplicates: number;
  reductionPct: number;
  uniqPct: number;
  inputBytesTotal: number;
  outputPath: string;
  outputBytes: number;
  mode: string;
  modeEffective: string;
  ordering: string;
  orderingEffective: string;
  diskAlphabeticalMode: string | null;
  diskBuckets: number | null;
  diskRunBytes: number | null;
  trim: boolean;
  dropEmpty: boolean;
  dropLengthMin: number | null;
  dropLengthMax: number | null;
  outputSeparatorRaw: string;
  outputSeparatorPreview: string;
  elapsedMs: number;
  avgThroughputTps: number;
  peakThroughputTps: number | null;
  stageDurationsMs: Record<string, number> | null;
  warnings: string[];
  errorMessage: string | null;
  perFile: FileStatsSnapshot[] | null;
  filteredByLength: number;
};

type RunStatus = "idle" | "running" | "done" | "error" | "canceled";

type FormState = {
  inputsText: string;
  outputPath: string;
  allowOverwrite: boolean;
  separator: string;
  rawSeparator: boolean;
  mode: "auto" | "ram" | "disk";
  ordering: "preserve_first_seen" | "alphabetical" | "unordered_fast";
  diskAlphabeticalMode: "fast_bucket_local" | "global_perfect";
  trim: boolean;
  dropEmpty: boolean;
  dropByLength: boolean;
  dropLengthMin: number | null;
  dropLengthMax: number | null;
  perFileStats: boolean;
  diskBuckets: number | null;
  diskRunBytes: number | null;
  diskSettingsEdited: boolean;
};

const DEFAULT_FORM: FormState = {
  inputsText: "",
  outputPath: "",
  allowOverwrite: false,
  separator: "\\n",
  rawSeparator: false,
  mode: "auto",
  ordering: "preserve_first_seen",
  diskAlphabeticalMode: "fast_bucket_local",
  trim: true,
  dropEmpty: true,
  dropByLength: false,
  dropLengthMin: 1,
  dropLengthMax: 3,
  perFileStats: false,
  diskBuckets: 256,
  diskRunBytes: 256 * 1024 * 1024,
  diskSettingsEdited: false,
};

// Match Config::validate in crates/core/src/config.rs.
const MIN_DISK_BUCKETS = 8;
const MAX_DISK_BUCKETS = 4096;
const MIN_DISK_RUN_BYTES = 1_000_000;

const EXAMPLE_FOLDER = navigator.platform.startsWith("Win") ? "C:\\data\\" : "/tmp/";
const LOCALE_STORAGE_KEY = "dupli.locale";
const INT_FORMAT = new Intl.NumberFormat();

function loadInitialLocale(): Locale {
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (raw && isSupportedLocale(raw)) {
      return raw;
    }
  } catch {
    // Ignore unavailable localStorage.
  }
  return "en";
}

function applyDocumentLocale(locale: Locale): void {
  document.documentElement.lang = locale;
  document.documentElement.dir = locale === "ar" || locale === "ur" ? "rtl" : "ltr";
}

const EMPTY_PROGRESS: ProgressSnapshot = {
  stage: "-",
  filesDone: 0,
  filesTotal: 0,
  stageItemsDone: 0,
  stageItemsTotal: 0,
  progressPpm: null,
  currentInputPath: null,
  tokensSeen: 0,
  uniqueTokens: 0,
  duplicates: 0,
  throughputTps: 0,
  elapsedMs: 0,
  etaMs: null,
};

type SeparatorPreset = {
  label: string;
  value: string;
  raw: boolean;
};

const SEPARATOR_PRESETS: SeparatorPreset[] = [
  { label: "\\n", value: "\\n", raw: false },
  { label: "\\r\\n", value: "\\r\\n", raw: false },
  { label: "\\t", value: "\\t", raw: false },
  { label: ",", value: ",", raw: true },
  { label: ";", value: ";", raw: true },
  { label: "|", value: "|", raw: true },
];

const NEXT_EVENTS_REQ = { req: { maxEvents: 64, timeoutMs: 0 } } as const;
const ACTIVE_EVENTS_REQ = { req: { maxEvents: 64, timeoutMs: 500, progressIntervalMs: 300 } } as const;
const EVENT_RETRY_MS = 300;
const IDLE_POLL_MS = 3_000;

type EventPollResult = { received: boolean; summaryJobIds: number[] };

// ─── Job state management ─────────────────────────────────────────────────────

type JobState = {
  runStatus: RunStatus;
  jobId: number | null;
  progress: ProgressSnapshot;
  message: string;
  lastSummary: RunSummary | null;
  awaitingSummary: boolean;
};

type JobAction =
  | { type: "job_invoke_ok"; jobId: number; message: string }
  | { type: "job_invoke_err"; message: string }
  | { type: "event_job_started"; jobId: number; message: string }
  | { type: "event_progress"; jobId: number; snapshot: Partial<ProgressSnapshot> }
  | { type: "event_stage"; jobId: number; stage: string }
  | { type: "event_finished"; jobId: number; runStatus: "done" | "error" | "canceled"; message: string }
  | { type: "event_summary"; jobId: number; summary: RunSummary; message: string }
  | { type: "summary_wait_expired"; jobId: number }
  | { type: "set_message"; message: string }
  | { type: "reset_job"; message: string }
  | { type: "sync_runtime"; activeJobId: number };

const INITIAL_JOB_STATE: JobState = {
  runStatus: "idle",
  jobId: null,
  progress: EMPTY_PROGRESS,
  message: "",
  lastSummary: null,
  awaitingSummary: false,
};

function jobReducer(state: JobState, action: JobAction): JobState {
  if ("jobId" in action && action.type !== "job_invoke_ok" && action.jobId !== state.jobId) {
    return state;
  }

  switch (action.type) {
    case "job_invoke_ok":
      return {
        runStatus: "running",
        jobId: action.jobId,
        progress: EMPTY_PROGRESS,
        message: action.message,
        lastSummary: null,
        awaitingSummary: false,
      };
    case "job_invoke_err":
      return { ...state, runStatus: state.runStatus === "running" ? "running" : "error", message: action.message };
    case "event_job_started":
      return state.runStatus === "running" ? { ...state, message: action.message } : state;
    case "event_progress":
      return state.runStatus === "running"
        ? { ...state, progress: { ...state.progress, ...action.snapshot } }
        : state;
    case "event_stage":
      if (state.runStatus !== "running") return state;
      return {
        ...state,
        progress: {
          ...state.progress,
          stage: action.stage,
          stageItemsDone: 0,
          stageItemsTotal: 0,
          currentInputPath: null,
          progressPpm: null,
          etaMs: null,
        },
      };
    case "event_finished":
      return state.runStatus === "running"
        ? { ...state, runStatus: action.runStatus, message: action.message, awaitingSummary: state.lastSummary === null }
        : state;
    case "event_summary":
      return {
        ...state,
        runStatus: state.runStatus === "running" ? (action.summary.status === "success" ? "done" : action.summary.status) : state.runStatus,
        message: state.runStatus === "running" ? action.message : state.message,
        lastSummary: action.summary,
        awaitingSummary: false,
      };
    case "summary_wait_expired":
      return { ...state, awaitingSummary: false };
    case "set_message":
      return { ...state, message: action.message };
    case "reset_job":
      return { ...INITIAL_JOB_STATE, message: action.message };
    case "sync_runtime":
      return state.jobId === null
        ? { ...state, runStatus: "running", jobId: action.activeJobId }
        : state;
    default:
      return state;
  }
}

// ─── Utility functions ────────────────────────────────────────────────────────

function parseInputs(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseEscapedSeparator(input: string): string {
  let out = "";
  let i = 0;

  while (i < input.length) {
    const c = input[i];
    if (c !== "\\") {
      out += c;
      i += 1;
      continue;
    }

    const next = input[i + 1];
    if (next === "n") {
      out += "\n";
      i += 2;
      continue;
    }
    if (next === "t") {
      out += "\t";
      i += 2;
      continue;
    }
    if (next === "f") {
      out += "\f";
      i += 2;
      continue;
    }
    if (next === "r") {
      if (input[i + 2] === "n") {
        out += "\r\n";
        i += 3;
      } else {
        out += "\r";
        i += 2;
      }
      continue;
    }
    if (next === "\\") {
      out += "\\";
      i += 2;
      continue;
    }
    if (next === undefined) {
      out += "\\";
      i += 1;
      continue;
    }
    out += `\\${next}`;
    i += 2;
  }

  return out;
}

function resolveSeparator(separator: string, raw: boolean): string {
  return raw ? separator : parseEscapedSeparator(separator);
}

function escapeControlChars(input: string): string {
  return input
    .replace(/\\/g, "\\\\")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/\f/g, "\\f");
}

function asNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function parseRunSummary(raw: Record<string, unknown>): RunSummary | null {
  const status = asString(raw.status) as RunSummary["status"];
  if (status !== "success" && status !== "error" && status !== "canceled") {
    return null;
  }

  const stageDurationsRaw =
    raw.stage_durations_ms && typeof raw.stage_durations_ms === "object"
      ? (raw.stage_durations_ms as Record<string, unknown>)
      : null;
  const stageDurationsMs = stageDurationsRaw
    ? Object.fromEntries(
        Object.entries(stageDurationsRaw).map(([k, v]) => [k, asNumber(v)]),
      )
    : null;

  return {
    raw,
    jobId: asNumber(raw.job_id),
    status,
    startedAt: asString(raw.started_at),
    finishedAt: asString(raw.finished_at),
    filesTotal: asNumber(raw.files_total),
    filesDone: asNumber(raw.files_done),
    tokensSeen: asNumber(raw.tokens_seen),
    uniqueTokens: asNumber(raw.unique_tokens),
    duplicates: asNumber(raw.duplicates),
    reductionPct: asNumber(raw.reduction_pct),
    uniqPct: asNumber(raw.uniq_pct),
    inputBytesTotal: asNumber(raw.input_bytes_total),
    outputPath: asString(raw.output_path),
    outputBytes: asNumber(raw.output_bytes),
    mode: asString(raw.mode),
    modeEffective: asString(raw.mode_effective),
    ordering: asString(raw.ordering),
    orderingEffective: asString(raw.ordering_effective) || asString(raw.ordering),
    diskAlphabeticalMode: raw.disk_alphabetical_mode ? asString(raw.disk_alphabetical_mode) : null,
    diskBuckets: raw.disk_buckets === null || raw.disk_buckets === undefined ? null : asNumber(raw.disk_buckets),
    diskRunBytes:
      raw.disk_run_bytes === null || raw.disk_run_bytes === undefined ? null : asNumber(raw.disk_run_bytes),
    trim: Boolean(raw.trim),
    dropEmpty: Boolean(raw.drop_empty),
    outputSeparatorRaw: asString(raw.output_separator_raw),
    outputSeparatorPreview: asString(raw.output_separator_preview),
    elapsedMs: asNumber(raw.elapsed_ms),
    avgThroughputTps: asNumber(raw.avg_throughput_tps),
    peakThroughputTps:
      raw.peak_throughput_tps === null || raw.peak_throughput_tps === undefined
        ? null
        : asNumber(raw.peak_throughput_tps),
    stageDurationsMs,
    warnings: Array.isArray(raw.warnings) ? raw.warnings.map((w) => String(w)) : [],
    errorMessage: raw.error_message ? asString(raw.error_message) : null,
    dropLengthMin:
      raw.drop_length_min === null || raw.drop_length_min === undefined
        ? null
        : asNumber(raw.drop_length_min),
    dropLengthMax:
      raw.drop_length_max === null || raw.drop_length_max === undefined
        ? null
        : asNumber(raw.drop_length_max),
    perFile: Array.isArray(raw.per_file)
      ? (raw.per_file as Record<string, unknown>[]).map((f) => ({
          path: asString(f.path),
          fileBytes: f.file_bytes === null || f.file_bytes === undefined ? null : asNumber(f.file_bytes),
          tokensSeen: asNumber(f.tokens_seen),
          duplicates: asNumber(f.duplicates),
          uniqueNew: asNumber(f.unique_new),
          filteredByLength: asNumber(f.filtered_by_length),
        }))
      : null,
    filteredByLength: asNumber(raw.filtered_by_length),
  };
}

function formatInt(value: number): string {
  return INT_FORMAT.format(value);
}

function formatPct(value: number): string {
  return `${value.toFixed(2)}%`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "-";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = bytes;
  let idx = 0;
  while (size >= 1024 && idx < units.length - 1) {
    size /= 1024;
    idx += 1;
  }
  const frac = idx === 0 ? 0 : 2;
  return `${size.toFixed(frac)} ${units[idx]}`;
}

function formatElapsed(elapsedMs: number): string {
  const totalMs = Math.max(0, Math.floor(elapsedMs));
  const totalSec = Math.floor(totalMs / 1000);
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  const tenths = Math.floor((totalMs % 1000) / 100);
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${tenths}`;
}

function formatReportDuration(ms: number): string {
  return ms < 1000 ? `${formatInt(ms)} ms` : formatElapsed(ms);
}

function computeProgressPercent(progress: ProgressSnapshot, runStatus: RunStatus): number | null {
  if (runStatus === "done") return 100;
  if (progress.progressPpm !== null) return Math.min(99, progress.progressPpm / 10_000);
  if (progress.stageItemsTotal > 0) {
    return Math.min(99, (progress.stageItemsDone / progress.stageItemsTotal) * 100);
  }
  if (["Tokenizing", "PartitioningBuckets", "GeneratingRuns"].includes(progress.stage)) {
    return progress.filesTotal > 0
      ? Math.min(99, (progress.filesDone / progress.filesTotal) * 100)
      : null;
  }
  return null;
}

function stageLabelKey(stage: string): I18nKey | null {
  switch (stage) {
    case "Planning":
      return "stage.planning";
    case "PartitioningBuckets":
      return "stage.partitioning";
    case "ReducingBuckets":
      return "stage.reducing";
    case "GeneratingRuns":
      return "stage.generating_runs";
    case "MergingRuns":
      return "stage.merging_runs";
    case "ExtractingText":
      return "stage.extracting_text";
    case "Tokenizing":
      return "stage.tokenizing";
    case "Sorting":
      return "stage.sorting";
    case "WritingOutput":
      return "stage.writing_output";
    case "Finalizing":
      return "stage.finalizing";
    default:
      return null;
  }
}

function humanizeStage(stage: string): string {
  const trimmed = stage.trim();
  if (!trimmed) {
    return "-";
  }
  return trimmed
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ");
}

function formatStageLabel(
  stage: string,
  tr: (key: I18nKey, params?: Record<string, string | number>) => string,
): string {
  const key = stageLabelKey(stage);
  return key ? tr(key) : humanizeStage(stage);
}

function runningNarrativeKey(stage: string): I18nKey | null {
  switch (stage) {
    case "ExtractingText":
      return "running.narrative.extracting_text";
    case "Tokenizing":
      return "running.narrative.tokenizing";
    case "Sorting":
      return "running.narrative.sorting";
    case "WritingOutput":
      return "running.narrative.writing_output";
    case "Finalizing":
      return "running.narrative.finalizing";
    case "-":
    case "Planning":
      return "running.subline";
    default:
      return null;
  }
}

function formatIsoLocal(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso || "-";
  }
  return date.toLocaleString();
}

function parseSemver(version: string): { major: number; minor: number; patch: number } | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

function compareSemver(
  a: { major: number; minor: number; patch: number },
  b: { major: number; minor: number; patch: number },
): number {
  if (a.major !== b.major) {
    return a.major - b.major;
  }
  if (a.minor !== b.minor) {
    return a.minor - b.minor;
  }
  return a.patch - b.patch;
}

function isMajorUpgrade(
  latest: { major: number; minor: number; patch: number },
  current: { major: number; minor: number; patch: number },
): boolean {
  return latest.major > current.major;
}

async function resolveManualReleaseFallback(currentVersion: string): Promise<AvailableUpdate | null> {
  const response = await fetch(GITHUB_LATEST_RELEASE_API, {
    headers: {
      Accept: "application/vnd.github+json",
    },
  });
  if (!response.ok) {
    throw new Error(`http_${response.status}`);
  }

  const release = (await response.json()) as GitHubRelease;
  if (release.draft || release.prerelease) {
    return null;
  }

  const latest = parseSemver(release.tag_name);
  const current = parseSemver(currentVersion);
  if (!latest || !current) {
    throw new Error("invalid_semver");
  }
  if (compareSemver(latest, current) <= 0) {
    return null;
  }

  const normalizedVersion = `${latest.major}.${latest.minor}.${latest.patch}`;
  return {
    version: normalizedVersion,
    tag: `v${normalizedVersion}`,
    url: release.html_url || GITHUB_LATEST_RELEASE_URL,
    isMajor: isMajorUpgrade(latest, current),
  };
}

function prettyMode(summary: RunSummary): string {
  if (summary.mode === "auto" && summary.modeEffective) {
    return `AUTO(->${summary.modeEffective.toUpperCase()})`;
  }
  return summary.mode.toUpperCase();
}


type ValidationField = "input-paths" | "output-path" | "disk-buckets" | "disk-run-bytes" |
  "length-minimum" | "length-maximum" | "output-separator";
type ValidationErrors = Partial<Record<ValidationField, string>>;

function validateForm(
  form: FormState,
  inputCount: number,
  tr: (key: I18nKey, params?: Record<string, string | number>) => string,
  numberFormat: Intl.NumberFormat,
): ValidationErrors {
  const errors: ValidationErrors = {};
  if (inputCount === 0) {
    errors["input-paths"] = tr("validation.inputs_required");
  }
  if (form.outputPath.trim().length === 0) {
    errors["output-path"] = tr("validation.output_required");
  }
  if (form.mode !== "ram") {
    if (!integerInRange(form.diskBuckets, MIN_DISK_BUCKETS, MAX_DISK_BUCKETS)) {
      errors["disk-buckets"] = tr("validation.disk_buckets_range", {
        min: numberFormat.format(MIN_DISK_BUCKETS),
        max: numberFormat.format(MAX_DISK_BUCKETS),
      });
    }
    if (!integerInRange(form.diskRunBytes, MIN_DISK_RUN_BYTES, Number.MAX_SAFE_INTEGER)) {
      errors["disk-run-bytes"] = form.diskRunBytes !== null && form.diskRunBytes > Number.MAX_SAFE_INTEGER
        ? tr("validation.disk_run_bytes_max", { max: numberFormat.format(Number.MAX_SAFE_INTEGER) })
        : tr("validation.disk_run_bytes_min", { min: numberFormat.format(MIN_DISK_RUN_BYTES) });
    }
  }
  if (form.dropByLength) {
    const { dropLengthMin: min, dropLengthMax: max } = form;
    const validMin = integerInRange(min, 1, 10);
    const validMax = integerInRange(max, 1, 10);
    if (!validMin) errors["length-minimum"] = tr("validation.word_length_min");
    if (!validMax) errors["length-maximum"] = tr("validation.word_length_max");
    if (validMin && validMax && min > max) {
      errors["length-minimum"] = tr("validation.word_length_range");
    }
  }
  if (form.separator.length === 0) {
    errors["output-separator"] = tr("validation.separator_required");
  }
  return errors;
}

function integerInRange(value: number | null, min: number, max: number): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= min && value <= max;
}

function numericInputValue(input: HTMLInputElement): number | null {
  return Number.isNaN(input.valueAsNumber) ? null : input.valueAsNumber;
}

function validationProps(field: ValidationField, message?: string, hintId?: string) {
  const errorId = message ? `${field}-error` : undefined;
  return {
    "aria-invalid": Boolean(message),
    "aria-describedby": hintId && errorId ? `${hintId} ${errorId}` : hintId ?? errorId,
  };
}

function FieldValidation({ field, message }: { field: ValidationField; message?: string }) {
  return message ? <small id={`${field}-error`} className="field-validation">{message}</small> : null;
}

function statusKey(status: RunStatus): I18nKey {
  switch (status) {
    case "idle":
      return "status.idle";
    case "running":
      return "status.running";
    case "done":
      return "status.done";
    case "error":
      return "status.error";
    case "canceled":
      return "status.canceled";
    default:
      return "status.idle";
  }
}

function runButtonKey(status: RunStatus): I18nKey {
  switch (status) {
    case "done":
      return "button.run_again";
    case "error":
      return "button.retry";
    default:
      return "button.run";
  }
}

function summaryTitleKey(status: RunSummary["status"]): I18nKey {
  switch (status) {
    case "success":
      return "summary.title.success";
    case "error":
      return "summary.title.error";
    case "canceled":
      return "summary.title.canceled";
    default:
      return "summary.title.success";
  }
}

async function resolveDefaultOutputPath(): Promise<string | null> {
  try {
    return await invoke<string>("default_output_path");
  } catch {
    return null;
  }
}

// ─── TelemetryFooter ──────────────────────────────────────────────────────────

type TelemetryFooterProps = {
  progress: ProgressSnapshot;
  runStatus: RunStatus;
  message: string;
  isFocusMode: boolean;
  tr: (key: I18nKey, params?: Record<string, string | number>) => string;
};

const TelemetryFooter = React.memo(function TelemetryFooter({
  progress,
  runStatus,
  message,
  isFocusMode,
  tr,
}: TelemetryFooterProps) {
  const progressPercent = computeProgressPercent(progress, runStatus);
  const stageItemsLabel = tr(progress.stage === "ExtractingText" ? "metric.stage_items" : "metric.stage_progress");

  if (isFocusMode) {
    const primaryMetrics = [
      { label: tr("metric.files"), value: `${formatInt(progress.filesDone)}/${formatInt(progress.filesTotal)}` },
      { label: tr("metric.elapsed"), value: formatElapsed(progress.elapsedMs) },
      { label: tr("metric.eta"), value: progress.etaMs === null ? "-" : formatElapsed(progress.etaMs) },
    ];
    const secondaryMetrics = [
      ...(progress.stageItemsTotal > 0
        ? [{
            label: stageItemsLabel,
            value: `${formatInt(progress.stageItemsDone)}/${formatInt(progress.stageItemsTotal)}`,
          }]
        : []),
      { label: tr("metric.tokens"), value: formatInt(progress.tokensSeen) },
      { label: tr("metric.unique"), value: formatInt(progress.uniqueTokens) },
      { label: tr("metric.duplicates"), value: formatInt(progress.duplicates) },
      { label: tr("metric.tps"), value: formatInt(progress.throughputTps) },
    ];

    return (
      <footer className="telemetry card telemetry-focus">
        <div className="telemetry-focus-shell">
          <h2>{tr("section.telemetry")}</h2>

          <div className="telemetry-primary-grid">
            {primaryMetrics.map((metric) => (
              <div key={metric.label} className="telemetry-metric-card telemetry-metric-card-primary">
                <span>{metric.label}</span>
                <strong>{metric.value}</strong>
              </div>
            ))}
          </div>

          {progressPercent !== null ? (
            <div className="telemetry-progress-meta"><span>{Math.round(progressPercent)}%</span></div>
          ) : null}
          <div
            className="bar-wrap telemetry-focus-bar"
            role="progressbar"
            aria-label={progress.stage === "-" ? tr("section.telemetry") : formatStageLabel(progress.stage, tr)}
            aria-valuenow={progressPercent === null ? undefined : Math.round(progressPercent)}
          >
            <div
              className={`bar${progressPercent === null ? " bar-indeterminate" : ""}`}
              style={progressPercent === null ? undefined : { width: `${progressPercent}%` }}
            />
          </div>

          <div className="telemetry-secondary-grid">
            {secondaryMetrics.map((metric) => (
              <div key={metric.label} className="telemetry-metric-card">
                <span>{metric.label}</span>
                <strong>{metric.value}</strong>
              </div>
            ))}
          </div>

          {progress.currentInputPath ? (
            <p className="telemetry-current-input" title={progress.currentInputPath}>
              <span>{tr("metric.current_input")}:</span> <code dir="ltr">{progress.currentInputPath}</code>
            </p>
          ) : null}
        </div>
      </footer>
    );
  }

  return (
    <footer className="telemetry card">
      <h2>{tr("section.telemetry")}</h2>
      <div className="bar-wrap">
        <div className="bar" style={{ width: `${progressPercent ?? 0}%` }} />
      </div>
      <div className="metrics">
        <div>
          {tr("metric.stage")}: {progress.stage}
        </div>
        <div>
          {tr("metric.files")}: {progress.filesDone}/{progress.filesTotal}
        </div>
        {progress.stageItemsTotal > 0 ? (
          <div>
            {stageItemsLabel}: {progress.stageItemsDone}/{progress.stageItemsTotal}
          </div>
        ) : null}
        <div>
          {tr("metric.tokens")}: {progress.tokensSeen}
        </div>
        <div>
          {tr("metric.unique")}: {progress.uniqueTokens}
        </div>
        <div>
          {tr("metric.duplicates")}: {progress.duplicates}
        </div>
        <div>
          {tr("metric.tps")}: {progress.throughputTps}
        </div>
        <div>
          {tr("metric.elapsed")}: {formatElapsed(progress.elapsedMs)}
        </div>
        <div>
          {tr("metric.eta")}: {progress.etaMs === null ? "-" : formatElapsed(progress.etaMs)}
        </div>
      </div>
      {progress.currentInputPath ? (
        <p className="message">
          {tr("metric.current_input")}: <bdi dir="ltr">{progress.currentInputPath}</bdi>
        </p>
      ) : null}
      <p className="message" role="status" hidden={!message}>{message}</p>
    </footer>
  );
});

// ─── Header ───────────────────────────────────────────────────────────────────

type HeaderProps = {
  locale: Locale;
  localeSelection: Locale;
  updateStatus: UpdateStatus;
  updateMessage: string;
  canCheckForUpdates: boolean;
  availableUpdate: AvailableUpdate | null;
  runStatus: RunStatus;
  isFocusMode: boolean;
  tr: (key: I18nKey, params?: Record<string, string | number>) => string;
  onLocaleChange: (locale: Locale) => void;
  onCheckForUpdates: () => void;
  onReopenReport?: () => void;
};

const Header = React.memo(function Header({
  locale,
  localeSelection,
  updateStatus,
  updateMessage,
  canCheckForUpdates,
  availableUpdate,
  runStatus,
  isFocusMode,
  tr,
  onLocaleChange,
  onCheckForUpdates,
  onReopenReport,
}: HeaderProps) {
  return (
    <header className={`topbar ${isFocusMode ? "topbar-focus" : ""}`}>
      <div>
        <h1>Dupli-Annihilator-G</h1>
        <p className="subtitle" role="status">{updateMessage || tr("app.subtitle")}</p>
      </div>
      <div className="topbar-actions">
        {onReopenReport && <button type="button" className="secondary last-report-button" onClick={onReopenReport}>{tr("button.last_report")}</button>}
        <button
          className="secondary topbar-btn"
          type="button"
          disabled={!canCheckForUpdates || updateStatus === "checking" || updateStatus === "downloading" || updateStatus === "ready_to_restart"}
          onClick={onCheckForUpdates}
        >
          {updateStatus === "checking" ? tr("button.checking_updates") : tr("button.check_updates")}
        </button>
        <label className="lang-control" aria-busy={localeSelection !== locale}>
          <span>{tr("field.language")}</span>
          <select value={localeSelection} onChange={(event) => {
            const selection = event.target.value;
            if (isSupportedLocale(selection)) onLocaleChange(selection);
          }}>
            {supportedLocales.map((loc) => (
              <option key={loc} value={loc} lang={loc}>
                {localeNames[loc]}
              </option>
            ))}
          </select>
        </label>
        {availableUpdate ? (
          <div className="update-pill">{tr("update.available_pill", { version: availableUpdate.tag })}</div>
        ) : null}
        <div className={`status-chip status-${runStatus}`}>{tr(statusKey(runStatus))}</div>
      </div>
    </header>
  );
});

// ─── UpdateBanner ─────────────────────────────────────────────────────────────

type UpdateBannerProps = {
  availableUpdate: AvailableUpdate;
  updateStatus: UpdateStatus;
  updateDownloadPct: number | null;
  appInfo: AppInfo | null;
  updaterInstallReady: boolean;
  workUnavailable: boolean;
  tr: (key: I18nKey, params?: Record<string, string | number>) => string;
  onInstall: () => void;
  onOpenRelease: () => void;
  onCheckForUpdates: () => void;
  onRestart: () => void;
  onDismiss: () => void;
};

const UpdateBanner = React.memo(function UpdateBanner({
  availableUpdate,
  updateStatus,
  updateDownloadPct,
  appInfo,
  updaterInstallReady,
  workUnavailable,
  tr,
  onInstall,
  onOpenRelease,
  onCheckForUpdates,
  onRestart,
  onDismiss,
}: UpdateBannerProps) {
  return (
    <section className="card update-banner toast">
      <div className="toast-header">
        <h2>{tr("update.banner_title", { version: availableUpdate.tag })}</h2>
        <button
          className="toast-close"
          type="button"
          onClick={onDismiss}
          disabled={updateStatus === "downloading" || updateStatus === "ready_to_restart"}
          aria-label={tr("button.dismiss_update")}
        >✕</button>
      </div>
      <p>{tr("update.banner_body", { current: appInfo?.appVersion ?? "-", latest: availableUpdate.tag })}</p>
      {availableUpdate.isMajor ? <p>{tr("update.major_notice")}</p> : null}
      {updateStatus === "downloading" ? (
        <p>{tr("update.download_progress", { pct: Math.round(updateDownloadPct ?? 0) })}</p>
      ) : null}
      <div className="update-actions">
        {updateStatus === "ready_to_restart" ? (
          <button className="primary" type="button" disabled={workUnavailable} onClick={onRestart}>
            {tr("button.restart_to_apply")}
          </button>
        ) : updaterInstallReady && !availableUpdate.isMajor ? (
          <button
            className="primary"
            type="button"
            disabled={workUnavailable || updateStatus === "downloading" || updateStatus === "checking"}
            onClick={onInstall}
          >
            {updateStatus === "downloading" ? tr("button.installing_update") : tr("button.install_update")}
          </button>
        ) : null}
        <button
          className="secondary"
          type="button"
          disabled={updateStatus === "downloading"}
          onClick={onOpenRelease}
        >
          {tr("button.download_update")}
        </button>
        <button
          className="secondary"
          type="button"
          disabled={updateStatus === "checking" || updateStatus === "downloading" || updateStatus === "ready_to_restart"}
          onClick={onCheckForUpdates}
        >
          {tr("button.check_updates")}
        </button>
      </div>
    </section>
  );
});

// ─── SummaryScreen ────────────────────────────────────────────────────────────

const TABLE_PAGE_SIZE = 100;

type PagedRowsProps<Row> = {
  rows: readonly Row[];
  headingId: string;
  keepPageOnEdit?: boolean;
  scrollClassName: string;
  tr: (key: I18nKey, params?: Record<string, string | number>) => string;
  render: (rows: readonly Row[], firstIndex: number) => React.ReactNode;
};

function PagedRows<Row>({ rows, headingId, keepPageOnEdit = false, scrollClassName, tr, render }: PagedRowsProps<Row>) {
  const source = keepPageOnEdit ? null : rows;
  const [selection, setSelection] = React.useState({ source, page: 0 });
  const lastPage = Math.max(0, Math.ceil(rows.length / TABLE_PAGE_SIZE) - 1);
  const page = source === selection.source ? Math.min(selection.page, lastPage) : 0;
  if (selection.source !== source || selection.page !== page) setSelection({ source, page });

  const regionId = React.useId();
  const scrollingRegion = React.useRef<HTMLDivElement>(null);
  const firstIndex = page * TABLE_PAGE_SIZE;
  const endIndex = Math.min(firstIndex + TABLE_PAGE_SIZE, rows.length);
  const atFirstPage = firstIndex === 0;
  const atLastPage = endIndex === rows.length;

  React.useLayoutEffect(() => {
    if (scrollingRegion.current) scrollingRegion.current.scrollTop = 0;
  }, [page, source]);

  return (
    <>
      <div id={regionId} ref={scrollingRegion} className={scrollClassName} role="region" aria-labelledby={headingId} tabIndex={0}>
        {render(rows.slice(firstIndex, endIndex), firstIndex)}
      </div>
      {rows.length > TABLE_PAGE_SIZE && (
        <nav className="button-row table-pagination" aria-labelledby={headingId}>
          <button
            type="button"
            className="secondary"
            aria-controls={regionId}
            aria-disabled={atFirstPage}
            onClick={() => { if (!atFirstPage) setSelection({ source, page: page - 1 }); }}
          >
            {tr("pagination.previous")}
          </button>
          <p className="message" role="status">
            {tr("pagination.rows", { first: formatInt(firstIndex + 1), last: formatInt(endIndex), total: formatInt(rows.length) })}
          </p>
          <button
            type="button"
            className="secondary"
            aria-controls={regionId}
            aria-disabled={atLastPage}
            onClick={() => { if (!atLastPage) setSelection({ source, page: page + 1 }); }}
          >
            {tr("pagination.next")}
          </button>
        </nav>
      )}
    </>
  );
}

type SummaryScreenProps = {
  summary: RunSummary;
  titleRef: React.RefObject<HTMLHeadingElement>;
  message: string;
  matchesSettings: boolean;
  summaryTopStages: Array<[string, number]>;
  summaryStageRows: Array<[string, number]>;
  appInfo: AppInfo | null;
  canRun: boolean;
  starting: boolean;
  workPending: boolean;
  tr: (key: I18nKey, params?: Record<string, string | number>) => string;
  onOpenOutput: () => void;
  onOpenFolder: () => void;
  onCopyReport: () => void;
  onExportJson: () => void;
  onClose: () => void;
  onReset: () => void;
  onRunAgain: () => void;
};

const SummaryScreen = React.memo(function SummaryScreen({
  summary,
  titleRef,
  message,
  matchesSettings,
  summaryTopStages,
  summaryStageRows,
  appInfo,
  canRun,
  starting,
  workPending,
  tr,
  onOpenOutput,
  onOpenFolder,
  onCopyReport,
  onExportJson,
  onClose,
  onReset,
  onRunAgain,
}: SummaryScreenProps) {
  const orderingLabels: Record<string, I18nKey | undefined> = {
    preserve_first_seen: "option.ordering.preserve_first_seen",
    alphabetical: "option.ordering.alphabetical",
    unordered_fast: "option.ordering.unordered_fast",
    bucket_local_first_seen: "ordering.bucket_first",
    bucket_local_alphabetical: "ordering.bucket_alpha",
  };
  const orderingKey = orderingLabels[summary.orderingEffective];
  const displayOrdering = orderingKey ? tr(orderingKey) : humanizeStage(summary.orderingEffective);
  const completed = summary.status === "success";
  const reductionBarWidth = `${Math.min(100, Math.max(0, summary.reductionPct))}%`;

  return (
    <section className="summary-shell">
      <header className="card summary-header">
        <div>
          <h2 id="summary-title" ref={titleRef} tabIndex={-1} aria-describedby={completed ? undefined : "report-outcome-detail"}>
            {tr(summaryTitleKey(summary.status))}
          </h2>
          <p className="subtitle">
            {tr("summary.subline", {
              jobId: summary.jobId,
              timestamp: formatIsoLocal(summary.finishedAt),
              mode: prettyMode(summary),
              ordering: displayOrdering,
            })}
          </p>
        </div>

        {completed && summary.warnings.length > 0 && (
          <button type="button" className="secondary report-warning-link"
            onClick={() => document.getElementById("report-warnings")?.focus()}>
            {tr("summary.warnings_count", { count: formatInt(summary.warnings.length) })}
          </button>
        )}
      </header>

      <div className="summary-body" role="region" aria-labelledby="summary-title" tabIndex={0}>
        {!completed && (
          <section className={`card report-outcome report-outcome-${summary.status}`}>
            <div>
              <h3>{tr("summary.unpublished")}</h3>
              <p id="report-outcome-detail" dir="auto">{summary.errorMessage || tr(summary.status === "canceled" ? "message.canceled" : "fallback.unknown_error")}</p>
            </div>
            <button type="button" className="primary" disabled={workPending} onClick={onClose}>{tr("button.edit_settings")}</button>
          </section>
        )}
        <div className={completed ? "summary-grid" : "summary-grid summary-interrupted"}>
          {completed && <section className="card summary-card">
            <h3>{tr("summary.section.key_results")}</h3>
            <div className="summary-hero-value">{formatInt(summary.uniqueTokens)}</div>
            <div className="summary-hero-label">{tr("summary.metric.unique_output")}</div>
            <div className="summary-kpis">
              <div>
                <strong>{formatInt(summary.tokensSeen)}</strong>
                <span>{tr("summary.metric.total_scanned")}</span>
              </div>
              <div>
                <strong>{formatInt(summary.duplicates)}</strong>
                <span>{tr("summary.metric.duplicates_removed")}</span>
              </div>
              <div>
                <strong>{formatPct(summary.reductionPct)}</strong>
                <span>{tr("summary.metric.reduction")}</span>
              </div>
              <div>
                <strong>{formatPct(summary.uniqPct)}</strong>
                <span>{tr("summary.metric.uniq_rate")}</span>
              </div>
            </div>
            <div className="summary-gauge-wrap">
              <div className="summary-gauge-label">{tr("summary.metric.reduction_ratio")}</div>
              <div className="bar-wrap">
                <div className="bar" style={{ width: reductionBarWidth }} />
              </div>
            </div>
          </section>}

          {/* Card 2: Output + Performance */}
          <section className="card summary-card">
            <h4>{tr("summary.section.output")}</h4>
            <div className="summary-meta-grid">
              <div>{tr("summary.metric.output_path")}</div>
              <code dir="ltr">{summary.outputPath || "-"}</code>
              {completed && <>
                <div>{tr("summary.metric.output_bytes")}</div>
                <div>{formatBytes(summary.outputBytes)}</div>
              </>}
              <div>{tr("summary.metric.separator")}</div>
              <div>
                <code>{summary.outputSeparatorRaw || "-"}</code> ({summary.outputSeparatorPreview || "-"})
              </div>
            </div>

            <h4 style={{ marginTop: "10px" }}>{tr("summary.section.performance")}</h4>
            <div className="summary-meta-grid">
              <div>{tr("summary.metric.elapsed")}</div>
              <div>{formatReportDuration(summary.elapsedMs)}</div>
              <div>{tr("summary.metric.avg_tps")}</div>
              <div>{formatInt(summary.avgThroughputTps)}</div>
              <div>{tr("summary.metric.peak_tps")}</div>
              <div>{summary.peakThroughputTps ? formatInt(summary.peakThroughputTps) : "-"}</div>
              <div>{tr("summary.metric.input_bytes")}</div>
              <div>{formatBytes(summary.inputBytesTotal)}</div>
              <div>{tr("summary.metric.mode_ordering")}</div>
              <div>{prettyMode(summary)} / {displayOrdering}</div>
              <div>{tr("summary.metric.normalization")}</div>
              <div>
                trim={summary.trim ? "on" : "off"} | drop_empty={summary.dropEmpty ? "on" : "off"}
                {summary.dropLengthMin !== null
                  ? ` | drop_length=${summary.dropLengthMin}–${summary.dropLengthMax} (${formatInt(summary.filteredByLength)} filtered)`
                  : ""}
              </div>
              <div>{tr("summary.metric.app_version")}</div>
              <div>{appInfo?.appVersion ?? "-"}</div>
              <div>{tr("summary.metric.backend_version")}</div>
              <div>{appInfo?.backendVersion ?? "-"}</div>
              <div>{tr("summary.metric.update_channel")}</div>
              <div>{appInfo?.updateChannel ?? "stable"}</div>
              {summary.diskAlphabeticalMode ? (
                <>
                  <div>{tr("summary.metric.disk_mode")}</div>
                  <div>{summary.diskAlphabeticalMode}</div>
                </>
              ) : null}
            </div>
          </section>

          {/* Card 3: Timeline + Diagnostics */}
          <section className="card summary-card">
            <details className="summary-timeline" open={summaryTopStages.length > 0}>
              <summary>{tr("summary.section.timeline")}</summary>
              {summaryTopStages.length > 0 ? (
                <div className="summary-stage-table">
                  {summaryTopStages.map(([stage, duration]) => (
                    <div key={stage} className="summary-stage-row summary-stage-top">
                      <span>{formatStageLabel(stage, tr)}</span>
                      <strong>{formatReportDuration(duration)}</strong>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="summary-empty">{tr("summary.no_stage_data")}</div>
              )}
              {summaryStageRows.length > 3 ? (
                <div className="summary-stage-table">
                  {summaryStageRows.slice(3).map(([stage, duration]) => (
                    <div key={stage} className="summary-stage-row">
                      <span>{formatStageLabel(stage, tr)}</span>
                      <span>{formatReportDuration(duration)}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </details>

            <h4 id="report-warnings" tabIndex={-1}>{tr("summary.section.diagnostics")}</h4>
            {summary.warnings.length ? (
              <PagedRows rows={summary.warnings} tr={tr} headingId="report-warnings" scrollClassName="report-warnings"
                render={(rows, first) => (
                  <ul className="warnings report-warning-list">
                    {rows.map((warning, i) => <li key={first + i} dir="auto">{warning}</li>)}
                  </ul>
                )} />
            ) : (
              <p className="summary-empty">{tr("summary.no_warnings")}</p>
            )}
          </section>
        </div>

        {(completed || !!summary.perFile?.length) && (
          <section className="card summary-card">
            <h3 id="per-file-results-title">{tr("summary.section.per_file")}</h3>
            {summary.perFile && summary.perFile.length > 0 ? (
              <PagedRows rows={summary.perFile} headingId="per-file-results-title" scrollClassName="summary-per-file-table" tr={tr} render={(pageRows, start) => (
                <table aria-labelledby="per-file-results-title" style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.85rem" }}>
                  <thead>
                    <tr>
                      <th style={{ textAlign: "end", padding: "0.3rem 0.5rem" }}>{tr("freq.col_rank")}</th>
                      <th style={{ textAlign: "start", padding: "0.3rem 0.5rem" }}>{tr("summary.per_file.file")}</th>
                      <th style={{ textAlign: "end", padding: "0.3rem 0.5rem" }}>{tr("summary.per_file.size")}</th>
                      <th style={{ textAlign: "end", padding: "0.3rem 0.5rem" }}>{tr("summary.per_file.tokens_seen")}</th>
                      <th style={{ textAlign: "end", padding: "0.3rem 0.5rem" }}>{tr("summary.per_file.duplicates")}</th>
                      <th style={{ textAlign: "end", padding: "0.3rem 0.5rem" }}>{tr("summary.per_file.unique_new")}</th>
                      {summary.dropLengthMin !== null && (
                        <th style={{ textAlign: "end", padding: "0.3rem 0.5rem" }}>{tr("summary.per_file.filtered")}</th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {pageRows.map((f, index) => (
                      <tr key={start + index} style={{ borderTop: "1px solid rgba(255,255,255,0.07)" }}>
                        <td style={{ textAlign: "end", padding: "0.3rem 0.5rem" }}>{formatInt(start + index + 1)}</td>
                        <td style={{ padding: "0.3rem 0.5rem", wordBreak: "break-all" }}>
                          <code dir="auto">{f.path}</code>
                        </td>
                        <td style={{ textAlign: "end", padding: "0.3rem 0.5rem" }}>
                          {f.fileBytes !== null ? formatBytes(f.fileBytes) : "—"}
                        </td>
                        <td style={{ textAlign: "end", padding: "0.3rem 0.5rem" }}>{formatInt(f.tokensSeen)}</td>
                        <td style={{ textAlign: "end", padding: "0.3rem 0.5rem" }}>{formatInt(f.duplicates)}</td>
                        <td style={{ textAlign: "end", padding: "0.3rem 0.5rem" }}>{formatInt(f.uniqueNew)}</td>
                        {summary.dropLengthMin !== null && (
                          <td style={{ textAlign: "end", padding: "0.3rem 0.5rem" }}>{formatInt(f.filteredByLength)}</td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )} />
            ) : (
              <div className="summary-empty">{tr("summary.per_file.not_collected")}</div>
            )}
          </section>
        )}
      </div>

      <footer className="card summary-footer">
        <p className="message summary-action-message" role="status" hidden={!message}>{message}</p>
        <div className="button-row">
          <button className="secondary" disabled={summary.status !== "success" || !summary.outputPath} onClick={onOpenOutput}>
            {tr("button.open_output")}
          </button>
          <button className="secondary" disabled={!summary.outputPath} onClick={onOpenFolder}>{tr("button.open_folder")}</button>
          <button className="secondary" onClick={onCopyReport}>{tr("button.copy_report")}</button>
          <button className="secondary" onClick={onExportJson}>{tr("button.export_json")}</button>
          {completed && <button className="secondary" disabled={workPending} onClick={onClose}>{tr("button.close_report")}</button>}
          <button className="secondary" disabled={workPending} onClick={onReset}>{tr("button.reset")}</button>
          {matchesSettings && <button className={completed ? "primary" : "secondary"} disabled={!canRun} aria-busy={starting} onClick={onRunAgain}>
            {tr(starting ? "message.starting" : "button.run_again")}
          </button>}
        </div>
      </footer>
    </section>
  );
});

// ─── InputSection ─────────────────────────────────────────────────────────────

type InputSectionProps = {
  inputsText: string;
  paths: readonly string[];
  outputPath: string;
  inputsError?: string;
  outputError?: string;
  runStatus: RunStatus;
  inputsDragActive: boolean;
  dropZoneRef: React.RefObject<HTMLDivElement>;
  inputPathsRef: React.RefObject<HTMLTextAreaElement>;
  tr: (key: I18nKey, params?: Record<string, string | number>) => string;
  onInputsChange: (value: string) => void;
  onOutputPathChange: (path: string) => void;
  onPickInputFiles: () => void;
  onPickInputFolder: () => void;
  onPickOutputFile: () => void;
};

const InputSection = React.memo(function InputSection({
  inputsText,
  paths,
  outputPath,
  inputsError,
  outputError,
  runStatus,
  inputsDragActive,
  dropZoneRef,
  inputPathsRef,
  tr,
  onInputsChange,
  onOutputPathChange,
  onPickInputFiles,
  onPickInputFolder,
  onPickOutputFile,
}: InputSectionProps) {
  const [reviewing, setReviewing] = React.useState(false);
  const [inputsEdited, setInputsEdited] = React.useState(false);
  const [outputEdited, setOutputEdited] = React.useState(false);
  const visibleInputsError = inputsEdited || reviewing ? inputsError : undefined;
  const visibleOutputError = outputEdited ? outputError : undefined;
  const [undo, setUndo] = React.useState<{ before: string; after: string } | null>(null);
  const focusAfterRemoval = React.useRef<number | null>(null);
  const toggleRef = React.useRef<HTMLButtonElement>(null);
  const focusEditor = React.useRef(false);
  if (undo && undo.after !== inputsText) setUndo(null);

  React.useLayoutEffect(() => {
    if (focusEditor.current) {
      focusEditor.current = false;
      inputPathsRef.current?.focus();
    }
    const index = focusAfterRemoval.current;
    if (index === null) return;
    focusAfterRemoval.current = null;
    const next = Math.min(index, paths.length - 1);
    const button = dropZoneRef.current?.querySelector<HTMLButtonElement>(`[data-input-index="${next}"]`);
    (button ?? toggleRef.current)?.focus();
  }, [paths, reviewing, dropZoneRef, inputPathsRef]);

  function remove(index?: number) {
    const next = index === undefined ? "" : paths.filter((_, i) => i !== index).join("\n");
    setInputsEdited(true);
    setUndo({ before: inputsText, after: next });
    focusAfterRemoval.current = index ?? 0;
    onInputsChange(next);
  }

  return (
    <section className="card">
      <h2>{tr("section.inputs")}</h2>
      <div className="button-row compact">
        <button className="secondary" disabled={runStatus === "running"} onClick={onPickInputFiles}>
          {tr("button.add_files")}
        </button>
        <button className="secondary" disabled={runStatus === "running"} onClick={onPickInputFolder}>
          {tr("button.add_folder")}
        </button>
      </div>
      <div className="field">
        <div className="input-list-heading">
          {reviewing
            ? <span id="input-list-label">{tr("inputs.selected", { count: formatInt(paths.length) })}</span>
            : <label htmlFor="input-paths">{tr("field.inputs")}</label>}
          {(paths.length > 0 || reviewing) && (
            <button id="input-review-toggle" type="button" ref={toggleRef} className="input-list-action"
              aria-controls="input-paths-view" aria-expanded={reviewing}
              aria-describedby={reviewing && visibleInputsError ? "input-paths-error" : undefined}
              onClick={() => {
                focusEditor.current = reviewing;
                setReviewing(!reviewing);
              }}>
              {reviewing ? tr("inputs.edit") : tr("inputs.review", { count: formatInt(paths.length) })}
            </button>
          )}
        </div>
        <div
          id="input-paths-view"
          className={`drop-zone ${inputsDragActive ? "drop-zone-active" : ""}`}
          ref={dropZoneRef}
        >
          {reviewing ? (
            paths.length > 0 && (
              <PagedRows rows={paths} headingId="input-list-label" scrollClassName="input-paths-scroll"
                keepPageOnEdit tr={tr} render={(pagePaths, first) => (
                  <ul className="input-paths-list">
                    {pagePaths.map((path, i) => (
                      <li key={first + i}>
                        <bdi dir="ltr">{path}</bdi>
                        <button type="button" className="input-list-action"
                          data-input-index={first + i} aria-label={tr("inputs.remove_path", { path })}
                          onClick={() => remove(first + i)}>{tr("inputs.remove")}</button>
                      </li>
                    ))}
                  </ul>
                )} />
            )
          ) : (
            <textarea
              dir="ltr"
              id="input-paths"
              ref={inputPathsRef}
              {...validationProps("input-paths", visibleInputsError, "input-drop-hint")}
              value={inputsText}
              onChange={(e) => {
                setInputsEdited(true);
                onInputsChange(e.target.value);
              }}
              rows={8}
              placeholder={`${EXAMPLE_FOLDER}words.txt\n${EXAMPLE_FOLDER}book.pdf`}
            />
          )}
          {((reviewing && paths.length > 0) || undo) && (
            <div className="input-list-actions">
              {reviewing && paths.length > 0 && (
                <button type="button" className="input-list-action" onClick={() => remove()}>{tr("inputs.clear")}</button>
              )}
              {undo && (
                <button type="button" className="input-list-action" onClick={() => {
                  onInputsChange(undo.before);
                  setUndo(null);
                  (inputPathsRef.current ?? toggleRef.current)?.focus();
                }}>{tr("inputs.undo")}</button>
              )}
            </div>
          )}
          <div className="drop-hint" id="input-drop-hint">{tr("hint.drop_files")}</div>
        </div>
        <FieldValidation field="input-paths" message={visibleInputsError} />
      </div>
      <div className="field">
        <label htmlFor="output-path">{tr("field.output")}</label>
        <input
          id="output-path"
          {...validationProps("output-path", visibleOutputError)}
          dir="ltr"
          value={outputPath}
          onChange={(e) => {
            setOutputEdited(true);
            onOutputPathChange(e.target.value);
          }}
          placeholder={`${EXAMPLE_FOLDER}result.txt`}
        />
        <FieldValidation field="output-path" message={visibleOutputError} />
      </div>
      <div className="button-row compact">
        <button className="secondary" disabled={runStatus === "running"} onClick={onPickOutputFile}>
          {tr("button.pick_output")}
        </button>
      </div>
    </section>
  );
});

// ─── ProcessingSection ────────────────────────────────────────────────────────

type ProcessingSectionProps = {
  form: FormState;
  validationErrors: ValidationErrors;
  tr: (key: I18nKey, params?: Record<string, string | number>) => string;
  onFormChange: React.Dispatch<React.SetStateAction<FormState>>;
};

const ProcessingSection = React.memo(function ProcessingSection({
  form,
  validationErrors,
  tr,
  onFormChange,
}: ProcessingSectionProps) {
  return (
    <section className="card">
      <h2>{tr("section.processing")}</h2>
      <div className="row">
        <label className="field" title={tr("tooltip.processing.mode")}>
          <span title={tr("tooltip.processing.mode")}>{tr("field.mode")}</span>
          <select
            title={tr("tooltip.processing.mode")}
            value={form.mode}
            onChange={(e) => onFormChange((f) => ({ ...f, mode: e.target.value as FormState["mode"] }))}
          >
            <option value="auto">{tr("option.mode.auto")}</option>
            <option value="ram">{tr("option.mode.ram")}</option>
            <option value="disk">{tr("option.mode.disk")}</option>
          </select>
        </label>
        <label className="field" title={tr("tooltip.processing.ordering")}>
          <span title={tr("tooltip.processing.ordering")}>{tr("field.ordering")}</span>
          <select
            title={tr("tooltip.processing.ordering")}
            value={form.ordering}
            onChange={(e) =>
              onFormChange((f) => ({ ...f, ordering: e.target.value as FormState["ordering"] }))
            }
          >
            <option value="preserve_first_seen">{tr("option.ordering.preserve_first_seen")}</option>
            <option value="alphabetical">{tr("option.ordering.alphabetical")}</option>
            <option value="unordered_fast">{tr("option.ordering.unordered_fast")}</option>
          </select>
        </label>
      </div>

      {(form.mode === "disk" || (form.mode === "auto" && form.diskSettingsEdited)) && (
        <>
          <label className="field" title={tr("tooltip.processing.disk_alphabetical_mode")}>
            <span title={tr("tooltip.processing.disk_alphabetical_mode")}>
              {tr("field.disk_alphabetical_mode")}
            </span>
            <select
              title={tr("tooltip.processing.disk_alphabetical_mode")}
              value={form.diskAlphabeticalMode}
              onChange={(e) => {
                const diskAlphabeticalMode = e.target.value as FormState["diskAlphabeticalMode"];
                onFormChange((f) => ({
                  ...f,
                  diskAlphabeticalMode,
                  diskSettingsEdited: true,
                }));
              }}
            >
              <option value="fast_bucket_local">{tr("option.disk_mode.fast_bucket_local")}</option>
              <option value="global_perfect">{tr("option.disk_mode.global_perfect")}</option>
            </select>
          </label>

          <div className="row validation-field-row">
            <div className="field" title={tr("tooltip.processing.disk_buckets")}>
              <label htmlFor="disk-buckets">{tr("field.disk_buckets")}</label>
              <input
                id="disk-buckets"
                {...validationProps("disk-buckets", validationErrors["disk-buckets"])}
                title={tr("tooltip.processing.disk_buckets")}
                type="number"
                min={MIN_DISK_BUCKETS}
                max={MAX_DISK_BUCKETS}
                value={form.diskBuckets ?? ""}
                onChange={(e) => {
                  const diskBuckets = numericInputValue(e.target);
                  onFormChange((f) => ({ ...f, diskBuckets, diskSettingsEdited: true }));
                }}
              />
              <FieldValidation field="disk-buckets" message={validationErrors["disk-buckets"]} />
            </div>
            <div className="field" title={tr("tooltip.processing.disk_run_bytes")}>
              <label htmlFor="disk-run-bytes">{tr("field.disk_run_bytes")}</label>
              <input
                id="disk-run-bytes"
                {...validationProps("disk-run-bytes", validationErrors["disk-run-bytes"])}
                title={tr("tooltip.processing.disk_run_bytes")}
                type="number"
                min={MIN_DISK_RUN_BYTES}
                max={Number.MAX_SAFE_INTEGER}
                value={form.diskRunBytes ?? ""}
                onChange={(e) => {
                  const diskRunBytes = numericInputValue(e.target);
                  onFormChange((f) => ({ ...f, diskRunBytes, diskSettingsEdited: true }));
                }}
              />
              <FieldValidation field="disk-run-bytes" message={validationErrors["disk-run-bytes"]} />
            </div>
          </div>
        </>
      )}

      <div className="flags-grid">
        <label title={tr("tooltip.processing.trim")}>
          <input
            title={tr("tooltip.processing.trim")}
            type="checkbox"
            checked={form.trim}
            onChange={(e) => onFormChange((f) => ({ ...f, trim: e.target.checked }))}
          />
          {tr("flag.trim")}
        </label>
        <label title={tr("tooltip.processing.drop_empty")}>
          <input
            title={tr("tooltip.processing.drop_empty")}
            type="checkbox"
            checked={form.dropEmpty}
            onChange={(e) => onFormChange((f) => ({ ...f, dropEmpty: e.target.checked }))}
          />
          {tr("flag.drop_empty")}
        </label>
        <label title={tr("tooltip.processing.drop_length")}>
          <input
            title={tr("tooltip.processing.drop_length")}
            type="checkbox"
            checked={form.dropByLength}
            onChange={(e) => onFormChange((f) => ({ ...f, dropByLength: e.target.checked }))}
          />
          {tr("flag.drop_by_length")}
        </label>
        <label title={tr("tooltip.processing.per_file_stats")}>
          <input
            title={tr("tooltip.processing.per_file_stats")}
            type="checkbox"
            checked={form.perFileStats}
            onChange={(e) => onFormChange((f) => ({ ...f, perFileStats: e.target.checked }))}
          />
          {tr("flag.per_file_stats")}
        </label>
      </div>

      {form.dropByLength && (
        <div className="field" style={{ marginTop: "6px" }} role="group" aria-labelledby="length-filter-label">
          <span id="length-filter-label">{tr("field.word_length_filter")}</span>
          <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
            <input
              id="length-minimum"
              type="number"
              aria-label={tr("field.word_length_min")}
              {...validationProps("length-minimum", validationErrors["length-minimum"])}
              min={1}
              max={10}
              value={form.dropLengthMin ?? ""}
              onChange={(e) => {
                const dropLengthMin = numericInputValue(e.target);
                onFormChange((f) => ({ ...f, dropLengthMin }));
              }}
              style={{ width: "5rem" }}
            />
            <span>–</span>
            <input
              id="length-maximum"
              type="number"
              aria-label={tr("field.word_length_max")}
              {...validationProps("length-maximum", validationErrors["length-maximum"])}
              min={1}
              max={10}
              value={form.dropLengthMax ?? ""}
              onChange={(e) => {
                const dropLengthMax = numericInputValue(e.target);
                onFormChange((f) => ({ ...f, dropLengthMax }));
              }}
              style={{ width: "5rem" }}
            />
          </div>
          <FieldValidation field="length-minimum" message={validationErrors["length-minimum"]} />
          <FieldValidation field="length-maximum" message={validationErrors["length-maximum"]} />
        </div>
      )}
    </section>
  );
});

// ─── OutputSection ────────────────────────────────────────────────────────────

type OutputSectionProps = {
  form: FormState;
  validationErrors: ValidationErrors;
  runStatus: RunStatus;
  activeJobId: number | null;
  appInfo: AppInfo | null;
  progress: ProgressSnapshot;
  canRun: boolean;
  starting: boolean;
  canCancel: boolean;
  cancelRef: React.RefObject<HTMLButtonElement>;
  runFeedback: string;
  separatorPreview: string;
  separatorPreviewVisible: string;
  resolvedSeparator: string;
  isFocusMode: boolean;
  tr: (key: I18nKey, params?: Record<string, string | number>) => string;
  onFormChange: React.Dispatch<React.SetStateAction<FormState>>;
  startFailure: string;
  onStartJob: () => void;
  onCancelJob: () => void;
};

const OutputSection = React.memo(function OutputSection({
  form,
  validationErrors,
  runStatus,
  activeJobId,
  appInfo,
  progress,
  canRun,
  starting,
  canCancel,
  cancelRef,
  runFeedback,
  separatorPreview,
  separatorPreviewVisible,
  resolvedSeparator,
  isFocusMode,
  tr,
  onFormChange,
  onStartJob,
  startFailure,
  onCancelJob,
}: OutputSectionProps) {
  const stageLabel = progress.stage === "-" ? tr("message.starting") : formatStageLabel(progress.stage, tr);
  const narrativeKey = runningNarrativeKey(progress.stage);
  const configToggle = (enabled: boolean) => tr(enabled ? "common.on" : "common.off");

  if (isFocusMode) {
    return (
      <section className="card output-card output-card-focus">
        <div className="output-focus-layout">
          <div className="output-focus-header-grid">
            <div className="output-focus-hero">
              <h2 id="execution-title" className="output-focus-title" aria-live="polite">{stageLabel}</h2>
              {narrativeKey && <p className="output-focus-copy">{tr(narrativeKey)}</p>}
            </div>

            <section className="output-focus-section output-focus-target-shell">
              <div className="output-focus-section-label">{tr("field.output")}</div>
              <div className="output-focus-target">
                <code className="output-focus-path" dir="ltr">{form.outputPath || "-"}</code>
                <p className="output-focus-target-note">{tr("running.locked_hint")}</p>
              </div>
            </section>
          </div>

          <div className="output-focus-columns">
            <section className="output-focus-section output-focus-actions-shell">
              <div className="output-focus-section-label">{tr("running.panel_actions")}</div>
              <div className="output-focus-actions">
                <button
                  ref={cancelRef}
                  className="danger output-cancel-cta"
                  type="button"
                  aria-disabled={!canCancel}
                  aria-describedby="exact-cancel-status"
                  onClick={onCancelJob}
                >
                  {tr("button.cancel")}
                </button>
              </div>
              <p id="exact-cancel-status" className="output-focus-note" role="status">
                {runFeedback || tr("running.cancel_hint")}
              </p>
            </section>

            <section className="output-focus-section output-focus-config-shell">
              <div className="output-focus-section-label">{tr("running.panel_config")}</div>
              <div className="output-config-grid">
                <div className="output-config-item">
                  <span>{tr("field.separator")}</span>
                  <code>{escapeControlChars(resolvedSeparator)}</code>
                </div>
                <div className="output-config-item">
                  <span>{tr("field.raw_separator")}</span>
                  <strong>{configToggle(form.rawSeparator)}</strong>
                </div>
                <div className="output-config-item">
                  <span>{tr("field.allow_overwrite")}</span>
                  <strong>{configToggle(form.allowOverwrite)}</strong>
                </div>
              </div>
              <pre className="separator-preview output-focus-preview">{separatorPreview}</pre>
              <div className="separator-preview-meta output-focus-preview-meta">
                {tr("meta.effective_separator")}: <code>{escapeControlChars(resolvedSeparator)}</code>{" | "}
                {tr("metric.preview_sample")}: <code>{separatorPreviewVisible}</code>
              </div>
            </section>
          </div>
        </div>

        <details className="meta-accordion output-meta-accordion">
          <summary>{tr("meta.app")}</summary>
          <div className="meta">
            <div>
              {tr("meta.app")}: {appInfo?.appName ?? "-"} {appInfo?.appVersion ?? ""}
            </div>
            <div>
              {tr("meta.backend")}: {appInfo?.backendVersion ?? "-"}
            </div>
            <div>
              {tr("meta.update_channel")}: {appInfo?.updateChannel ?? "stable"}
            </div>
            <div>
              {tr("meta.job_id")}: {activeJobId ?? "-"}
            </div>
            <div className="license-notice">
              {tr("meta.license")}
            </div>
          </div>
        </details>
      </section>
    );
  }

  return (
    <section className="card output-card">
      <h2 id="output-title">{tr("section.output")}</h2>
      <div className="field">
        <label htmlFor="output-separator">{tr("field.separator")}</label>
        <input
          id="output-separator"
          {...validationProps("output-separator", validationErrors["output-separator"])}
          value={form.separator}
          onChange={(e) => onFormChange((f) => ({ ...f, separator: e.target.value }))}
          placeholder="\\n"
        />
        <FieldValidation field="output-separator" message={validationErrors["output-separator"]} />
      </div>
      <label className="field">
        <span>{tr("field.separator_presets")}</span>
        <div className="preset-row">
          {SEPARATOR_PRESETS.map((preset) => (
            <button
              key={`${preset.label}:${preset.value}:${preset.raw}`}
              className="secondary preset-btn"
              type="button"
              onClick={() =>
                onFormChange((f) => ({ ...f, separator: preset.value, rawSeparator: preset.raw }))
              }
            >
              {preset.label}
            </button>
          ))}
        </div>
      </label>
      <label className="field">
        <span>{tr("field.separator_preview")}</span>
        <pre className="separator-preview">{separatorPreview}</pre>
        <div className="separator-preview-meta">
          {tr("meta.effective_separator")}: <code>{escapeControlChars(resolvedSeparator)}</code>{" | "}
          {tr("metric.tokens")}: <code>{separatorPreviewVisible}</code>
        </div>
      </label>
      <label className="field checkbox">
        <input
          type="checkbox"
          checked={form.rawSeparator}
          onChange={(e) => onFormChange((f) => ({ ...f, rawSeparator: e.target.checked }))}
        />
        <span>{tr("field.raw_separator")}</span>
      </label>
      <label className="field checkbox">
        <input
          type="checkbox"
          checked={form.allowOverwrite}
          onChange={(e) => onFormChange((f) => ({ ...f, allowOverwrite: e.target.checked }))}
        />
        <span>{tr("field.allow_overwrite")}</span>
      </label>

      {startFailure && <p id="admission-error" className="errors admission-error" role="alert">{startFailure}</p>}
      <div className="button-row">
        <button className="primary" disabled={!canRun} aria-busy={starting}
          aria-describedby={startFailure ? "admission-error" : Object.keys(validationErrors).length > 0 ? "run-requirements" : undefined}
          onClick={onStartJob}>
          {tr(starting ? "message.starting" : runButtonKey(runStatus))}
        </button>
        <button className="danger" disabled={!canCancel} onClick={onCancelJob}>
          {tr("button.cancel")}
        </button>
      </div>
      {Object.keys(validationErrors).length > 0 && (
        <ul id="run-requirements" className="validation-feedback">
          {Object.entries(validationErrors).map(([field, message]) => (
            <li key={field}>
              <a href={`#${field}`} onClick={(event) => {
                event.preventDefault();
                const control = document.getElementById(field);
                if (control) control.focus();
                else if (field === "input-paths") document.getElementById("input-review-toggle")?.click();
              }}>{message}</a>
            </li>
          ))}
        </ul>
      )}

      <details className="meta-accordion">
        <summary>{tr("meta.app")}</summary>
        <div className="meta">
          <div>
            {tr("meta.app")}: {appInfo?.appName ?? "-"} {appInfo?.appVersion ?? ""}
          </div>
          <div>
            {tr("meta.backend")}: {appInfo?.backendVersion ?? "-"}
          </div>
          <div>
            {tr("meta.update_channel")}: {appInfo?.updateChannel ?? "stable"}
          </div>
          <div>
            {tr("meta.job_id")}: {activeJobId ?? "-"}
          </div>
          <div className="license-notice">
            {tr("meta.license")}
          </div>
        </div>
      </details>
    </section>
  );
});

// ─── FuzzyClusterPanel ────────────────────────────────────────────────────────

type FuzzyClusterResult = {
  tokensSeen: number;
  exactUnique: number;
  clustersFound: number;
  elapsedMs: number;
  outputPath: string;
};

type FuzzyClusterPanelProps = {
  inputs: string;
  maxEdit: number;
  outputPath: string;
  status: "idle" | "running" | "done" | "error";
  workUnavailable: boolean;
  cancelControl: React.ReactNode;
  result: FuzzyClusterResult | null;
  message: string;
  tr: (key: I18nKey, params?: Record<string, string | number>) => string;
  onInputsChange: (v: string) => void;
  onMaxEditChange: (v: number) => void;
  onOutputChange: (v: string) => void;
  onPickFiles: () => void;
  onPickOutput: () => void;
  onRun: () => void;
};

const FuzzyClusterPanel = React.memo(function FuzzyClusterPanel({
  inputs,
  maxEdit,
  outputPath,
  status,
  workUnavailable,
  cancelControl,
  result,
  message,
  tr,
  onInputsChange,
  onMaxEditChange,
  onOutputChange,
  onPickFiles,
  onPickOutput,
  onRun,
}: FuzzyClusterPanelProps) {
  const busy = status === "running";
  const canRun = inputs.trim().length > 0 && outputPath.trim().length > 0;

  return (
    <>
      <p className="fuzzy-hint">{tr("fuzzy.hint")}</p>

      <div className="button-row">
        <textarea
          className="path-input fuzzy-inputs-area"
          aria-label={tr("field.inputs")}
          dir="ltr"
          value={inputs}
          onChange={(e) => onInputsChange(e.target.value)}
          placeholder={tr("fuzzy.inputs_placeholder")}
          disabled={busy}
          rows={3}
        />
        <button className="secondary" type="button" onClick={onPickFiles} disabled={busy}>
          {tr("button.add_files")}
        </button>
      </div>

      <div className="button-row" style={{ marginTop: 6 }}>
        <label className="fuzzy-edit-label" htmlFor="fuzzy-edit-distance">{tr("fuzzy.max_edit_label")}</label>
        <input
          id="fuzzy-edit-distance"
          className="fuzzy-edit-input"
          type="number"
          min={1}
          max={10}
          value={maxEdit}
          onChange={(e) => {
            const v = parseInt(e.target.value, 10);
            if (!isNaN(v) && v >= 1 && v <= 10) onMaxEditChange(v);
          }}
          disabled={busy}
        />
      </div>

      <div className="button-row" style={{ marginTop: 6 }}>
        <input
          className="path-input"
          aria-label={tr("field.output")}
          dir="ltr"
          value={outputPath}
          onChange={(e) => onOutputChange(e.target.value)}
          placeholder={tr("setop.output_label")}
          disabled={busy}
        />
        <button className="secondary" type="button" onClick={onPickOutput} disabled={busy}>
          {tr("button.pick_output")}
        </button>
        <button
          className="primary"
          type="button"
          data-tool-action
          onClick={onRun}
          disabled={workUnavailable || !canRun}
        >
          {busy ? tr("fuzzy.running") : tr("fuzzy.run")}
        </button>
        {cancelControl}
      </div>

      {message && (
        <p
          className="message"
          role="status"
          style={{
            color:
              status === "error"
                ? "var(--err, #ffd4d9)"
                : status === "done"
                  ? "var(--ok)"
                  : undefined,
          }}
        >
          {message}
        </p>
      )}

      {result && status === "done" && (
        <p className="message fuzzy-result-line" role="status">
          {tr("fuzzy.result", {
            clusters: result.clustersFound.toLocaleString(),
            exact: result.exactUnique.toLocaleString(),
            seen: result.tokensSeen.toLocaleString(),
            ms: result.elapsedMs,
          })}
        </p>
      )}
    </>
  );
});

// ─── SetOpPanel ───────────────────────────────────────────────────────────────

type SetOpKind = "diff" | "intersect" | "union";

type SetOpResult = {
  uniqueTokens: number;
  tokensSeen: number;
  elapsedMs: number;
  outputPath: string;
};

type SetOpPanelProps = {
  leftInputs: string;
  rightInputs: string;
  op: SetOpKind;
  outputPath: string;
  status: "idle" | "running" | "done" | "error";
  workUnavailable: boolean;
  cancelControl: React.ReactNode;
  result: SetOpResult | null;
  message: string;
  tr: (key: I18nKey, params?: Record<string, string | number>) => string;
  onLeftChange: (v: string) => void;
  onRightChange: (v: string) => void;
  onOpChange: (v: SetOpKind) => void;
  onOutputChange: (v: string) => void;
  onPickFiles: (side: "left" | "right") => void;
  onPickOutput: () => void;
  onRun: () => void;
};

const SetOpPanel = React.memo(function SetOpPanel({
  leftInputs,
  rightInputs,
  op,
  outputPath,
  status,
  workUnavailable,
  cancelControl,
  result,
  message,
  tr,
  onLeftChange,
  onRightChange,
  onOpChange,
  onOutputChange,
  onPickFiles,
  onPickOutput,
  onRun,
}: SetOpPanelProps) {
  const busy = status === "running";
  const canRun = leftInputs.trim().length > 0 && outputPath.trim().length > 0;

  return (
    <>
      <div className="setop-sides">
        <div className="setop-side">
          <label className="setop-side-label" htmlFor="setop-left-inputs">{tr("setop.left_label")}</label>
          <div className="button-row">
            <textarea
              id="setop-left-inputs"
              className="path-input"
              dir="ltr"
              rows={3}
              value={leftInputs}
              onChange={(e) => onLeftChange(e.target.value)}
              placeholder={tr("setop.inputs_placeholder")}
              disabled={busy}
            />
            <button className="secondary" type="button" onClick={() => onPickFiles("left")} disabled={busy}>
              {tr("button.add_files")}
            </button>
          </div>
        </div>
        <div className="setop-side">
          <label className="setop-side-label" htmlFor="setop-right-inputs">{tr("setop.right_label")}</label>
          <div className="button-row">
            <textarea
              id="setop-right-inputs"
              className="path-input"
              dir="ltr"
              rows={3}
              value={rightInputs}
              onChange={(e) => onRightChange(e.target.value)}
              placeholder={tr("setop.inputs_placeholder")}
              disabled={busy}
            />
            <button className="secondary" type="button" onClick={() => onPickFiles("right")} disabled={busy}>
              {tr("button.add_files")}
            </button>
          </div>
        </div>
      </div>

      <div className="button-row" style={{ marginTop: 8 }}>
        <label className="setop-op-label" htmlFor="setop-operation">{tr("setop.op_label")}</label>
        <select
          id="setop-operation"
          className="setop-op-select"
          value={op}
          onChange={(e) => onOpChange(e.target.value as SetOpKind)}
          disabled={busy}
        >
          <option value="diff">{tr("setop.op.diff")}</option>
          <option value="intersect">{tr("setop.op.intersect")}</option>
          <option value="union">{tr("setop.op.union")}</option>
        </select>
      </div>

      <div className="button-row" style={{ marginTop: 6 }}>
        <input
          className="path-input"
          value={outputPath}
          onChange={(e) => onOutputChange(e.target.value)}
          placeholder={tr("setop.output_label")}
          aria-label={tr("setop.output_label")}
          dir="ltr"
          disabled={busy}
        />
        <button className="secondary" type="button" onClick={onPickOutput} disabled={busy}>
          {tr("button.pick_output")}
        </button>
        <button
          className="primary"
          type="button"
          data-tool-action
          onClick={onRun}
          disabled={workUnavailable || !canRun}
        >
          {busy ? tr("setop.running") : tr("setop.run")}
        </button>
        {cancelControl}
      </div>

      {message && (
        <p className="message" role="status" style={{ color: status === "error" ? "var(--err, #ffd4d9)" : status === "done" ? "var(--ok)" : undefined }}>
          {message}
        </p>
      )}

      {result && status === "done" && (
        <p className="message setop-result-line" role="status">
          {tr("setop.result", {
            unique: result.uniqueTokens.toLocaleString(),
            seen: result.tokensSeen.toLocaleString(),
            ms: result.elapsedMs,
          })}
        </p>
      )}
    </>
  );
});

// ─── FrequencyPanel ───────────────────────────────────────────────────────────

type FrequencyEntry = { token: string; count: number };
type FrequencyResponse = {
  entries: FrequencyEntry[];
  tokensSeen: number;
  uniqueTokens: number;
};

type FrequencyPanelProps = {
  freqInputs: string;
  freqTopN: number;
  freqStatus: "idle" | "analyzing" | "done" | "error";
  workUnavailable: boolean;
  cancelControl: React.ReactNode;
  freqResult: FrequencyResponse | null;
  freqMessage: string;
  tr: (key: I18nKey, params?: Record<string, string | number>) => string;
  onInputsChange: (v: string) => void;
  onTopNChange: (v: number) => void;
  onPickFiles: () => void;
  onAnalyze: () => void;
};

const FrequencyPanel = React.memo(function FrequencyPanel({
  freqInputs,
  freqTopN,
  freqStatus,
  workUnavailable,
  cancelControl,
  freqResult,
  freqMessage,
  tr,
  onInputsChange,
  onTopNChange,
  onPickFiles,
  onAnalyze,
}: FrequencyPanelProps) {
  const busy = freqStatus === "analyzing";
  const hasInputs = freqInputs.trim().length > 0;

  return (
    <>
      <div className="button-row">
        <textarea
          className="path-input"
          aria-label={tr("field.inputs")}
          value={freqInputs}
          dir="ltr"
          rows={3}
          onChange={(e) => onInputsChange(e.target.value)}
          placeholder={tr("freq.inputs_placeholder")}
          disabled={busy}
        />
        <button className="secondary" type="button" onClick={onPickFiles} disabled={busy}>
          {tr("button.add_files")}
        </button>
      </div>

      <div className="button-row" style={{ marginTop: 6 }}>
        <label className="freq-topn-label" htmlFor="frequency-top-n">{tr("freq.top_n_label")}</label>
        <input
          id="frequency-top-n"
          className="freq-topn-input"
          type="number"
          min={1}
          max={10000}
          value={freqTopN}
          onChange={(e) => onTopNChange(Math.max(1, Math.min(10000, Math.floor(Number(e.target.value)) || 1)))}
          disabled={busy}
        />
        <button
          className="primary"
          type="button"
          data-tool-action
          onClick={onAnalyze}
          disabled={workUnavailable || !hasInputs}
        >
          {busy ? tr("freq.analyzing") : tr("freq.analyze")}
        </button>
        {cancelControl}
      </div>

      {freqMessage && (
        <p className="message" role="status" style={{ color: freqStatus === "error" ? "var(--err, #ffd4d9)" : undefined }}>
          {freqMessage}
        </p>
      )}

      {freqResult && freqStatus === "done" && (
        <>
          <p id="frequency-results-title" className="message" role="status" style={{ color: "var(--muted)", marginBottom: 6 }}>
            {tr("freq.result_summary", {
              unique: freqResult.uniqueTokens.toLocaleString(),
              seen: freqResult.tokensSeen.toLocaleString(),
            })}
          </p>
          {freqResult.entries.length === 0 ? (
            <p className="summary-empty">{tr("freq.no_results")}</p>
          ) : (
            <PagedRows rows={freqResult.entries} headingId="frequency-results-title" scrollClassName="freq-table-wrap" tr={tr} render={(pageRows, start) => (
              <table className="freq-table" aria-labelledby="frequency-results-title">
                <thead>
                  <tr>
                    <th className="freq-th freq-rank">{tr("freq.col_rank")}</th>
                    <th className="freq-th freq-token">{tr("freq.col_token")}</th>
                    <th className="freq-th freq-count">{tr("freq.col_count")}</th>
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((e, index) => (
                    <tr key={e.token} className="freq-row">
                      <td className="freq-td freq-rank">{formatInt(start + index + 1)}</td>
                      <td className="freq-td freq-token" dir="auto">{e.token}</td>
                      <td className="freq-td freq-count">{e.count.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )} />
          )}
        </>
      )}
    </>
  );
});

// ─── WordCheckerPanel ─────────────────────────────────────────────────────────

type WordCheckerPanelProps = {
  checkerPath: string;
  checkerStatus: "idle" | "loading" | "ready" | "error";
  workUnavailable: boolean;
  cancelControl: React.ReactNode;
  checkerWordCount: number;
  checkerWord: string;
  checkerResult: "found" | "not_found" | null;
  checkerMessage: string;
  tr: (key: I18nKey, params?: Record<string, string | number>) => string;
  onPathChange: (path: string) => void;
  onPickFile: () => void;
  onLoad: () => void;
  onWordChange: (word: string) => void;
  onCheck: () => void;
};

const WordCheckerPanel = React.memo(function WordCheckerPanel({
  checkerPath,
  checkerStatus,
  workUnavailable,
  cancelControl,
  checkerWordCount,
  checkerWord,
  checkerResult,
  checkerMessage,
  tr,
  onPathChange,
  onPickFile,
  onLoad,
  onWordChange,
  onCheck,
}: WordCheckerPanelProps) {
  return (
    <>
      <div className="button-row">
        <input
          className="path-input"
          aria-label={tr("checker.path_placeholder")}
          value={checkerPath}
          dir="ltr"
          onChange={(e) => onPathChange(e.target.value)}
          placeholder={tr("checker.path_placeholder")}
        />
        <button
          className="secondary"
          type="button"
          onClick={onPickFile}
        >
          {tr("button.pick_file")}
        </button>
        <button
          className="primary"
          type="button"
          data-tool-action
          onClick={onLoad}
          disabled={workUnavailable || !checkerPath.trim()}
        >
          {checkerStatus === "loading" ? tr("checker.loading") : tr("checker.load")}
        </button>
        {cancelControl}
      </div>

      {checkerStatus === "ready" && (
        <p className="message" role="status">{tr("checker.ready", { count: checkerWordCount })}</p>
      )}
      {checkerMessage && (
        <p className="message" role="status">{checkerMessage}</p>
      )}

      {checkerStatus === "ready" && (
        <div className="button-row">
          <input
            className="path-input"
            aria-label={tr("checker.word_placeholder")}
            value={checkerWord}
            dir="auto"
            onChange={(e) => onWordChange(e.target.value)}
            placeholder={tr("checker.word_placeholder")}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.repeat) {
                e.preventDefault();
                onCheck();
              }
            }}
          />
          <button
            className="primary"
            type="button"
            onClick={onCheck}
            disabled={!checkerWord.trim()}
          >
            {tr("checker.check")}
          </button>
        </div>
      )}

      {checkerResult === "found" && (
        <p className="message checker-found" role="status">{tr("checker.result_found")}</p>
      )}
      {checkerResult === "not_found" && (
        <p className="message checker-not-found" role="status">{tr("checker.result_not_found")}</p>
      )}
    </>
  );
});

// ─── App ──────────────────────────────────────────────────────────────────────

function App({ initialLocale }: { initialLocale: Locale }) {
  const [{ locale, localeSelection }, setLanguage] = React.useState({
    locale: initialLocale,
    localeSelection: initialLocale,
  });
  const tr = React.useCallback(
    (key: I18nKey, params?: Record<string, string | number>) => t(locale, key, params),
    [locale],
  );
  // Stable ref for locale — lets pollEvents and checkForUpdates use t(localeRef.current, ...)
  // without capturing tr in their closures (which would cause the polling interval to restart
  // every time the user changes the language).
  const localeRef = React.useRef<Locale>(locale);
  const localeRequestRef = React.useRef(0);
  React.useLayoutEffect(() => {
    localeRef.current = locale;
    applyDocumentLocale(locale);
  }, [locale]);

  const [form, setForm] = React.useState<FormState>(DEFAULT_FORM);
  const [appInfo, setAppInfo] = React.useState<AppInfo | null>(null);
  const [jobState, dispatch] = React.useReducer(jobReducer, INITIAL_JOB_STATE);
  const [reportMessage, setReportMessage] = React.useState("");
  const reportActionId = React.useRef(0);
  const beginReportFeedback = React.useCallback(() => {
    const id = ++reportActionId.current;
    return (text: string) => {
      if (id === reportActionId.current) setReportMessage(text);
    };
  }, []);
  const [hiddenReportId, setHiddenReportId] = React.useState<number | null>(null);
  const [submittedForm, setSubmittedForm] = React.useState<FormState | null>(null);
  const [admissionFailure, setAdmissionFailure] = React.useState<{ form: FormState; message: string } | null>(null);
  const [runtimeReady, setRuntimeReady] = React.useState(false);
  const [cancelFeedback, setCancelFeedback] = React.useState<{ jobId: number; message: string; locked: boolean } | null>(null);
  const [telemetryFeedback, setTelemetryFeedback] = React.useState("");
  const [inputsDragActive, setInputsDragActive] = React.useState(false);
  const [pendingOperation, setPendingOperation] = React.useState<"start" | "tool" | null>(null);
  const [activeAuxiliary, setActiveAuxiliary] = React.useState<AuxiliaryTool | null>(null);
  const [auxiliaryCancelPending, setAuxiliaryCancelPending] = React.useState(false);
  const [auxiliaryCancelMessage, setAuxiliaryCancelMessage] = React.useState("");
  const [updateStatus, setUpdateStatus] = React.useState<UpdateStatus>("idle");
  const [updateMessage, setUpdateMessage] = React.useState("");
  const [availableUpdate, setAvailableUpdate] = React.useState<AvailableUpdate | null>(null);
  const [updateDownloadPct, setUpdateDownloadPct] = React.useState<number | null>(null);
  const [updaterInstallReady, setUpdaterInstallReady] = React.useState(false);

  const [checkerPath, setCheckerPath] = React.useState<string>("");
  const [loadedCheckerPath, setLoadedCheckerPath] = React.useState<string | null>(null);
  const [checkerStatus, setCheckerStatus] = React.useState<"idle" | "loading" | "ready" | "error">("idle");
  const [checkerWordCount, setCheckerWordCount] = React.useState<number>(0);
  const [checkerWord, setCheckerWord] = React.useState<string>("");
  const [checkerResult, setCheckerResult] = React.useState<"found" | "not_found" | null>(null);
  const [checkerMessage, setCheckerMessage] = React.useState<string>("");

  const [freqInputs, setFreqInputs] = React.useState<string>("");
  const [freqTopN, setFreqTopN] = React.useState<number>(50);
  const [freqStatus, setFreqStatus] = React.useState<"idle" | "analyzing" | "done" | "error">("idle");
  const [freqResult, setFreqResult] = React.useState<FrequencyResponse | null>(null);
  const [freqMessage, setFreqMessage] = React.useState<string>("");

  const [fuzzyInputs, setFuzzyInputs] = React.useState<string>("");
  const [fuzzyMaxEdit, setFuzzyMaxEdit] = React.useState<number>(1);
  const [fuzzyOutput, setFuzzyOutput] = React.useState<string>("");
  const [fuzzyStatus, setFuzzyStatus] = React.useState<"idle" | "running" | "done" | "error">("idle");
  const [fuzzyResult, setFuzzyResult] = React.useState<FuzzyClusterResult | null>(null);
  const [fuzzyMessage, setFuzzyMessage] = React.useState<string>("");

  const [setopLeft, setSetopLeft] = React.useState<string>("");
  const [setopRight, setSetopRight] = React.useState<string>("");
  const [setopOp, setSetopOp] = React.useState<SetOpKind>("diff");
  const [setopOutput, setSetopOutput] = React.useState<string>("");
  const [setopStatus, setSetopStatus] = React.useState<"idle" | "running" | "done" | "error">("idle");
  const [setopResult, setSetopResult] = React.useState<SetOpResult | null>(null);
  const [setopMessage, setSetopMessage] = React.useState<string>("");

  const [bannerDismissed, setBannerDismissed] = React.useState(false);

  const pollingRef = React.useRef<Promise<EventPollResult | null> | null>(null);
  const pollingErrorRef = React.useRef(false);
  const startPendingRef = React.useRef(false);
  const eventsDuringStart = React.useRef<EmittedEvent[]>([]);
  const cancelingJobRef = React.useRef<number | null>(null);
  const workPendingRef = React.useRef(false);
  const auxiliaryRequestRef = React.useRef<AuxiliaryRequest | null>(null);
  const outputPathRevision = React.useRef(0);
  const outputPickerRequest = React.useRef(0);
  const checkerRevision = React.useRef(0);
  const checkerPickerRequest = React.useRef(0);
  const checkerQueryRevision = React.useRef(0);
  const checkerLoadingRef = React.useRef(false);
  const toolRevisions = React.useRef({ frequency: 0, fuzzy: 0, set: 0 });
  const updateHandleRef = React.useRef<Update | null>(null);
  const updateCheckingRef = React.useRef(false);
  const updateTransitionRef = React.useRef(false);
  const updateRestartReadyRef = React.useRef(false);
  const updateAutoCheckedRef = React.useRef(false);
  const dropZoneRef = React.useRef<HTMLDivElement>(null);
  const inputPathsRef = React.useRef<HTMLTextAreaElement>(null);
  const workspaceMainRef = React.useRef<HTMLDivElement | null>(null);
  const workspaceToolsRef = React.useRef<HTMLDivElement>(null);
  const workspaceFocusRef = React.useRef<HTMLElement>(null);
  const cancelExactRef = React.useRef<HTMLButtonElement>(null);
  const summaryTitleRef = React.useRef<HTMLHeadingElement>(null);
  const previousExactView = React.useRef<"workspace" | "running" | "report">("workspace");
  const auxiliaryCancelRef = React.useRef<HTMLButtonElement>(null);
  const auxiliaryOriginRef = React.useRef<HTMLButtonElement | null>(null);

  // Destructure for convenience in derived values and callbacks.
  const { runStatus, jobId, progress, message: jobMessage, lastSummary, awaitingSummary } = jobState;
  const message = jobMessage || tr("message.idle");
  const activeJobId = runStatus === "running" ? jobId : null;

  const parsedInputs = React.useMemo(() => parseInputs(form.inputsText), [form.inputsText]);
  const validationNumberFormat = React.useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const validationErrors = React.useMemo(
    () => validateForm(form, parsedInputs.length, tr, validationNumberFormat),
    [form, parsedInputs.length, tr, validationNumberFormat],
  );
  const firstValidationError = Object.values(validationErrors)[0];
  const resolvedSeparator = React.useMemo(
    () => resolveSeparator(form.separator, form.rawSeparator),
    [form.separator, form.rawSeparator],
  );
  const separatorPreview = React.useMemo(
    () => ["alpha", "beta", "gamma"].join(resolvedSeparator),
    [resolvedSeparator],
  );
  const separatorPreviewVisible = React.useMemo(
    () => escapeControlChars(separatorPreview),
    [separatorPreview],
  );
  const showSummaryScreen = lastSummary !== null && lastSummary.jobId !== hiddenReportId && runStatus !== "running";
  const matchesSettings = !!lastSummary && !!submittedForm &&
    (Object.keys(submittedForm) as (keyof FormState)[]).every((key) => submittedForm[key] === form[key]);
  const startFailure = admissionFailure?.form === form ? admissionFailure.message : "";
  const summaryStageRows = React.useMemo(() => {
    if (!lastSummary?.stageDurationsMs) {
      return [] as Array<[string, number]>;
    }
    return Object.entries(lastSummary.stageDurationsMs).sort((a, b) => b[1] - a[1]);
  }, [lastSummary]);
  const summaryTopStages = React.useMemo(() => summaryStageRows.slice(0, 3), [summaryStageRows]);

  const workPending = pendingOperation !== null;
  const isFocusMode = runStatus === "running" || awaitingSummary;
  const workUnavailable = workPending || isFocusMode || updateStatus === "downloading";
  const workUnavailableRef = React.useRef(workUnavailable);
  React.useLayoutEffect(() => { workUnavailableRef.current = workUnavailable; }, [workUnavailable]);
  const canRun = !workUnavailable && !firstValidationError;
  const currentCancel = cancelFeedback?.jobId === activeJobId ? cancelFeedback : null;
  const canCancel = activeJobId !== null && !currentCancel?.locked;
  const runFeedback = [awaitingSummary ? message : currentCancel?.message, telemetryFeedback].filter(Boolean).join(" ");
  const exactFormLocked = isFocusMode || pendingOperation === "start";

  const beginWork = React.useCallback((operation: "start" | "tool" = "tool") => {
    if (workPendingRef.current || updateTransitionRef.current || isFocusMode) return false;
    workPendingRef.current = true;
    if (operation === "tool" && document.activeElement instanceof HTMLButtonElement && document.activeElement.hasAttribute("data-tool-action")) {
      auxiliaryOriginRef.current = document.activeElement;
    }
    setPendingOperation(operation);
    setInputsDragActive(false);
    return true;
  }, [isFocusMode]);

  const finishWork = React.useCallback(() => {
    workPendingRef.current = false;
    setPendingOperation(null);
  }, []);

  const runAuxiliary = React.useCallback(async <T,>(
    tool: AuxiliaryTool,
    command: string,
    args: Record<string, unknown>,
  ): Promise<T> => {
    const nonce = crypto.getRandomValues(new Uint32Array(4));
    const id = Array.from(nonce, (part) => part.toString(16).padStart(8, "0")).join("");
    const operation: AuxiliaryRequest = {
      id,
      registration: invoke<void>("prepare_auxiliary_operation", { operationId: id }),
      cancelRequest: null,
    };
    auxiliaryRequestRef.current = operation;
    setActiveAuxiliary(tool);
    setAuxiliaryCancelPending(false);
    setAuxiliaryCancelMessage("");
    try {
      await operation.registration;
      // If Cancel was clicked before the reservation completed, mark the token first.
      if (operation.cancelRequest) await operation.cancelRequest;
      return await invoke<T>(command, { ...args, operationId: id });
    } finally {
      auxiliaryRequestRef.current = null;
      setActiveAuxiliary(null);
    }
  }, []);

  const cancelAuxiliary = React.useCallback(() => {
    const operation = auxiliaryRequestRef.current;
    if (!operation || operation.cancelRequest) return;
    setAuxiliaryCancelPending(true);
    setAuxiliaryCancelMessage(t(localeRef.current, "message.cancel_requested"));
    operation.cancelRequest = operation.registration.then(async () => {
      const response = await invoke<{ acknowledged: boolean }>("cancel_auxiliary_operation", {
        operationId: operation.id,
      });
      if (auxiliaryRequestRef.current === operation && !response.acknowledged) {
        setAuxiliaryCancelMessage("");
      }
    }).catch((error: unknown) => {
      if (auxiliaryRequestRef.current === operation) {
        operation.cancelRequest = null;
        setAuxiliaryCancelPending(false);
        setAuxiliaryCancelMessage(t(localeRef.current, "message.cancel_failed", { detail: commandErrorMessage(error) }));
      }
    });
  }, []);

  const changeInputsText = React.useCallback((inputsText: string) => {
    setForm((previous) => ({ ...previous, inputsText }));
  }, []);

  const changeOutputPath = React.useCallback((outputPath: string) => {
    outputPathRevision.current += 1;
    setForm((prev) => prev.outputPath === outputPath ? prev : { ...prev, outputPath, allowOverwrite: false });
  }, []);

  const loadDefaultOutputPath = React.useCallback(() => {
    const revision = outputPathRevision.current;
    void resolveDefaultOutputPath().then((path) => {
      if (!path || outputPathRevision.current !== revision) return;
      setForm((prev) => (prev.outputPath ? prev : { ...prev, outputPath: path }));
    }).catch(() => null);
  }, []);

  const buildSummaryReport = React.useCallback(
    (summary: RunSummary): string => {
      const lines: string[] = [];
      lines.push("MISSION REPORT");
      lines.push(
        `${summary.status.toUpperCase()} | ${prettyMode(summary)} | ${summary.orderingEffective} | ${summary.diskAlphabeticalMode ?? "-"}`,
      );
      lines.push(`job_id: ${summary.jobId}`);
      lines.push(`finished_at: ${summary.finishedAt}`);
      lines.push(`app_version: ${appInfo?.appVersion ?? "-"}`);
      lines.push(`backend_version: ${appInfo?.backendVersion ?? "-"}`);
      lines.push(`update_channel: ${appInfo?.updateChannel ?? "stable"}`);
      lines.push(`tokens_seen: ${summary.tokensSeen}`);
      lines.push(`unique_tokens: ${summary.uniqueTokens}`);
      lines.push(`duplicates: ${summary.duplicates}`);
      lines.push(`reduction_pct: ${summary.reductionPct}`);
      lines.push(`uniq_pct: ${summary.uniqPct}`);
      lines.push(`elapsed_ms: ${summary.elapsedMs}`);
      lines.push(`avg_throughput_tps: ${summary.avgThroughputTps}`);
      lines.push(`output_path: ${summary.outputPath}`);
      lines.push(`output_bytes: ${summary.outputBytes}`);
      lines.push(`separator_raw: ${summary.outputSeparatorRaw}`);
      lines.push(`separator_preview: ${summary.outputSeparatorPreview}`);
      lines.push(`trim: ${summary.trim ? "on" : "off"}`);
      lines.push(`drop_empty: ${summary.dropEmpty ? "on" : "off"}`);
      if (summary.dropLengthMin !== null) {
        lines.push(`drop_length: ${summary.dropLengthMin}–${summary.dropLengthMax}`);
        lines.push(`filtered_by_length: ${summary.filteredByLength}`);
      }
      if (summary.warnings.length > 0) {
        lines.push("warnings:");
        for (const warning of summary.warnings) {
          lines.push(`- ${warning}`);
        }
      }
      if (summary.errorMessage) {
        lines.push(`error_message: ${summary.errorMessage}`);
      }
      return lines.join("\n");
    },
    [appInfo?.appVersion, appInfo?.backendVersion, appInfo?.updateChannel],
  );

  const mergeInputs = React.useCallback((incoming: string[]) => {
    if (incoming.length === 0) {
      return;
    }
    setForm((prev) => {
      const merged = [...parseInputs(prev.inputsText), ...incoming];
      const deduped = Array.from(new Set(merged));
      return { ...prev, inputsText: deduped.join("\n") };
    });
  }, []);

  const dispatchEvent = React.useCallback((ev: EmittedEvent) => {
    const jobId = ev.payload.job_id;
    if (typeof jobId !== "number" || !Number.isSafeInteger(jobId) || jobId <= 0) return;
    switch (ev.topic) {
      case "job://started": {
        dispatch({
          type: "event_job_started",
          jobId,
          message: t(localeRef.current, "message.job_started"),
        });
        break;
      }
      case "job://stage": {
        dispatch({ type: "event_stage", jobId, stage: String(ev.payload.stage ?? "-") });
        break;
      }
      case "job://progress": {
        const p = ev.payload;
        const snapshot: Partial<ProgressSnapshot> = {};
        if (p.stage != null) snapshot.stage = String(p.stage);
        if (p.files_done != null) snapshot.filesDone = Number(p.files_done);
        if (p.files_total != null) snapshot.filesTotal = Number(p.files_total);
        if (p.stage_items_done != null) snapshot.stageItemsDone = Number(p.stage_items_done);
        if (p.stage_items_total != null) snapshot.stageItemsTotal = Number(p.stage_items_total);
        snapshot.progressPpm = typeof p.progress_ppm === "number" ? p.progress_ppm : null;
        snapshot.currentInputPath =
          p.current_input_path === null || p.current_input_path === undefined
            ? null
            : String(p.current_input_path);
        if (p.tokens_seen != null) snapshot.tokensSeen = Number(p.tokens_seen);
        if (p.unique_tokens != null) snapshot.uniqueTokens = Number(p.unique_tokens);
        if (p.duplicates != null) snapshot.duplicates = Number(p.duplicates);
        if (p.throughput_tps != null) snapshot.throughputTps = Number(p.throughput_tps);
        if (p.elapsed_ms != null) snapshot.elapsedMs = Number(p.elapsed_ms);
        snapshot.etaMs =
          p.eta_ms === null || p.eta_ms === undefined ? null : Number(p.eta_ms);
        dispatch({ type: "event_progress", jobId, snapshot });
        break;
      }
      case "job://done": {
        dispatch({ type: "event_finished", jobId, runStatus: "done", message: t(localeRef.current, "message.done") });
        break;
      }
      case "job://error": {
        dispatch({
          type: "event_finished",
          jobId,
          runStatus: "error",
          message: t(localeRef.current, "message.error", {
            detail: String(ev.payload.message ?? t(localeRef.current, "fallback.unknown_error")),
          }),
        });
        break;
      }
      case "job://canceled": {
        dispatch({ type: "event_finished", jobId, runStatus: "canceled", message: t(localeRef.current, "message.canceled") });
        break;
      }
      case "job://summary": {
        const raw = ev.payload.summary;
        if (!raw || typeof raw !== "object") {
          break;
        }
        const parsed = parseRunSummary(raw as Record<string, unknown>);
        if (!parsed || parsed.jobId !== jobId) {
          break;
        }
        const locale = localeRef.current;
        dispatch({
          type: "event_summary",
          jobId,
          summary: parsed,
          message: parsed.status === "error"
            ? t(locale, "message.error", { detail: parsed.errorMessage ?? t(locale, "fallback.unknown_error") })
            : t(locale, parsed.status === "canceled" ? "message.canceled" : "message.done"),
        });
        return jobId;
      }
      default:
        break;
    }
  }, [dispatch]);

  const pollEvents = React.useCallback((request: typeof NEXT_EVENTS_REQ | typeof ACTIVE_EVENTS_REQ = NEXT_EVENTS_REQ) => {
    if (startPendingRef.current) return null;
    if (pollingRef.current) return pollingRef.current;

    pollingRef.current = (async () => {
      let received = false;
      const summaryJobIds: number[] = [];
      let batch: EmittedEvent[];
      do {
        batch = await invoke<EmittedEvent[]>("next_events", request);
        if (pollingErrorRef.current) {
          pollingErrorRef.current = false;
          setTelemetryFeedback("");
        }
        received ||= batch.length > 0;
        if (startPendingRef.current) {
          eventsDuringStart.current.push(...batch);
          break;
        }
        for (const event of batch) {
          const summaryJobId = dispatchEvent(event);
          if (summaryJobId !== undefined) summaryJobIds.push(summaryJobId);
        }
      } while (request.req.timeoutMs === 0 && batch.length === request.req.maxEvents);
      return { received, summaryJobIds };
    })().catch((error: unknown) => {
      if (!pollingErrorRef.current) {
        console.error("Unable to receive job events", commandErrorMessage(error));
        pollingErrorRef.current = true;
        setTelemetryFeedback(t(localeRef.current, "message.telemetry_disconnected"));
      }
      return null;
    }).finally(() => {
      pollingRef.current = null;
    });
    return pollingRef.current;
  }, [dispatchEvent]);

  React.useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    void invoke<AppInfo>("get_app_info").then((info) => {
      if (!disposed) setAppInfo(info);
    }).catch(() => null);
    loadDefaultOutputPath();
    void invoke<RuntimeState>("get_runtime_state").then((state) => {
      if (!disposed && !startPendingRef.current && state.isRunning && state.activeJobId !== null) {
        outputPickerRequest.current += 1;
        dispatch({ type: "sync_runtime", activeJobId: state.activeJobId });
      }
    }).catch(() => null).then(() => {
      if (disposed) return;
      setRuntimeReady(true);
      pollEvents();
    });
    return () => { disposed = true; };
  }, [loadDefaultOutputPath, pollEvents]);

  React.useEffect(() => {
    if (!runtimeReady) return;
    if (!isFocusMode || jobId === null) {
      const timer = window.setInterval(() => pollEvents(), IDLE_POLL_MS);
      return () => window.clearInterval(timer);
    }

    let disposed = false;
    let timer: number | undefined;
    const hasReport = (result: EventPollResult | null) => result?.summaryJobIds.includes(jobId) === true;
    const next = () => {
      if (disposed) return;
      const started = performance.now();
      const request = pollEvents(ACTIVE_EVENTS_REQ);
      void Promise.resolve(request).then((result) => {
        if (disposed || hasReport(result)) return;
        // A timed-out native wait has already paused. Guard quick empty replies and IPC errors.
        const delay = result === null ? EVENT_RETRY_MS
          : result.received ? 0 : Math.max(0, EVENT_RETRY_MS - (performance.now() - started));
        timer = window.setTimeout(next, delay);
      });
    };
    const current = pollingRef.current;
    if (current) {
      void current.then((result) => {
        if (disposed || hasReport(result)) return;
        if (result === null) timer = window.setTimeout(next, EVENT_RETRY_MS);
        else next();
      });
    } else {
      next();
    }
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [isFocusMode, jobId, pollEvents, runtimeReady]);

  React.useEffect(() => {
    if (!awaitingSummary || jobId === null) return;
    const timer = window.setTimeout(() => dispatch({ type: "summary_wait_expired", jobId }), 5_000);
    return () => window.clearTimeout(timer);
  }, [awaitingSummary, jobId]);

  // ── Event handlers ──────────────────────────────────────────────────────────

  const startJob = React.useCallback(async () => {
    if (firstValidationError) {
      dispatch({
        type: "set_message",
        message: t(localeRef.current, "message.cannot_start", { detail: firstValidationError }),
      });
      return;
    }

    if (!beginWork("start")) return;
    reportActionId.current += 1;
    setAdmissionFailure(null);
    outputPickerRequest.current += 1;
    startPendingRef.current = true;
    const starting = t(localeRef.current, "message.starting");
    dispatch({ type: "set_message", message: starting });
    setReportMessage(starting);

    const config = {
      inputs: parsedInputs,
      output: form.outputPath.trim(),
      outputSeparator: form.separator,
      interpretSeparatorEscapes: !form.rawSeparator,
      mode: form.mode,
      ordering: form.ordering,
      trim: form.trim,
      dropEmpty: form.dropEmpty,
      dropLengthMin: form.dropByLength ? form.dropLengthMin : null,
      dropLengthMax: form.dropByLength ? form.dropLengthMax : null,
      perFileStats: form.perFileStats,
      diskBuckets: form.mode === "ram" ? DEFAULT_FORM.diskBuckets : form.diskBuckets,
      diskAlphabeticalMode: form.diskAlphabeticalMode,
      diskRunBytes: form.mode === "ram" ? DEFAULT_FORM.diskRunBytes : form.diskRunBytes,
    };

    try {
      const res = await runWithOverwrite(config.output, form.allowOverwrite, localeRef.current, (allowOverwrite) =>
        invoke<{ jobId: number }>("start_job", { req: { config: { ...config, allowOverwrite } } }),
      );
      if (!res) {
        const canceled = t(localeRef.current, "message.start_canceled_by_user");
        dispatch({ type: "set_message", message: canceled });
        setReportMessage(canceled);
        return;
      }
      setSubmittedForm(form);
      dispatch({ type: "job_invoke_ok", jobId: res.jobId, message: starting });
      setReportMessage("");
    } catch (err) {
      if (commandErrorHasCategory(err, "busy") || commandErrorHasCategory(err, "job_busy")) {
        const running = await invoke<RuntimeState>("get_runtime_state").catch(() => null);
        if (running?.isRunning && running.activeJobId !== null) {
          setSubmittedForm(null);
          dispatch({ type: "job_invoke_ok", jobId: running.activeJobId, message: t(localeRef.current, "message.job_started") });
          setReportMessage("");
          return;
        }
      }
      const failure = t(localeRef.current, "message.start_failed", { detail: commandErrorMessage(err) });
      setAdmissionFailure({ form, message: failure });
      dispatch({ type: "job_invoke_err", message: failure });
      setReportMessage(failure);
    } finally {
      startPendingRef.current = false;
      // Fast jobs can publish their final result before the admission response reaches the webview.
      const buffered = eventsDuringStart.current;
      eventsDuringStart.current = [];
      buffered.forEach(dispatchEvent);
      finishWork();
      pollEvents();
    }
  }, [beginWork, dispatch, dispatchEvent, finishWork, firstValidationError, form, parsedInputs, pollEvents]);

  const cancelJob = React.useCallback(async () => {
    if (activeJobId === null || cancelingJobRef.current === activeJobId) return;

    cancelingJobRef.current = activeJobId;
    setCancelFeedback({ jobId: activeJobId, message: t(localeRef.current, "message.cancel_requested"), locked: true });
    try {
      const res = await invoke<{ acknowledged: boolean }>("cancel_job", {
        req: { jobId: activeJobId },
      });
      if (!res.acknowledged) setCancelFeedback((prev) => prev?.jobId === activeJobId
        ? { ...prev, message: t(localeRef.current, "message.cancel_unavailable") }
        : prev);
    } catch (err) {
      if (cancelingJobRef.current === activeJobId) cancelingJobRef.current = null;
      setCancelFeedback((prev) => prev?.jobId === activeJobId
        ? { ...prev, message: t(localeRef.current, "message.cancel_failed", { detail: commandErrorMessage(err) }), locked: false }
        : prev);
    }
  }, [activeJobId]);

  const pickInputFiles = React.useCallback(async () => {
    try {
      const selected = await open({
        multiple: true,
        directory: false,
        filters: [
          { name: "All supported", extensions: ["txt", "csv", "tsv", "log", "pdf", "epub"] },
          { name: "PDF", extensions: ["pdf"] },
          { name: "EPUB", extensions: ["epub"] },
          { name: "Text / CSV", extensions: ["txt", "csv", "tsv", "log"] },
        ],
      });
      if (!selected) {
        return;
      }
      const list = Array.isArray(selected) ? selected : [selected];
      if (list.length === 0) {
        return;
      }
      mergeInputs(list);
    } catch (err) {
      dispatch({
        type: "set_message",
        message: t(localeRef.current, "message.input_dialog_failed", { detail: commandErrorMessage(err) }),
      });
    }
  }, [mergeInputs, dispatch]);

  const pickInputFolder = React.useCallback(async () => {
    try {
      const selected = await open({ multiple: false, directory: true });
      if (!selected) return;
      const path = Array.isArray(selected) ? selected[0] : selected;
      if (!path || path.trim().length === 0) return;
      mergeInputs([path]);
    } catch (err) {
      dispatch({
        type: "set_message",
        message: t(localeRef.current, "message.folder_dialog_failed", { detail: commandErrorMessage(err) }),
      });
    }
  }, [mergeInputs, dispatch]);

  React.useEffect(() => {
    if (!isTauri()) return;

    let disposed = false;
    const listener = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (disposed) return;
      const box = dropZoneRef.current?.getBoundingClientRect();
      if (!box || workUnavailableRef.current || workPendingRef.current || payload.type === "leave") {
        setInputsDragActive(false);
        return;
      }

      const x = payload.position.x / window.devicePixelRatio;
      const y = payload.position.y / window.devicePixelRatio;
      const inside = x >= box.left && x < box.right && y >= box.top && y < box.bottom;
      setInputsDragActive(inside && payload.type !== "drop");
      if (inside && payload.type === "drop") mergeInputs(payload.paths);
    });

    const cleanup = () => { void listener.then((unlisten) => unlisten()).catch(() => null); };
    void listener.catch((error: unknown) => {
      if (!disposed) console.error("Unable to listen for native file drops", commandErrorMessage(error));
    });
    return () => {
      disposed = true;
      cleanup();
    };
  }, [mergeInputs]);

  const pickOutputFile = React.useCallback(async () => {
    if (startPendingRef.current) return;
    const request = ++outputPickerRequest.current;
    const revision = outputPathRevision.current;
    const isCurrent = () => request === outputPickerRequest.current && revision === outputPathRevision.current;
    try {
      const selected = await save({
        defaultPath: form.outputPath.trim() || undefined,
        filters: [{ name: "CSV", extensions: ["csv"] }],
      });
      if (!selected || !isCurrent()) {
        return;
      }
      changeOutputPath(selected);
    } catch (err) {
      if (!isCurrent()) return;
      dispatch({
        type: "set_message",
        message: t(localeRef.current, "message.output_dialog_failed", { detail: commandErrorMessage(err) }),
      });
    }
  }, [changeOutputPath, form.outputPath, dispatch]);

  const openSummaryOutput = React.useCallback(async () => {
    if (lastSummary?.status !== "success" || !lastSummary.outputPath) {
      return;
    }
    const feedback = beginReportFeedback();
    try {
      await invoke("open_output", { req: { path: lastSummary.outputPath } });
      feedback("");
    } catch (err) {
      feedback(t(localeRef.current, "message.open_output_failed", { detail: commandErrorMessage(err) }));
    }
  }, [beginReportFeedback, lastSummary]);

  const openSummaryFolder = React.useCallback(async () => {
    if (!lastSummary) {
      return;
    }
    const feedback = beginReportFeedback();
    try {
      await invoke("open_output_folder", { req: { path: lastSummary.outputPath } });
      feedback("");
    } catch (err) {
      feedback(t(localeRef.current, "message.open_output_folder_failed", { detail: commandErrorMessage(err) }));
    }
  }, [beginReportFeedback, lastSummary]);

  const copySummaryReport = React.useCallback(async () => {
    if (!lastSummary) {
      return;
    }
    const feedback = beginReportFeedback();
    try {
      await navigator.clipboard.writeText(buildSummaryReport(lastSummary));
      feedback(t(localeRef.current, "message.report_copied"));
    } catch (err) {
      feedback(t(localeRef.current, "message.copy_report_failed", { detail: commandErrorMessage(err) }));
    }
  }, [beginReportFeedback, lastSummary, buildSummaryReport]);

  const exportSummaryJson = React.useCallback(async () => {
    if (!lastSummary) {
      return;
    }
    const feedback = beginReportFeedback();
    try {
      const defaultName = `run-summary-${lastSummary.jobId}.json`;
      const selected = await save({
        defaultPath: defaultName,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!selected) {
        return;
      }
      const { raw, ...summary } = lastSummary;
      await invoke("export_summary_json", {
        req: {
          path: selected,
          content: JSON.stringify(
            {
              app: {
                name: appInfo?.appName ?? "Dupli-Annihilator-G",
                appVersion: appInfo?.appVersion ?? "-",
                backendVersion: appInfo?.backendVersion ?? "-",
                updateChannel: appInfo?.updateChannel ?? "stable",
              },
              summary,
              rawSummarySchemaVersion: 1,
              rawSummary: raw,
            },
            null,
            2,
          ),
        },
      });
      feedback(t(localeRef.current, "message.summary_exported"));
    } catch (err) {
      feedback(t(localeRef.current, "message.export_summary_failed", { detail: commandErrorMessage(err) }));
    }
  }, [beginReportFeedback, lastSummary, appInfo]);

  const closeSummaryReport = React.useCallback(() => {
    reportActionId.current += 1;
    setHiddenReportId(lastSummary?.jobId ?? null);
    setReportMessage("");
  }, [lastSummary]);

  const reopenReport = React.useCallback(() => {
    setHiddenReportId(null);
    setReportMessage("");
  }, []);

  const resetApp = React.useCallback(() => {
    reportActionId.current += 1;
    setSubmittedForm(null);
    setHiddenReportId(null);
    setAdmissionFailure(null);
    dispatch({ type: "reset_job", message: t(localeRef.current, "message.idle") });
    setReportMessage("");
    setInputsDragActive(false);
    outputPathRevision.current += 1;
    setForm(DEFAULT_FORM);
    loadDefaultOutputPath();
    checkerRevision.current += 1;
    checkerQueryRevision.current += 1;
    setCheckerPath("");
    setLoadedCheckerPath(null);
    setCheckerStatus("idle");
    setCheckerWordCount(0);
    setCheckerWord("");
    setCheckerResult(null);
    setCheckerMessage("");

    toolRevisions.current.frequency += 1;
    setFreqInputs("");
    setFreqTopN(50);
    setFreqStatus("idle");
    setFreqResult(null);
    setFreqMessage("");

    toolRevisions.current.fuzzy += 1;
    setFuzzyInputs("");
    setFuzzyMaxEdit(1);
    setFuzzyOutput("");
    setFuzzyStatus("idle");
    setFuzzyResult(null);
    setFuzzyMessage("");

    toolRevisions.current.set += 1;
    setSetopLeft("");
    setSetopRight("");
    setSetopOp("diff");
    setSetopOutput("");
    setSetopStatus("idle");
    setSetopResult(null);
    setSetopMessage("");
  }, [dispatch, loadDefaultOutputPath]);

  // checkForUpdates uses localeRef so it doesn't depend on tr — stable as long as appVersion is stable.
  const checkForUpdates = React.useCallback(async (reportFeedback = true) => {
    if (!appInfo?.appVersion || updateCheckingRef.current || updateTransitionRef.current || updateRestartReadyRef.current) {
      return;
    }

    const announce = (message: string) => { if (reportFeedback) setUpdateMessage(message); };
    updateCheckingRef.current = true;
    closeUpdate(updateHandleRef.current);
    updateHandleRef.current = null;
    setUpdaterInstallReady(false);
    setUpdateStatus("checking");
    announce(t(localeRef.current, "message.update_checking"));

    let candidate: Update | null = null;
    try {
      const current = parseSemver(appInfo.appVersion);
      if (!current) {
        throw new Error("invalid_semver");
      }
      candidate = await check();

      if (candidate) {
        const latest = parseSemver(candidate.version);
        if (!latest) {
          throw new Error("invalid_update_semver");
        }
        const normalizedVersion = `${latest.major}.${latest.minor}.${latest.patch}`;
        const majorUpgrade = isMajorUpgrade(latest, current);
        if (!majorUpgrade) {
          updateHandleRef.current = candidate;
          candidate = null;
        }
        setBannerDismissed(false);
        setAvailableUpdate({
          version: normalizedVersion,
          tag: `v${normalizedVersion}`,
          url: GITHUB_LATEST_RELEASE_URL,
          isMajor: majorUpgrade,
        });
        setUpdateStatus("available");
        setUpdaterInstallReady(!majorUpgrade);
        if (majorUpgrade) {
          announce(t(localeRef.current, "message.update_major_manual_only", { version: normalizedVersion }));
        } else {
          announce(t(localeRef.current, "message.update_available", { version: normalizedVersion }));
        }
      } else {
        setAvailableUpdate(null);
        setUpdateStatus("up_to_date");
        setUpdaterInstallReady(false);
        announce(t(localeRef.current, "message.update_up_to_date", { version: appInfo.appVersion }));
      }
    } catch (err) {
      try {
        const fallbackUpdate = await resolveManualReleaseFallback(appInfo.appVersion);
        if (fallbackUpdate) {
          setBannerDismissed(false);
          setAvailableUpdate(fallbackUpdate);
          setUpdateStatus("available");
          announce(fallbackUpdate.isMajor
            ? t(localeRef.current, "message.update_major_manual_only", { version: fallbackUpdate.version })
            : t(localeRef.current, "message.update_available", { version: fallbackUpdate.version }));
        } else {
          setAvailableUpdate(null);
          setUpdateStatus("up_to_date");
          announce(t(localeRef.current, "message.update_up_to_date", { version: appInfo.appVersion }));
        }
        return;
      } catch {
        // Fall through to the generic error state below.
      }

      setUpdateStatus("error");
      setAvailableUpdate(null);
      announce(t(localeRef.current, "message.update_check_failed", { detail: commandErrorMessage(err) }));
    } finally {
      closeUpdate(candidate);
      updateCheckingRef.current = false;
    }
  }, [appInfo?.appVersion]);

  const openLatestReleasePage = React.useCallback(async () => {
    const targetUrl = availableUpdate?.url ?? GITHUB_LATEST_RELEASE_URL;
    try {
      await invoke("open_external_url", { req: { url: targetUrl } });
    } catch (err) {
      setUpdateMessage(t(localeRef.current, "message.open_release_failed", { detail: commandErrorMessage(err) }));
    }
  }, [availableUpdate]);

  const installAvailableUpdate = React.useCallback(async () => {
    const update = updateHandleRef.current;
    if (!availableUpdate || availableUpdate.isMajor || !update || updateCheckingRef.current || updateTransitionRef.current) return;
    if (isFocusMode || workPendingRef.current) {
      setUpdateMessage(t(localeRef.current, "message.update_install_blocked_running"));
      return;
    }

    updateTransitionRef.current = true;
    try {
      const runtime = await invoke<RuntimeState>("get_runtime_state");
      if (runtime.isRunning) {
        setUpdateMessage(t(localeRef.current, "message.update_install_blocked_running"));
        return;
      }
      updateHandleRef.current = null;
      setUpdaterInstallReady(false);
      setUpdateStatus("downloading");
      setUpdateDownloadPct(0);
      setUpdateMessage(t(localeRef.current, "message.update_installing", { version: availableUpdate.version }));

      let downloaded = 0;
      let contentLength = 0;
      await update.downloadAndInstall((event: UpdaterProgressEvent) => {
        switch (event.event) {
          case "Started":
            contentLength = Number(event.data.contentLength ?? 0);
            downloaded = 0;
            setUpdateDownloadPct(0);
            break;
          case "Progress":
            downloaded += Number(event.data.chunkLength ?? 0);
            if (contentLength > 0) {
              setUpdateDownloadPct(Math.min(100, (downloaded / contentLength) * 100));
            }
            break;
          case "Finished":
            setUpdateDownloadPct(100);
            break;
          default:
            break;
        }
      });

      updateRestartReadyRef.current = true;
      setUpdateStatus("ready_to_restart");
      setUpdateMessage(t(localeRef.current, "message.update_ready_restart", { version: availableUpdate.version }));
    } catch (err) {
      setUpdateStatus("error");
      setUpdateDownloadPct(null);
      setUpdateMessage(t(localeRef.current, "message.update_install_failed", { detail: commandErrorMessage(err) }));
      await openLatestReleasePage();
    } finally {
      if (updateHandleRef.current !== update) closeUpdate(update);
      updateTransitionRef.current = false;
    }
  }, [availableUpdate, isFocusMode, openLatestReleasePage]);

  const restartToApplyUpdate = React.useCallback(async () => {
    if (!updateRestartReadyRef.current || updateTransitionRef.current) return;
    if (isFocusMode || workPendingRef.current) {
      setUpdateMessage(t(localeRef.current, "message.update_install_blocked_running"));
      return;
    }
    updateTransitionRef.current = true;
    try {
      const runtime = await invoke<RuntimeState>("get_runtime_state");
      if (runtime.isRunning) {
        setUpdateMessage(t(localeRef.current, "message.update_install_blocked_running"));
        return;
      }
      setUpdateMessage(t(localeRef.current, "message.update_restarting"));
      await relaunch();
    } catch (err) {
      setUpdateMessage(t(localeRef.current, "message.update_restart_failed", { detail: commandErrorMessage(err) }));
    } finally {
      updateTransitionRef.current = false;
    }
  }, [isFocusMode]);

  React.useEffect(() => () => {
    closeUpdate(updateHandleRef.current);
    updateHandleRef.current = null;
  }, []);

  const dismissUpdateBanner = React.useCallback(() => {
    if (updateTransitionRef.current || updateRestartReadyRef.current) return;
    closeUpdate(updateHandleRef.current);
    updateHandleRef.current = null;
    setUpdaterInstallReady(false);
    setBannerDismissed(true);
  }, []);

  const changeCheckerPath = React.useCallback((path: string) => {
    checkerRevision.current += 1;
    checkerQueryRevision.current += 1;
    setCheckerPath(path);
    setLoadedCheckerPath(null);
    setCheckerStatus("idle");
    setCheckerWordCount(0);
    setCheckerResult(null);
    setCheckerMessage("");
  }, []);

  const changeCheckerWord = React.useCallback((word: string) => {
    checkerQueryRevision.current += 1;
    setCheckerWord(word);
    setCheckerResult(null);
    setCheckerMessage("");
  }, []);

  const pickCheckerFile = React.useCallback(async () => {
    const request = ++checkerPickerRequest.current;
    const revision = checkerRevision.current;
    const isCurrent = () => request === checkerPickerRequest.current && revision === checkerRevision.current;
    try {
      const selected = await open({
        multiple: false,
        directory: false,
        filters: [{ name: "All supported", extensions: ["txt", "csv", "tsv", "log"] }],
      });
      if (!selected || !isCurrent()) return;
      const path = Array.isArray(selected) ? selected[0] : selected;
      if (path) changeCheckerPath(path);
    } catch (err) {
      if (isCurrent()) setCheckerMessage(commandErrorMessage(err));
    }
  }, [changeCheckerPath]);

  const loadWordlist = React.useCallback(async () => {
    const path = checkerPath.trim();
    if (!path || !beginWork()) return;
    checkerLoadingRef.current = true;
    const revision = ++checkerRevision.current;
    checkerQueryRevision.current += 1;
    setLoadedCheckerPath(null);
    setCheckerStatus("loading");
    setCheckerResult(null);
    setCheckerMessage("");
    try {
      const res = await runAuxiliary<{ wordCount: number }>("checker", "load_wordlist_for_checker", { path });
      if (revision !== checkerRevision.current) return;
      setCheckerWordCount(res.wordCount);
      setLoadedCheckerPath(path);
      setCheckerStatus("ready");
    } catch (err) {
      if (revision !== checkerRevision.current) return;
      const canceled = commandErrorHasCategory(err, "canceled");
      setCheckerStatus(canceled ? "idle" : "error");
      setCheckerMessage(t(localeRef.current, canceled ? "message.canceled" : "checker.load_failed", { detail: commandErrorMessage(err) }));
    } finally {
      checkerLoadingRef.current = false;
      finishWork();
    }
  }, [beginWork, checkerPath, finishWork, runAuxiliary]);

  const checkWord = React.useCallback(async () => {
    const word = checkerWord.trim();
    if (checkerLoadingRef.current || !word || checkerStatus !== "ready" || checkerPath.trim() !== loadedCheckerPath) return;
    const query = ++checkerQueryRevision.current;
    setCheckerMessage("");
    try {
      const res = await invoke<{ found: boolean; wordCount: number }>("check_word", { word });
      if (query !== checkerQueryRevision.current) return;
      setCheckerResult(res.found ? "found" : "not_found");
    } catch (err) {
      if (query !== checkerQueryRevision.current) return;
      setCheckerResult(null);
      setCheckerMessage(t(localeRef.current, "checker.check_failed", { detail: commandErrorMessage(err) }));
    }
  }, [checkerPath, checkerStatus, checkerWord, loadedCheckerPath]);

  const invalidateFrequency = React.useCallback(() => {
    toolRevisions.current.frequency += 1;
    setFreqResult(null);
    setFreqMessage("");
    setFreqStatus((status) => status === "analyzing" ? status : "idle");
  }, []);

  const changeFreqInputs = React.useCallback((inputs: React.SetStateAction<string>) => {
    invalidateFrequency();
    setFreqInputs(inputs);
  }, [invalidateFrequency]);

  const changeFreqTopN = React.useCallback((topN: number) => {
    invalidateFrequency();
    setFreqTopN(topN);
  }, [invalidateFrequency]);

  const pickFreqFiles = React.useCallback(async () => {
    const revision = ++toolRevisions.current.frequency;
    try {
      const selected = await open({
        multiple: true,
        directory: false,
        filters: [{ name: "All supported", extensions: ["txt", "csv", "tsv", "log", "pdf", "epub"] }],
      });
      if (!selected || revision !== toolRevisions.current.frequency) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      if (paths.length === 0) return;
      changeFreqInputs((prev) => {
        const existing = prev.trim();
        const joined = paths.join("\n");
        return existing ? `${existing}\n${joined}` : joined;
      });
    } catch (err) {
      if (revision === toolRevisions.current.frequency) setFreqMessage(commandErrorMessage(err));
    }
  }, [changeFreqInputs]);

  const runFrequencyAnalysis = React.useCallback(async () => {
    const inputs = parseInputs(freqInputs);
    if (inputs.length === 0 || !beginWork()) return;
    const revision = ++toolRevisions.current.frequency;
    setFreqStatus("analyzing");
    setFreqResult(null);
    setFreqMessage("");
    try {
      const res = await runAuxiliary<FrequencyResponse>("frequency", "run_frequency_analysis", {
        req: { inputs, topN: freqTopN, trim: true, dropEmpty: true },
      });
      if (revision !== toolRevisions.current.frequency) return;
      setFreqResult(res);
      setFreqStatus("done");
    } catch (err) {
      if (revision !== toolRevisions.current.frequency) return;
      const canceled = commandErrorHasCategory(err, "canceled");
      setFreqStatus(canceled ? "idle" : "error");
      setFreqMessage(t(localeRef.current, canceled ? "message.canceled" : "freq.error", { detail: commandErrorMessage(err) }));
    } finally {
      if (revision !== toolRevisions.current.frequency) setFreqStatus("idle");
      finishWork();
    }
  }, [beginWork, finishWork, freqInputs, freqTopN, runAuxiliary]);

  const invalidateFuzzy = React.useCallback(() => {
    toolRevisions.current.fuzzy += 1;
    setFuzzyResult(null);
    setFuzzyMessage("");
    setFuzzyStatus((status) => status === "running" ? status : "idle");
  }, []);

  const changeFuzzyInputs = React.useCallback((inputs: React.SetStateAction<string>) => {
    invalidateFuzzy();
    setFuzzyInputs(inputs);
  }, [invalidateFuzzy]);

  const changeFuzzyMaxEdit = React.useCallback((distance: number) => {
    invalidateFuzzy();
    setFuzzyMaxEdit(distance);
  }, [invalidateFuzzy]);

  const changeFuzzyOutput = React.useCallback((output: string) => {
    invalidateFuzzy();
    setFuzzyOutput(output);
  }, [invalidateFuzzy]);

  const pickFuzzyFiles = React.useCallback(async () => {
    const revision = ++toolRevisions.current.fuzzy;
    try {
      const selected = await open({
        multiple: true,
        directory: false,
        filters: [{ name: "All supported", extensions: ["txt", "csv", "tsv", "log", "pdf", "epub"] }],
      });
      if (!selected || revision !== toolRevisions.current.fuzzy) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      if (paths.length === 0) return;
      changeFuzzyInputs((prev) => {
        const existing = prev.trim();
        const joined = paths.join("\n");
        return existing ? `${existing}\n${joined}` : joined;
      });
    } catch (err) {
      if (revision === toolRevisions.current.fuzzy) setFuzzyMessage(commandErrorMessage(err));
    }
  }, [changeFuzzyInputs]);

  const pickFuzzyOutput = React.useCallback(async () => {
    const revision = ++toolRevisions.current.fuzzy;
    try {
      const selected = await save({ filters: [{ name: "Text", extensions: ["txt", "csv"] }] });
      if (selected && selected !== fuzzyOutput && revision === toolRevisions.current.fuzzy) changeFuzzyOutput(selected);
    } catch (err) {
      if (revision === toolRevisions.current.fuzzy) setFuzzyMessage(commandErrorMessage(err));
    }
  }, [changeFuzzyOutput, fuzzyOutput]);

  const runFuzzyCluster = React.useCallback(async () => {
    const inputs = parseInputs(fuzzyInputs);
    const output = fuzzyOutput.trim();
    if (!inputs.length || !output || !beginWork()) return;
    const revision = ++toolRevisions.current.fuzzy;
    setFuzzyStatus("running");
    setFuzzyResult(null);
    setFuzzyMessage("");
    try {
      const res = await runWithOverwrite(output, false, localeRef.current, (allowOverwrite) =>
        runAuxiliary<FuzzyClusterResult>("fuzzy", "run_fuzzy_cluster", { req: { inputs, output, allowOverwrite, maxEditDistance: fuzzyMaxEdit } }),
      );
      if (revision !== toolRevisions.current.fuzzy) return;
      if (!res) {
        setFuzzyStatus("idle");
        setFuzzyMessage(t(localeRef.current, "message.start_canceled_by_user"));
        return;
      }
      setFuzzyResult(res);
      setFuzzyStatus("done");
    } catch (err) {
      if (revision !== toolRevisions.current.fuzzy) return;
      const canceled = commandErrorHasCategory(err, "canceled");
      setFuzzyStatus(canceled ? "idle" : "error");
      setFuzzyMessage(t(localeRef.current, canceled ? "message.canceled" : "fuzzy.error", { detail: commandErrorMessage(err) }));
    } finally {
      if (revision !== toolRevisions.current.fuzzy) setFuzzyStatus("idle");
      finishWork();
    }
  }, [beginWork, finishWork, fuzzyInputs, fuzzyOutput, fuzzyMaxEdit, runAuxiliary]);

  const invalidateSetop = React.useCallback(() => {
    toolRevisions.current.set += 1;
    setSetopResult(null);
    setSetopMessage("");
    setSetopStatus((status) => status === "running" ? status : "idle");
  }, []);

  const changeSetopLeft = React.useCallback((inputs: React.SetStateAction<string>) => {
    invalidateSetop();
    setSetopLeft(inputs);
  }, [invalidateSetop]);

  const changeSetopRight = React.useCallback((inputs: React.SetStateAction<string>) => {
    invalidateSetop();
    setSetopRight(inputs);
  }, [invalidateSetop]);

  const changeSetopOp = React.useCallback((operation: SetOpKind) => {
    invalidateSetop();
    setSetopOp(operation);
  }, [invalidateSetop]);

  const changeSetopOutput = React.useCallback((output: string) => {
    invalidateSetop();
    setSetopOutput(output);
  }, [invalidateSetop]);

  const pickSetopFiles = React.useCallback(async (side: "left" | "right") => {
    const revision = ++toolRevisions.current.set;
    try {
      const selected = await open({
        multiple: true,
        directory: false,
        filters: [{ name: "All supported", extensions: ["txt", "csv", "tsv", "log", "pdf", "epub"] }],
      });
      if (!selected || revision !== toolRevisions.current.set) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      if (paths.length === 0) return;
      const setter = side === "left" ? changeSetopLeft : changeSetopRight;
      setter((prev) => {
        const existing = prev.trim();
        const joined = paths.join("\n");
        return existing ? `${existing}\n${joined}` : joined;
      });
    } catch (err) {
      if (revision === toolRevisions.current.set) setSetopMessage(commandErrorMessage(err));
    }
  }, [changeSetopLeft, changeSetopRight]);

  const pickSetopOutput = React.useCallback(async () => {
    const revision = ++toolRevisions.current.set;
    try {
      const selected = await save({ filters: [{ name: "Text", extensions: ["txt", "csv"] }] });
      if (selected && selected !== setopOutput && revision === toolRevisions.current.set) changeSetopOutput(selected);
    } catch (err) {
      if (revision === toolRevisions.current.set) setSetopMessage(commandErrorMessage(err));
    }
  }, [changeSetopOutput, setopOutput]);

  const runSetOp = React.useCallback(async () => {
    const left = parseInputs(setopLeft);
    const right = parseInputs(setopRight);
    const output = setopOutput.trim();
    if (!left.length || !output || !beginWork()) return;
    const revision = ++toolRevisions.current.set;
    setSetopStatus("running");
    setSetopResult(null);
    setSetopMessage("");
    try {
      const res = await runWithOverwrite(output, false, localeRef.current, (allowOverwrite) =>
        runAuxiliary<SetOpResult>("set", "run_set_op", { req: { left, right, op: setopOp, output, allowOverwrite } }),
      );
      if (revision !== toolRevisions.current.set) return;
      if (!res) {
        setSetopStatus("idle");
        setSetopMessage(t(localeRef.current, "message.start_canceled_by_user"));
        return;
      }
      setSetopResult(res);
      setSetopStatus("done");
    } catch (err) {
      if (revision !== toolRevisions.current.set) return;
      const canceled = commandErrorHasCategory(err, "canceled");
      setSetopStatus(canceled ? "idle" : "error");
      setSetopMessage(t(localeRef.current, canceled ? "message.canceled" : "setop.error", { detail: commandErrorMessage(err) }));
    } finally {
      if (revision !== toolRevisions.current.set) setSetopStatus("idle");
      finishWork();
    }
  }, [beginWork, finishWork, runAuxiliary, setopLeft, setopRight, setopOp, setopOutput]);

  const onLocaleChange = React.useCallback((requested: Locale) => {
    const request = ++localeRequestRef.current;
    setLanguage((previous) => ({ ...previous, localeSelection: requested }));
    void loadLocale(requested).then(() => {
      if (request !== localeRequestRef.current) return;
      setLanguage({ locale: requested, localeSelection: requested });
      try {
        window.localStorage.setItem(LOCALE_STORAGE_KEY, requested);
      } catch {
        // The active locale still works without localStorage.
      }
    }).catch((error: unknown) => {
      if (request !== localeRequestRef.current) return;
      setLanguage((previous) => ({ ...previous, localeSelection: previous.locale }));
      console.error("Unable to load language", requested, error);
    });
  }, []);

  const onCheckForUpdates = React.useCallback(() => {
    void checkForUpdates();
  }, [checkForUpdates]);

  React.useEffect(() => {
    if (!appInfo?.appVersion || updateAutoCheckedRef.current) {
      return;
    }
    updateAutoCheckedRef.current = true;
    const timer = window.setTimeout(() => {
      void checkForUpdates(false);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [appInfo?.appVersion, checkForUpdates]);

  const currentExactView = showSummaryScreen ? "report" : isFocusMode ? "running" : "workspace";
  React.useLayoutEffect(() => {
    workspaceMainRef.current?.toggleAttribute("inert", exactFormLocked);
    workspaceToolsRef.current?.toggleAttribute("inert", exactFormLocked);
    workspaceFocusRef.current?.toggleAttribute("inert", pendingOperation === "start");
  }, [currentExactView, exactFormLocked, pendingOperation]);

  React.useLayoutEffect(() => {
    if (previousExactView.current === currentExactView) return;
    previousExactView.current = currentExactView;
    if (currentExactView === "report") summaryTitleRef.current?.focus();
    else if (currentExactView === "running") cancelExactRef.current?.focus();
    else (inputPathsRef.current ?? document.getElementById("input-review-toggle"))?.focus();
  }, [currentExactView]);

  React.useLayoutEffect(() => {
    const origin = auxiliaryOriginRef.current;
    if (!origin) return;

    const current = document.activeElement;
    if (activeAuxiliary && (current === origin || current === document.body)) {
      auxiliaryCancelRef.current?.focus();
    } else if (pendingOperation === null) {
      if (origin.isConnected && (current === document.body || current === auxiliaryCancelRef.current)) origin.focus();
      auxiliaryOriginRef.current = null;
    }
  }, [activeAuxiliary, pendingOperation]);

  // ── Render ──────────────────────────────────────────────────────────────────

  const cancelControl = activeAuxiliary ? (
    <>
      <button ref={auxiliaryCancelRef} className="danger" type="button" aria-disabled={auxiliaryCancelPending} onClick={cancelAuxiliary}>
        {tr("button.cancel")}
      </button>
      {auxiliaryCancelMessage && <span role="status">{auxiliaryCancelMessage}</span>}
    </>
  ) : null;

  return (
    <div className={`app ${isFocusMode ? "app-running" : ""}`}>
      <Header
        locale={locale}
        localeSelection={localeSelection}
        updateStatus={updateStatus}
        updateMessage={updateMessage}
        canCheckForUpdates={!!appInfo?.appVersion}
        availableUpdate={availableUpdate}
        runStatus={showSummaryScreen && lastSummary ? (lastSummary.status === "success" ? "done" : lastSummary.status) : runStatus}
        isFocusMode={isFocusMode}
        tr={tr}
        onLocaleChange={onLocaleChange}
        onReopenReport={lastSummary && !showSummaryScreen && !workUnavailable ? reopenReport : undefined}
        onCheckForUpdates={onCheckForUpdates}
      />

      {availableUpdate && !bannerDismissed ? (
        <UpdateBanner
          availableUpdate={availableUpdate}
          updateStatus={updateStatus}
          updateDownloadPct={updateDownloadPct}
          appInfo={appInfo}
          updaterInstallReady={updaterInstallReady}
          workUnavailable={workUnavailable}
          tr={tr}
          onInstall={installAvailableUpdate}
          onOpenRelease={openLatestReleasePage}
          onCheckForUpdates={onCheckForUpdates}
          onRestart={restartToApplyUpdate}
          onDismiss={dismissUpdateBanner}
        />
      ) : null}

      {showSummaryScreen && lastSummary ? (
        <main className="summary-main" aria-labelledby="summary-title">
          <SummaryScreen
            summary={lastSummary}
            titleRef={summaryTitleRef}
            message={reportMessage}
            matchesSettings={matchesSettings}
            summaryTopStages={summaryTopStages}
            summaryStageRows={summaryStageRows}
            appInfo={appInfo}
            canRun={canRun}
            starting={pendingOperation === "start"}
            workPending={workPending}
            tr={tr}
            onOpenOutput={openSummaryOutput}
            onOpenFolder={openSummaryFolder}
            onCopyReport={copySummaryReport}
            onExportJson={exportSummaryJson}
            onClose={closeSummaryReport}
            onReset={resetApp}
            onRunAgain={startJob}
          />
        </main>
      ) : (
        <>
          <main className={`workspace ${isFocusMode ? "workspace-running" : ""}`}>
            <div
              ref={workspaceMainRef}
              className={`workspace-main ${isFocusMode ? "workspace-main-muted" : ""}`}
              aria-disabled={exactFormLocked}
            >
              <InputSection
                inputsText={form.inputsText}
                paths={parsedInputs}
                outputPath={form.outputPath}
                inputsError={validationErrors["input-paths"]}
                outputError={validationErrors["output-path"]}
                runStatus={runStatus}
                inputsDragActive={inputsDragActive}
                dropZoneRef={dropZoneRef}
                inputPathsRef={inputPathsRef}
                tr={tr}
                onInputsChange={changeInputsText}
                onOutputPathChange={changeOutputPath}
                onPickInputFiles={pickInputFiles}
                onPickInputFolder={pickInputFolder}
                onPickOutputFile={pickOutputFile}
              />
              <ProcessingSection
                form={form}
                validationErrors={validationErrors}
                tr={tr}
                onFormChange={setForm}
              />
            </div>

            <aside
              ref={workspaceFocusRef}
              className={`workspace-focus ${isFocusMode ? "workspace-focus-active" : ""}`}
              aria-labelledby={isFocusMode ? "execution-title" : "output-title"}
            >
              <OutputSection
                form={form}
                validationErrors={validationErrors}
                runStatus={runStatus}
                activeJobId={activeJobId}
                appInfo={appInfo}
                progress={progress}
                canRun={canRun}
                starting={pendingOperation === "start"}
                canCancel={canCancel}
                cancelRef={cancelExactRef}
                runFeedback={runFeedback}
                separatorPreview={separatorPreview}
                separatorPreviewVisible={separatorPreviewVisible}
                resolvedSeparator={resolvedSeparator}
                isFocusMode={isFocusMode}
                tr={tr}
                onFormChange={setForm}
                startFailure={startFailure}
                onStartJob={startJob}
                onCancelJob={cancelJob}
              />
            </aside>

            <div ref={workspaceToolsRef} className="workspace-tools" aria-disabled={exactFormLocked}>
              <section className="card" aria-labelledby="checker-title">
                <h2 id="checker-title">{tr("section.checker")}</h2>
                <WordCheckerPanel
                  checkerPath={checkerPath}
                  checkerStatus={checkerStatus}
                  workUnavailable={workUnavailable}
                  cancelControl={activeAuxiliary === "checker" ? cancelControl : null}
                  checkerWordCount={checkerWordCount}
                  checkerWord={checkerWord}
                  checkerResult={checkerResult}
                  checkerMessage={checkerMessage}
                  tr={tr}
                  onPathChange={changeCheckerPath}
                  onPickFile={pickCheckerFile}
                  onLoad={loadWordlist}
                  onWordChange={changeCheckerWord}
                  onCheck={checkWord}
                />
              </section>
              <section className="card" aria-labelledby="frequency-title">
                <h2 id="frequency-title">{tr("section.frequency")}</h2>
                <FrequencyPanel
                  freqInputs={freqInputs}
                  freqTopN={freqTopN}
                  freqStatus={freqStatus}
                  workUnavailable={workUnavailable}
                  cancelControl={activeAuxiliary === "frequency" ? cancelControl : null}
                  freqResult={freqResult}
                  freqMessage={freqMessage}
                  tr={tr}
                  onInputsChange={changeFreqInputs}
                  onTopNChange={changeFreqTopN}
                  onPickFiles={pickFreqFiles}
                  onAnalyze={runFrequencyAnalysis}
                />
              </section>
              <section className="card" aria-labelledby="fuzzy-title">
                <h2 id="fuzzy-title">{tr("section.fuzzy")}</h2>
                <FuzzyClusterPanel
                  inputs={fuzzyInputs}
                  maxEdit={fuzzyMaxEdit}
                  outputPath={fuzzyOutput}
                  status={fuzzyStatus}
                  workUnavailable={workUnavailable}
                  cancelControl={activeAuxiliary === "fuzzy" ? cancelControl : null}
                  result={fuzzyResult}
                  message={fuzzyMessage}
                  tr={tr}
                  onInputsChange={changeFuzzyInputs}
                  onMaxEditChange={changeFuzzyMaxEdit}
                  onOutputChange={changeFuzzyOutput}
                  onPickFiles={pickFuzzyFiles}
                  onPickOutput={pickFuzzyOutput}
                  onRun={runFuzzyCluster}
                />
              </section>
              <section className="card" aria-labelledby="setop-title">
                <h2 id="setop-title">{tr("section.setop")}</h2>
                <SetOpPanel
                  leftInputs={setopLeft}
                  rightInputs={setopRight}
                  op={setopOp}
                  outputPath={setopOutput}
                  status={setopStatus}
                  workUnavailable={workUnavailable}
                  cancelControl={activeAuxiliary === "set" ? cancelControl : null}
                  result={setopResult}
                  message={setopMessage}
                  tr={tr}
                  onLeftChange={changeSetopLeft}
                  onRightChange={changeSetopRight}
                  onOpChange={changeSetopOp}
                  onOutputChange={changeSetopOutput}
                  onPickFiles={pickSetopFiles}
                  onPickOutput={pickSetopOutput}
                  onRun={runSetOp}
                />
              </section>
            </div>
          </main>

          <div className={`telemetry-dock ${isFocusMode ? "telemetry-dock-active" : ""}`}>
            <TelemetryFooter
              progress={progress}
              runStatus={runStatus}
              message={telemetryFeedback || (admissionFailure && jobMessage === admissionFailure.message ? "" : message)}
              isFocusMode={isFocusMode}
              tr={tr}
            />
          </div>
        </>
      )}
    </div>
  );
}

async function renderApp(): Promise<void> {
  let initialLocale = loadInitialLocale();
  try {
    await loadLocale(initialLocale);
  } catch (error) {
    console.error("Unable to load saved language", initialLocale, error);
    initialLocale = "en";
  }
  applyDocumentLocale(initialLocale);
  createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <App initialLocale={initialLocale} />
    </React.StrictMode>,
  );
}

void renderApp();
