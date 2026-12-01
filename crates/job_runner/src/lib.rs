use anyhow::anyhow;
use chrono::{SecondsFormat, Utc};
use dedupe_core::{
    is_canceled_error, run_with_control, CancelCheck, Config, ConfigError, DiskAlphabeticalMode,
    FileStats, Mode, OutputOrdering, ProgressEvent, ProgressSink, Stats,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::sync::{
    atomic::{AtomicU64, AtomicU8, Ordering},
    Arc, Condvar, Mutex,
};
use std::time::{Duration, Instant};

pub type JobId = u64;

/// Typed error for job-concurrency violations.
///
/// Returned (wrapped in `anyhow::Error`) by [`JobManager::start_job`] when a
/// job is already active.  Callers can `downcast_ref::<JobError>()` to
/// distinguish this from generic runtime failures without string matching.
#[derive(Debug, thiserror::Error)]
pub enum JobError {
    #[error("another job is already running")]
    Busy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobState {
    Idle,
    Running,
    Finalizing,
    Done,
    Error,
    Canceled,
}

/// Per-file breakdown exposed in the job snapshot.
/// All counts are `None` when `Config::per_file_stats` is `false` or when
/// running in Disk mode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileStatsSnapshot {
    pub path: String,
    /// File size in bytes, or `null` if metadata was unavailable.
    pub file_bytes: Option<u64>,
    pub tokens_seen: u64,
    pub duplicates: u64,
    pub unique_new: u64,
    pub filtered_by_length: u64,
}

impl FileStatsSnapshot {
    fn from_file_stats(fs: FileStats) -> Self {
        Self {
            path: fs.path.to_string_lossy().into_owned(),
            file_bytes: fs.file_bytes,
            tokens_seen: fs.tokens_seen,
            duplicates: fs.duplicates,
            unique_new: fs.unique_new,
            filtered_by_length: fs.filtered_by_length,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StatsSnapshot {
    pub files: usize,
    pub tokens_seen: u64,
    pub unique_tokens: u64,
    pub duplicates: u64,
    pub filtered_by_length: u64,
    pub elapsed_ms: u128,
    /// PDFs and EPUBs that failed text extraction, formatted as human-readable strings.
    pub failed_pdfs: Vec<String>,
    /// Per-file breakdown, or `null` when not collected.
    pub per_file: Option<Vec<FileStatsSnapshot>>,
    pub auto_available_memory_bytes: Option<u64>,
    pub auto_total_memory_bytes: Option<u64>,
    pub auto_usable_memory_bytes: Option<u64>,
    pub auto_safety_margin_bytes: Option<u64>,
    pub auto_estimated_ram_bytes: Option<u64>,
    pub auto_sample_tokens: Option<u64>,
    pub auto_sample_unique_ratio: Option<f64>,
    pub auto_sample_duplicate_ratio: Option<f64>,
    pub auto_decision_reason: Option<String>,
}

impl StatsSnapshot {
    fn from_stats(stats: Stats) -> Self {
        let failed_pdfs = stats
            .failed_pdfs
            .iter()
            .map(|(path, err)| {
                let format = if dedupe_core::epub_reader::is_epub(path) {
                    "EPUB"
                } else {
                    "PDF"
                };
                format!("{format} extraction failed: {}: {err}", path.display())
            })
            .collect();
        let per_file = stats.per_file.map(|v| {
            v.into_iter()
                .map(FileStatsSnapshot::from_file_stats)
                .collect()
        });
        let auto = stats.auto_telemetry.as_ref();
        Self {
            files: stats.files,
            tokens_seen: stats.tokens_seen,
            unique_tokens: stats.unique_tokens,
            duplicates: stats.duplicates,
            filtered_by_length: stats.filtered_by_length,
            elapsed_ms: stats.elapsed.as_millis(),
            failed_pdfs,
            per_file,
            auto_available_memory_bytes: auto.map(|x| x.available_memory_bytes),
            auto_total_memory_bytes: auto.map(|x| x.total_memory_bytes),
            auto_usable_memory_bytes: auto.map(|x| x.usable_memory_bytes),
            auto_safety_margin_bytes: auto.map(|x| x.safety_margin_bytes),
            auto_estimated_ram_bytes: auto.map(|x| x.estimated_ram_bytes),
            auto_sample_tokens: auto.map(|x| x.sample_tokens),
            auto_sample_unique_ratio: auto.map(|x| x.sample_unique_ratio),
            auto_sample_duplicate_ratio: auto.map(|x| x.sample_duplicate_ratio),
            auto_decision_reason: auto.map(|x| x.decision_reason.clone()),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunTerminalStatus {
    Success,
    Error,
    Canceled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunSummary {
    pub job_id: JobId,
    pub status: RunTerminalStatus,
    pub started_at: String,
    pub finished_at: String,
    pub files_total: usize,
    pub files_done: usize,
    pub tokens_seen: u64,
    pub unique_tokens: u64,
    pub duplicates: u64,
    pub filtered_by_length: u64,
    pub reduction_pct: f64,
    pub uniq_pct: f64,
    pub input_bytes_total: u64,
    pub output_path: String,
    pub output_bytes: u64,
    pub mode: String,
    pub mode_effective: String,
    pub ordering: String,
    #[serde(default)]
    pub ordering_effective: String,
    pub disk_alphabetical_mode: Option<String>,
    pub disk_buckets: Option<usize>,
    pub disk_run_bytes: Option<usize>,
    pub trim: bool,
    pub drop_empty: bool,
    pub drop_length_min: Option<usize>,
    pub drop_length_max: Option<usize>,
    pub output_separator_raw: String,
    pub output_separator_preview: String,
    pub elapsed_ms: u128,
    #[serde(default)]
    pub core_pipeline_ms: Option<u128>,
    pub avg_throughput_tps: u64,
    pub peak_throughput_tps: Option<u64>,
    pub stage_durations_ms: Option<BTreeMap<String, u128>>,
    pub auto_available_memory_bytes: Option<u64>,
    pub auto_total_memory_bytes: Option<u64>,
    pub auto_usable_memory_bytes: Option<u64>,
    pub auto_safety_margin_bytes: Option<u64>,
    pub auto_estimated_ram_bytes: Option<u64>,
    pub auto_sample_tokens: Option<u64>,
    pub auto_sample_unique_ratio: Option<f64>,
    pub auto_sample_duplicate_ratio: Option<f64>,
    pub auto_decision_reason: Option<String>,
    pub warnings: Vec<String>,
    pub error_message: Option<String>,
    #[serde(default)]
    pub error_category: Option<String>,
    /// Per-file breakdown, or `null` when `Config::per_file_stats` is `false`
    /// or in Disk mode.
    pub per_file: Option<Vec<FileStatsSnapshot>>,
}

#[derive(Debug, Clone)]
struct BridgeReport {
    snapshot: ProgressSnapshot,
    stage_durations_ms: BTreeMap<String, u128>,
    peak_throughput_tps: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum JobEvent {
    Started {
        job_id: JobId,
    },
    Stage {
        job_id: JobId,
        stage: String,
    },
    Plan {
        job_id: JobId,
        mode_effective: String,
        ordering: String,
        ordering_effective: String,
    },
    Progress {
        job_id: JobId,
        stage: Option<String>,
        files_done: usize,
        files_total: usize,
        stage_items_done: usize,
        stage_items_total: usize,
        current_input_path: Option<String>,
        progress_ppm: Option<u32>,
        tokens_seen: u64,
        unique_tokens: u64,
        duplicates: u64,
        throughput_tps: u64,
        elapsed_ms: u128,
        eta_ms: Option<u128>,
    },
    Done {
        job_id: JobId,
        stats: StatsSnapshot,
    },
    Error {
        job_id: JobId,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        category: Option<String>,
    },
    Canceled {
        job_id: JobId,
    },
    Summary {
        job_id: JobId,
        summary: RunSummary,
    },
}

impl JobEvent {
    pub fn topic(&self) -> &'static str {
        match self {
            JobEvent::Started { .. } => "job://started",
            JobEvent::Stage { .. } => "job://stage",
            JobEvent::Plan { .. } => "job://plan",
            JobEvent::Progress { .. } => "job://progress",
            JobEvent::Done { .. } => "job://done",
            JobEvent::Error { .. } => "job://error",
            JobEvent::Canceled { .. } => "job://canceled",
            JobEvent::Summary { .. } => "job://summary",
        }
    }

    pub fn to_json_value(&self) -> serde_json::Value {
        serde_json::to_value(self).unwrap_or_else(|_| serde_json::json!({}))
    }
}

#[derive(Debug)]
struct ActiveJob {
    id: JobId,
    cancel: JobCancellation,
}

#[derive(Debug, Clone, Default)]
struct JobCancellation(Arc<AtomicU8>);

impl JobCancellation {
    const RUNNING: u8 = 0;
    const CANCELED: u8 = 1;
    const COMMITTING: u8 = 2;

    fn request(&self) -> bool {
        !matches!(
            self.0.compare_exchange(
                Self::RUNNING,
                Self::CANCELED,
                Ordering::AcqRel,
                Ordering::Acquire
            ),
            Err(Self::COMMITTING)
        )
    }
}

impl CancelCheck for JobCancellation {
    fn is_canceled(&self) -> bool {
        self.0.load(Ordering::Acquire) == Self::CANCELED
    }

    fn begin_commit(&self) -> bool {
        self.0
            .compare_exchange(
                Self::RUNNING,
                Self::COMMITTING,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
    }
}

#[derive(Debug, Default)]
struct EventQueue {
    pending: Mutex<VecDeque<JobEvent>>,
    ready: Condvar,
}

impl EventQueue {
    const MAX_UNCOALESCED_PROGRESS: usize = 32;

    fn push(&self, event: JobEvent) {
        let mut pending = self.pending.lock().expect("event queue lock poisoned");
        // A slow reader needs the latest snapshot without losing ordered stage or terminal events.
        if pending.len() >= Self::MAX_UNCOALESCED_PROGRESS {
            if let (
                Some(JobEvent::Progress {
                    job_id: previous, ..
                }),
                JobEvent::Progress { job_id, .. },
            ) = (pending.back(), &event)
            {
                if previous == job_id {
                    pending.pop_back();
                }
            }
        }
        pending.push_back(event);
        self.ready.notify_one();
    }

    fn pop(&self, timeout: Duration) -> Option<JobEvent> {
        let mut pending = self.pending.lock().ok()?;
        if pending.is_empty() && !timeout.is_zero() {
            (pending, _) = self
                .ready
                .wait_timeout_while(pending, timeout, |pending| pending.is_empty())
                .ok()?;
        }
        pending.pop_front()
    }
}

#[derive(Debug)]
struct Inner {
    next_id: AtomicU64,
    active: Mutex<Option<ActiveJob>>,
    events: Arc<EventQueue>,
}

#[derive(Debug, Clone)]
pub struct JobManager {
    inner: Arc<Inner>,
}

impl Default for JobManager {
    fn default() -> Self {
        Self::new()
    }
}

impl JobManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Inner {
                next_id: AtomicU64::new(0),
                active: Mutex::new(None),
                events: Arc::new(EventQueue::default()),
            }),
        }
    }

    pub fn start_job(&self, config: Config) -> anyhow::Result<JobId> {
        self.start_with(config, run_with_control)
    }

    fn start_with(
        &self,
        config: Config,
        run: impl FnOnce(&Config, Arc<BridgeSink>, JobCancellation) -> anyhow::Result<Stats>
            + Send
            + 'static,
    ) -> anyhow::Result<JobId> {
        let mut active = self
            .inner
            .active
            .lock()
            .map_err(|_| anyhow!("active job lock poisoned"))?;
        if active.is_some() {
            return Err(JobError::Busy.into());
        }

        let job_id = self.inner.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let cancel = JobCancellation::default();
        *active = Some(ActiveJob {
            id: job_id,
            cancel: cancel.clone(),
        });

        let inner = Arc::clone(&self.inner);
        let worker = std::thread::Builder::new()
            .name(format!("dedupe-job-{job_id}"))
            .spawn(move || {
                let (terminal, summary) = run_job(job_id, &config, cancel, &inner.events, run);
                let mut active = inner.active.lock().unwrap_or_else(|err| err.into_inner());
                // Terminal events are visible before another job can publish Started.
                // A reader checking runtime state after either event waits for this lock.
                inner.events.push(terminal);
                inner.events.push(JobEvent::Summary { job_id, summary });
                *active = None;
            });
        if let Err(err) = worker {
            *active = None;
            return Err(anyhow!(err).context("failed to start job worker"));
        }
        Ok(job_id)
    }

    pub fn cancel_job(&self, job_id: JobId) -> bool {
        let active = match self.inner.active.lock() {
            Ok(lock) => lock,
            Err(_) => return false,
        };
        if let Some(job) = active.as_ref() {
            if job.id == job_id {
                return job.cancel.request();
            }
        }
        false
    }

    pub fn active_job_id(&self) -> Option<JobId> {
        let active = self.inner.active.lock().ok()?;
        active.as_ref().map(|job| job.id)
    }

    pub fn is_running(&self) -> bool {
        self.active_job_id().is_some()
    }

    pub fn try_next_event(&self) -> Option<JobEvent> {
        self.inner.events.pop(Duration::ZERO)
    }

    pub fn next_event_timeout(&self, timeout: Duration) -> Option<JobEvent> {
        self.inner.events.pop(timeout)
    }

    pub fn drain_events(&self) -> Vec<JobEvent> {
        let mut out = Vec::new();
        while let Some(event) = self.try_next_event() {
            out.push(event);
        }
        out
    }
}

struct RunTiming {
    started_at: chrono::DateTime<Utc>,
    finished_at: chrono::DateTime<Utc>,
    elapsed: Duration,
}

struct RunOutcome {
    status: RunTerminalStatus,
    stats: StatsSnapshot,
    mode_effective: Option<Mode>,
    output_bytes: u64,
    core_pipeline_ms: Option<u128>,
    error_message: Option<String>,
    error_category: Option<String>,
}

fn run_job(
    job_id: JobId,
    config: &Config,
    cancel: JobCancellation,
    events: &Arc<EventQueue>,
    run: impl FnOnce(&Config, Arc<BridgeSink>, JobCancellation) -> anyhow::Result<Stats>,
) -> (JobEvent, RunSummary) {
    let started_at = Utc::now();
    let started = Instant::now();
    events.push(JobEvent::Started { job_id });
    let sink = Arc::new(BridgeSink::new(job_id, Arc::clone(events), config, started));
    let input_bytes_total = sum_existing_input_bytes(config);
    let result = catch_unwind(AssertUnwindSafe(|| run(config, Arc::clone(&sink), cancel)))
        .unwrap_or_else(|panic| {
            let message = panic
                .downcast_ref::<String>()
                .map(String::as_str)
                .or_else(|| panic.downcast_ref::<&str>().copied())
                .unwrap_or("unknown cause");
            Err(anyhow!("job worker panicked: {message}"))
        });
    let finished = Instant::now();
    let timing = RunTiming {
        started_at,
        finished_at: Utc::now(),
        elapsed: finished.duration_since(started),
    };
    let bridge = sink.finalize_report(finished);
    let mut outcome = match result {
        Ok(stats) => RunOutcome {
            status: RunTerminalStatus::Success,
            mode_effective: stats.mode_effective,
            output_bytes: stats.output_bytes,
            core_pipeline_ms: Some(stats.core_elapsed.as_millis()),
            stats: StatsSnapshot::from_stats(stats),
            error_message: None,
            error_category: None,
        },
        Err(err) => {
            let canceled = is_canceled_error(&err);
            let error_category = match err.downcast_ref::<ConfigError>() {
                Some(ConfigError::OutputExists(_)) => Some("output_exists".to_string()),
                _ => None,
            };
            RunOutcome {
                status: if canceled {
                    RunTerminalStatus::Canceled
                } else {
                    RunTerminalStatus::Error
                },
                mode_effective: bridge.snapshot.mode_effective,
                output_bytes: 0,
                core_pipeline_ms: None,
                stats: bridge.snapshot.to_stats_snapshot(),
                error_message: (!canceled).then(|| format!("{err:#}")),
                error_category,
            }
        }
    };
    outcome.stats.elapsed_ms = timing.elapsed.as_millis();
    outcome.mode_effective = outcome.mode_effective.or(match config.mode {
        Mode::Auto => None,
        mode => Some(mode),
    });
    let summary = build_run_summary(
        job_id,
        config,
        &bridge,
        &timing,
        &outcome,
        input_bytes_total,
    );
    let terminal = match outcome.status {
        RunTerminalStatus::Success => JobEvent::Done {
            job_id,
            stats: outcome.stats,
        },
        RunTerminalStatus::Canceled => JobEvent::Canceled { job_id },
        RunTerminalStatus::Error => JobEvent::Error {
            job_id,
            message: outcome.error_message.unwrap_or_default(),
            category: outcome.error_category,
        },
    };
    (terminal, summary)
}

#[derive(Debug, Default, Clone)]
struct ProgressSnapshot {
    stage: Option<String>,
    files_done: usize,
    files_total: usize,
    stage_items_done: usize,
    stage_items_total: usize,
    current_input_path: Option<String>,
    progress_ppm: Option<u32>,
    tokens_seen: u64,
    unique_tokens: u64,
    duplicates: u64,
    filtered_by_length: u64,
    throughput_tps: u64,
    elapsed_ms: u128,
    eta_ms: Option<u128>,
    mode_effective: Option<Mode>,
}

impl ProgressSnapshot {
    fn to_stats_snapshot(&self) -> StatsSnapshot {
        StatsSnapshot {
            files: self.files_total,
            tokens_seen: self.tokens_seen,
            unique_tokens: self.unique_tokens,
            duplicates: self.duplicates,
            filtered_by_length: self.filtered_by_length,
            elapsed_ms: self.elapsed_ms,
            failed_pdfs: Vec::new(),
            per_file: None,
            auto_available_memory_bytes: None,
            auto_total_memory_bytes: None,
            auto_usable_memory_bytes: None,
            auto_safety_margin_bytes: None,
            auto_estimated_ram_bytes: None,
            auto_sample_tokens: None,
            auto_sample_unique_ratio: None,
            auto_sample_duplicate_ratio: None,
            auto_decision_reason: None,
        }
    }
}

#[derive(Debug)]
struct BridgeState {
    snapshot: ProgressSnapshot,
    started_at: Instant,
    last_emit_at: Instant,
    last_tp_sample_at: Instant,
    last_tp_tokens: u64,
    ewma_tps: f64,
    peak_tps: u64,
    current_stage: Option<String>,
    current_stage_started_at: Option<Instant>,
    active_stage_item_paths: VecDeque<String>,
    stage_durations_ms: BTreeMap<String, u128>,
}

#[derive(Debug)]
struct BridgeSink {
    job_id: JobId,
    events: Arc<EventQueue>,
    ordering: OutputOrdering,
    disk_alphabetical_mode: DiskAlphabeticalMode,
    state: Mutex<BridgeState>,
}

impl BridgeSink {
    const MIN_PROGRESS_INTERVAL: Duration = Duration::from_millis(125);
    const EWMA_ALPHA: f64 = 0.25;

    fn new(job_id: JobId, events: Arc<EventQueue>, config: &Config, now: Instant) -> Self {
        Self {
            job_id,
            events,
            ordering: config.ordering,
            disk_alphabetical_mode: config.disk_alphabetical_mode,
            state: Mutex::new(BridgeState {
                snapshot: ProgressSnapshot {
                    files_total: config.inputs.len(),
                    ..ProgressSnapshot::default()
                },
                started_at: now,
                last_emit_at: now,
                last_tp_sample_at: now,
                last_tp_tokens: 0,
                ewma_tps: 0.0,
                peak_tps: 0,
                current_stage: None,
                current_stage_started_at: None,
                active_stage_item_paths: VecDeque::new(),
                stage_durations_ms: BTreeMap::new(),
            }),
        }
    }

    fn close_current_stage(state: &mut BridgeState, now: Instant) {
        let Some(stage) = state.current_stage.take() else {
            return;
        };
        let Some(started) = state.current_stage_started_at.take() else {
            return;
        };
        let elapsed = now.duration_since(started).as_millis();
        let entry = state.stage_durations_ms.entry(stage).or_insert(0);
        *entry += elapsed;
    }

    fn finalize_report(&self, now: Instant) -> BridgeReport {
        let mut state = match self.state.lock() {
            Ok(lock) => lock,
            Err(_) => {
                return BridgeReport {
                    snapshot: ProgressSnapshot::default(),
                    stage_durations_ms: BTreeMap::new(),
                    peak_throughput_tps: 0,
                };
            }
        };

        Self::close_current_stage(&mut state, now);
        Self::update_derived_metrics(&mut state, now);

        BridgeReport {
            snapshot: state.snapshot.clone(),
            stage_durations_ms: state.stage_durations_ms.clone(),
            peak_throughput_tps: state.peak_tps,
        }
    }

    fn emit_progress(&self, snapshot: &ProgressSnapshot) {
        self.events.push(JobEvent::Progress {
            job_id: self.job_id,
            stage: snapshot.stage.clone(),
            files_done: snapshot.files_done,
            files_total: snapshot.files_total,
            stage_items_done: snapshot.stage_items_done,
            stage_items_total: snapshot.stage_items_total,
            current_input_path: snapshot.current_input_path.clone(),
            progress_ppm: snapshot.progress_ppm,
            tokens_seen: snapshot.tokens_seen,
            unique_tokens: snapshot.unique_tokens,
            duplicates: snapshot.duplicates,
            throughput_tps: snapshot.throughput_tps,
            elapsed_ms: snapshot.elapsed_ms,
            eta_ms: snapshot.eta_ms,
        });
    }

    fn update_derived_metrics(state: &mut BridgeState, now: Instant) {
        let elapsed = now.duration_since(state.started_at);
        let elapsed_ms = elapsed.as_millis();
        state.snapshot.elapsed_ms = elapsed_ms;

        let since_sample = now.duration_since(state.last_tp_sample_at);
        if since_sample >= Duration::from_millis(200)
            && state.snapshot.tokens_seen >= state.last_tp_tokens
        {
            let delta_tokens = state.snapshot.tokens_seen - state.last_tp_tokens;
            let sec = since_sample.as_secs_f64();
            if sec > 0.0 {
                let inst_tps = delta_tokens as f64 / sec;
                state.ewma_tps = if state.ewma_tps > 0.0 {
                    (Self::EWMA_ALPHA * inst_tps) + ((1.0 - Self::EWMA_ALPHA) * state.ewma_tps)
                } else {
                    inst_tps
                };
            }
            state.last_tp_tokens = state.snapshot.tokens_seen;
            state.last_tp_sample_at = now;
        }
        state.snapshot.throughput_tps = state.ewma_tps.max(0.0).round() as u64;
        if state.snapshot.throughput_tps > state.peak_tps {
            state.peak_tps = state.snapshot.throughput_tps;
        }

        state.snapshot.progress_ppm = match state.snapshot.stage.as_deref() {
            Some("ExtractingText" | "ReducingBuckets") => Self::estimate_progress_ppm(
                state.snapshot.stage_items_done,
                state.snapshot.stage_items_total,
            ),
            Some("Tokenizing" | "PartitioningBuckets" | "GeneratingRuns") => {
                Self::estimate_progress_ppm(state.snapshot.files_done, state.snapshot.files_total)
            }
            _ => None,
        };

        state.snapshot.eta_ms = if state.snapshot.files_total > 0
            && state.snapshot.files_done > 0
            && state.snapshot.files_done < state.snapshot.files_total
            && elapsed_ms >= 1_000
        {
            let files_per_ms = state.snapshot.files_done as f64 / elapsed_ms as f64;
            if files_per_ms > 0.0 {
                let remaining = (state.snapshot.files_total - state.snapshot.files_done) as f64;
                Some((remaining / files_per_ms).round() as u128)
            } else {
                None
            }
        } else {
            None
        };
    }

    fn estimate_progress_ppm(files_done: usize, files_total: usize) -> Option<u32> {
        if files_total == 0 {
            return None;
        }
        let ppm = ((files_done as u128) * 1_000_000u128) / (files_total as u128);
        Some(ppm.min(1_000_000u128) as u32)
    }
}

impl ProgressSink for BridgeSink {
    fn on_event(&self, event: ProgressEvent) {
        let mut state = match self.state.lock() {
            Ok(lock) => lock,
            Err(_) => return,
        };
        let now = Instant::now();
        let mut force_emit = false;

        match event {
            ProgressEvent::Stage(stage) => {
                Self::close_current_stage(&mut state, now);
                state.current_stage = Some(stage.to_string());
                state.current_stage_started_at = Some(now);
                state.active_stage_item_paths.clear();
                state.snapshot.stage = Some(stage.to_string());
                state.snapshot.stage_items_done = 0;
                state.snapshot.stage_items_total = 0;
                state.snapshot.current_input_path = None;
                self.events.push(JobEvent::Stage {
                    job_id: self.job_id,
                    stage: stage.to_string(),
                });
                force_emit = true;
            }
            ProgressEvent::FileStarted { index: _, total } => {
                state.snapshot.files_total = total;
            }
            ProgressEvent::FileFinished { index, total } => {
                state.snapshot.files_done = index;
                state.snapshot.files_total = total;
                force_emit = true;
            }
            ProgressEvent::StageItemStarted { total, path } => {
                state.snapshot.stage_items_total = total;
                state
                    .active_stage_item_paths
                    .push_back(path.to_string_lossy().into_owned());
                state.snapshot.current_input_path = state.active_stage_item_paths.front().cloned();
                force_emit = true;
            }
            ProgressEvent::StageItemFinished {
                completed,
                total,
                path,
            } => {
                state.snapshot.stage_items_done = state.snapshot.stage_items_done.max(completed);
                state.snapshot.stage_items_total = total;
                let finished_path = path.to_string_lossy();
                if let Some(idx) = state
                    .active_stage_item_paths
                    .iter()
                    .position(|active_path| active_path == finished_path.as_ref())
                {
                    state.active_stage_item_paths.remove(idx);
                }
                state.snapshot.current_input_path = if state.snapshot.stage_items_done >= total {
                    None
                } else {
                    state.active_stage_item_paths.front().cloned()
                };
                force_emit = true;
            }
            ProgressEvent::TokensSeen(v) => {
                state.snapshot.tokens_seen = state.snapshot.tokens_seen.max(v);
            }
            ProgressEvent::UniqueTokens(v) => {
                state.snapshot.unique_tokens = state.snapshot.unique_tokens.max(v);
            }
            ProgressEvent::Duplicates(v) => {
                state.snapshot.duplicates = state.snapshot.duplicates.max(v);
            }
            ProgressEvent::FilteredByLength(v) => {
                state.snapshot.filtered_by_length = state.snapshot.filtered_by_length.max(v);
            }
            ProgressEvent::ModeResolved(mode) => {
                state.snapshot.mode_effective = Some(mode);
                self.events.push(JobEvent::Plan {
                    job_id: self.job_id,
                    mode_effective: mode_name(mode).to_string(),
                    ordering: ordering_name(self.ordering).to_string(),
                    ordering_effective: effective_ordering_name(
                        Some(mode),
                        self.ordering,
                        self.disk_alphabetical_mode,
                    )
                    .to_string(),
                });
            }
        }

        let elapsed_since_emit = now.duration_since(state.last_emit_at);
        if force_emit || elapsed_since_emit >= Self::MIN_PROGRESS_INTERVAL {
            Self::update_derived_metrics(&mut state, now);
            state.last_emit_at = now;
            self.emit_progress(&state.snapshot);
        }
    }
}

fn build_run_summary(
    job_id: JobId,
    config: &Config,
    bridge: &BridgeReport,
    timing: &RunTiming,
    outcome: &RunOutcome,
    input_bytes_total: u64,
) -> RunSummary {
    let stats = &outcome.stats;
    let status = outcome.status;
    let mode_effective = outcome.mode_effective;
    let reduction_pct = ratio_pct(stats.duplicates, stats.tokens_seen);
    let uniq_pct = ratio_pct(stats.unique_tokens, stats.tokens_seen);
    let elapsed_sec = timing.elapsed.as_secs_f64();
    let avg_throughput_tps = if elapsed_sec > 0.0 {
        ((stats.tokens_seen as f64) / elapsed_sec).round() as u64
    } else {
        0
    };
    let used_disk = mode_effective == Some(Mode::Disk);
    let stage_durations_ms = if bridge.stage_durations_ms.is_empty() {
        None
    } else {
        Some(bridge.stage_durations_ms.clone())
    };

    RunSummary {
        job_id,
        status,
        started_at: timing
            .started_at
            .to_rfc3339_opts(SecondsFormat::Millis, true),
        finished_at: timing
            .finished_at
            .to_rfc3339_opts(SecondsFormat::Millis, true),
        files_total: config.inputs.len(),
        files_done: bridge.snapshot.files_done,
        tokens_seen: stats.tokens_seen,
        unique_tokens: stats.unique_tokens,
        duplicates: stats.duplicates,
        filtered_by_length: stats.filtered_by_length,
        reduction_pct,
        uniq_pct,
        input_bytes_total,
        output_path: config.output.to_string_lossy().to_string(),
        output_bytes: outcome.output_bytes,
        mode: mode_name(config.mode).to_string(),
        mode_effective: mode_effective.map_or("unresolved", mode_name).to_string(),
        ordering: ordering_name(config.ordering).to_string(),
        ordering_effective: effective_ordering_name(
            mode_effective,
            config.ordering,
            config.disk_alphabetical_mode,
        )
        .to_string(),
        disk_alphabetical_mode: used_disk
            .then(|| disk_mode_name(config.disk_alphabetical_mode).to_string()),
        disk_buckets: used_disk.then_some(config.disk_buckets),
        disk_run_bytes: used_disk.then_some(config.disk_run_bytes),
        trim: config.trim,
        drop_empty: config.drop_empty,
        drop_length_min: config.drop_length_min,
        drop_length_max: config.drop_length_max,
        output_separator_raw: escape_separator_raw(&config.output_separator),
        output_separator_preview: separator_preview(&config.output_separator),
        elapsed_ms: stats.elapsed_ms,
        core_pipeline_ms: outcome.core_pipeline_ms,
        avg_throughput_tps,
        peak_throughput_tps: if bridge.peak_throughput_tps > 0 {
            Some(bridge.peak_throughput_tps)
        } else {
            None
        },
        stage_durations_ms,
        auto_available_memory_bytes: stats.auto_available_memory_bytes,
        auto_total_memory_bytes: stats.auto_total_memory_bytes,
        auto_usable_memory_bytes: stats.auto_usable_memory_bytes,
        auto_safety_margin_bytes: stats.auto_safety_margin_bytes,
        auto_estimated_ram_bytes: stats.auto_estimated_ram_bytes,
        auto_sample_tokens: stats.auto_sample_tokens,
        auto_sample_unique_ratio: stats.auto_sample_unique_ratio,
        auto_sample_duplicate_ratio: stats.auto_sample_duplicate_ratio,
        auto_decision_reason: stats.auto_decision_reason.clone(),
        warnings: {
            let mut w = build_warnings(
                config,
                mode_effective,
                status,
                stats.tokens_seen,
                reduction_pct,
                uniq_pct,
            );
            w.extend(stats.failed_pdfs.iter().cloned());
            w
        },
        error_message: outcome.error_message.clone(),
        error_category: outcome.error_category.clone(),
        per_file: stats.per_file.clone(),
    }
}

fn build_warnings(
    config: &Config,
    chosen_mode: Option<Mode>,
    status: RunTerminalStatus,
    tokens_seen: u64,
    reduction_pct: f64,
    uniq_pct: f64,
) -> Vec<String> {
    let mut out = Vec::new();

    if matches!(config.ordering, OutputOrdering::UnorderedFast) {
        out.push("UnorderedFast: output order is not guaranteed.".to_string());
    }

    if matches!(chosen_mode, Some(Mode::Disk))
        && matches!(config.ordering, OutputOrdering::PreserveFirstSeen)
    {
        out.push("DISK + PreserveFirstSeen: global order is not guaranteed.".to_string());
    }

    if matches!(chosen_mode, Some(Mode::Disk))
        && matches!(config.ordering, OutputOrdering::Alphabetical)
        && matches!(
            config.disk_alphabetical_mode,
            DiskAlphabeticalMode::FastBucketLocal
        )
    {
        out.push("Disk alphabetical ordering applies within each bucket.".to_string());
    }

    if config.per_file_stats && matches!(chosen_mode, Some(Mode::Disk)) {
        out.push(
            "per_file_stats is not supported in Disk mode; per_file will be null in the summary."
                .to_string(),
        );
    }

    if config.output_separator.chars().count() > 1 {
        out.push(format!(
            "Output separator uses multiple characters: {}",
            escape_separator_raw(&config.output_separator)
        ));
    }

    if reduction_pct >= 80.0 {
        out.push("Very high duplicate rate detected (>=80%).".to_string());
    }

    if tokens_seen > 0 && uniq_pct <= 20.0 {
        out.push("Very low unique rate detected (<=20%).".to_string());
    }

    match status {
        RunTerminalStatus::Error => {
            out.push("Run failed before publishing a result.".to_string());
        }
        RunTerminalStatus::Canceled => {
            out.push("Run canceled before publishing a result.".to_string());
        }
        RunTerminalStatus::Success => {}
    }

    out
}

fn sum_existing_input_bytes(config: &Config) -> u64 {
    config
        .inputs
        .iter()
        .map(file_len_or_zero)
        .fold(0, u64::saturating_add)
}

fn file_len_or_zero(path: impl AsRef<Path>) -> u64 {
    fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn ratio_pct(part: u64, total: u64) -> f64 {
    if total == 0 {
        return 0.0;
    }
    let raw = (part as f64 * 100.0) / (total as f64);
    (raw * 100.0).round() / 100.0
}

fn mode_name(mode: Mode) -> &'static str {
    match mode {
        Mode::Auto => "auto",
        Mode::Ram => "ram",
        Mode::Disk => "disk",
    }
}

fn ordering_name(ordering: OutputOrdering) -> &'static str {
    match ordering {
        OutputOrdering::PreserveFirstSeen => "preserve_first_seen",
        OutputOrdering::Alphabetical => "alphabetical",
        OutputOrdering::UnorderedFast => "unordered_fast",
    }
}

fn effective_ordering_name(
    mode: Option<Mode>,
    ordering: OutputOrdering,
    disk_alphabetical_mode: DiskAlphabeticalMode,
) -> &'static str {
    match (mode, ordering, disk_alphabetical_mode) {
        (None | Some(Mode::Auto), _, _) => "unresolved",
        (Some(Mode::Disk), OutputOrdering::PreserveFirstSeen, _) => "bucket_local_first_seen",
        (Some(Mode::Disk), OutputOrdering::Alphabetical, DiskAlphabeticalMode::FastBucketLocal) => {
            "bucket_local_alphabetical"
        }
        _ => ordering_name(ordering),
    }
}

fn disk_mode_name(mode: DiskAlphabeticalMode) -> &'static str {
    match mode {
        DiskAlphabeticalMode::FastBucketLocal => "fast_bucket_local",
        DiskAlphabeticalMode::GlobalPerfect => "global_perfect",
    }
}

fn escape_separator_raw(separator: &str) -> String {
    let mut out = String::new();
    for c in separator.chars() {
        match c {
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{000C}' => out.push_str("\\f"),
            '\\' => out.push_str("\\\\"),
            _ => out.push(c),
        }
    }
    out
}

fn separator_preview(separator: &str) -> String {
    let mut out = String::new();
    for c in separator.chars() {
        match c {
            '\n' => out.push('↵'),
            '\r' => out.push('␍'),
            '\t' => out.push('⇥'),
            '\u{000C}' => out.push('␌'),
            _ => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    fn receive(manager: &JobManager, predicate: impl Fn(&JobEvent) -> bool) -> JobEvent {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Some(event) = manager.next_event_timeout(Duration::from_millis(50)) {
                if predicate(&event) {
                    return event;
                }
            }
        }
        panic!("expected job event did not arrive");
    }

    #[test]
    fn admission_serializes_busy_and_terminal_events_before_restart() {
        let manager = JobManager::new();
        let worker_barrier = Arc::new(Barrier::new(2));
        let barrier = Arc::clone(&worker_barrier);
        let first = manager
            .start_with(Config::default(), move |_, _, _| {
                barrier.wait();
                Ok(Stats::default())
            })
            .unwrap();
        let active = manager.active_job_id();
        let busy = manager.start_with(Config::default(), |_, _, _| Ok(Stats::default()));
        worker_barrier.wait();
        assert_eq!(active, Some(first));
        assert!(matches!(
            busy.unwrap_err().downcast_ref::<JobError>(),
            Some(JobError::Busy)
        ));

        receive(
            &manager,
            |event| matches!(event, JobEvent::Done { job_id, .. } if *job_id == first),
        );
        assert!(!manager.is_running());
        let second = manager
            .start_with(Config::default(), |_, _, _| Ok(Stats::default()))
            .unwrap();
        let next = manager.next_event_timeout(Duration::from_secs(5)).unwrap();
        assert!(matches!(next, JobEvent::Summary { job_id, .. } if job_id == first));
        receive(
            &manager,
            |event| matches!(event, JobEvent::Started { job_id } if *job_id == second),
        );
        receive(
            &manager,
            |event| matches!(event, JobEvent::Summary { job_id, .. } if *job_id == second),
        );
    }

    #[test]
    fn worker_unwind_reports_one_error_and_allows_the_next_job() {
        let manager = JobManager::new();
        let failed = manager
            .start_with(Config::default(), |_, sink, _| {
                sink.on_event(ProgressEvent::TokensSeen(3));
                panic!("injected worker failure");
            })
            .unwrap();

        let event = receive(
            &manager,
            |event| matches!(event, JobEvent::Error { job_id, .. } if *job_id == failed),
        );
        assert!(
            matches!(event, JobEvent::Error { message, .. } if message.contains("injected worker failure"))
        );
        let event = manager.next_event_timeout(Duration::from_secs(5)).unwrap();
        let JobEvent::Summary { job_id, summary } = event else {
            panic!("missing failure summary");
        };
        assert_eq!(job_id, failed);
        assert_eq!(summary.status, RunTerminalStatus::Error);
        assert_eq!(summary.tokens_seen, 3);
        assert_eq!(summary.mode_effective, "unresolved");
        assert_eq!(summary.output_bytes, 0);
        assert!(!manager.is_running());
        assert!(manager.try_next_event().is_none());

        let next = manager
            .start_with(Config::default(), |_, _, _| Ok(Stats::default()))
            .unwrap();
        receive(
            &manager,
            |event| matches!(event, JobEvent::Done { job_id, .. } if *job_id == next),
        );
    }

    #[test]
    fn queued_progress_for_a_slow_consumer_is_coalesced_by_stage() {
        let events = Arc::new(EventQueue::default());
        let sink = BridgeSink::new(1, Arc::clone(&events), &Config::default(), Instant::now());
        sink.on_event(ProgressEvent::Stage("Tokenizing"));
        for index in 1..=1000 {
            sink.on_event(ProgressEvent::FileFinished { index, total: 1000 });
        }
        events.push(JobEvent::Canceled { job_id: 1 });

        assert!(matches!(
            events.pop(Duration::ZERO),
            Some(JobEvent::Stage { .. })
        ));
        let mut last = 0;
        let mut progress_events = 0;
        while let Some(event) = events.pop(Duration::ZERO) {
            match event {
                JobEvent::Progress { files_done, .. } => {
                    assert!(files_done >= last);
                    last = files_done;
                    progress_events += 1;
                }
                JobEvent::Canceled { job_id: 1 } => break,
                _ => panic!("unexpected event"),
            }
        }
        assert_eq!(last, 1000);
        assert!(progress_events <= EventQueue::MAX_UNCOALESCED_PROGRESS);
        assert!(events.pop(Duration::ZERO).is_none());
    }

    #[test]
    fn cancellation_and_commit_have_a_single_winner() {
        let canceled = JobCancellation::default();
        assert!(canceled.request());
        assert!(canceled.request());
        assert!(canceled.is_canceled());
        assert!(!canceled.begin_commit());

        let committing = JobCancellation::default();
        assert!(committing.begin_commit());
        assert!(!committing.request());
        assert!(!committing.is_canceled());
    }
}
