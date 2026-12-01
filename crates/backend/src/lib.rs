use anyhow::Context;
use dedupe_core::config::FileIdentity;
use dedupe_core::frequency::token_frequency_top_n;
use dedupe_core::{
    fuzzy_dedup_inputs, is_canceled_error, set_op, Canceled, Config, ConfigError,
    DiskAlphabeticalMode, Mode, NoCancel, NoProgress, OutputOrdering, SetOp, WordChecker,
};
use dedupe_job_runner::{JobError, JobEvent, JobId, JobManager};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

const COMPATIBLE_EXTENSIONS: &[&str] = &["txt", "csv", "tsv", "log", "pdf", "epub"];

/// Typed error for invalid user-supplied input paths.
///
#[derive(Debug, thiserror::Error)]
enum InputError {
    #[error("no compatible files found in folder: {0}")]
    NoCompatibleFiles(PathBuf),
    #[error("path is not a file or directory: {0}")]
    UnsupportedPath(PathBuf),
}

fn collect_compatible_files(
    root: &Path,
    directory_has_inputs: &mut HashMap<PathBuf, bool>,
    is_canceled: &impl Fn() -> bool,
    mut accept_file: impl FnMut(PathBuf) -> anyhow::Result<bool>,
) -> anyhow::Result<bool> {
    let root_key = fs::canonicalize(root)
        .with_context(|| format!("cannot resolve input path: {}", root.display()))?;
    if let Some(&has_inputs) = directory_has_inputs.get(&root_key) {
        return Ok(has_inputs);
    }

    let mut dirs = vec![(root.to_path_buf(), root_key.clone())];
    let mut visited = Vec::new();
    let mut found = Vec::new();
    while let Some((dir, key)) = dirs.pop() {
        check_discovery_canceled(is_canceled)?;
        let directory_index = visited.len();
        visited.push(key.clone());
        if directory_has_inputs.contains_key(&key) {
            continue;
        }
        directory_has_inputs.insert(key.clone(), false);
        for entry in fs::read_dir(&dir)
            .with_context(|| format!("cannot read directory: {}", dir.display()))?
        {
            check_discovery_canceled(is_canceled)?;
            let entry =
                entry.with_context(|| format!("error reading entry in: {}", dir.display()))?;
            let path = entry.path();
            let file_type = entry
                .file_type()
                .with_context(|| format!("cannot stat: {}", path.display()))?;
            if file_type.is_dir() {
                dirs.push((path, key.join(entry.file_name())));
            } else if file_type.is_file()
                && path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| {
                        COMPATIBLE_EXTENSIONS
                            .iter()
                            .any(|supported| supported.eq_ignore_ascii_case(ext))
                    })
            {
                found.push((path, directory_index));
            }
        }
    }
    found.sort_unstable_by(|(left, _), (right, _)| left.cmp(right));
    for (path, directory_index) in found {
        check_discovery_canceled(is_canceled)?;
        if accept_file(path)? {
            *directory_has_inputs
                .get_mut(&visited[directory_index])
                .expect("scanned directory is missing") = true;
        }
    }

    // A skipped subtree can still make its parent a valid input folder.
    for key in visited.into_iter().rev() {
        if key != root_key && directory_has_inputs[&key] {
            if let Some(parent) = key.parent().and_then(|parent| directory_has_inputs.get_mut(parent)) {
                *parent = true;
            }
        }
    }
    Ok(directory_has_inputs[&root_key])
}

fn expand_paths(
    paths: impl IntoIterator<Item = PathBuf>,
    output: Option<&Path>,
    is_canceled: &impl Fn() -> bool,
) -> anyhow::Result<Vec<PathBuf>> {
    check_discovery_canceled(is_canceled)?;
    let output_identity = output.map(FileIdentity::existing).transpose()?.flatten();
    let matches_output = |path: &Path| match &output_identity {
        Some(output) => output.matches(path),
        None => Ok(false),
    };
    let mut seen = HashSet::new();
    let mut directory_has_inputs = HashMap::new();
    let mut inputs = Vec::new();
    let mut add_input = |path: PathBuf| -> anyhow::Result<()> {
        let resolved = fs::canonicalize(&path)
            .with_context(|| format!("cannot resolve input path: {}", path.display()))?;
        if seen.insert(resolved) {
            inputs.push(path);
        }
        Ok(())
    };

    for path in paths {
        check_discovery_canceled(is_canceled)?;
        let metadata = fs::metadata(&path)
            .with_context(|| format!("cannot access path: {}", path.display()))?;
        if metadata.is_file() {
            if matches_output(&path)? {
                return Err(ConfigError::InputIsOutput(path).into());
            }
            add_input(path)?;
        } else if metadata.is_dir() {
            let has_inputs = collect_compatible_files(
                &path,
                &mut directory_has_inputs,
                is_canceled,
                |input| {
                    if matches_output(&input)? {
                        return Ok(false);
                    }
                    add_input(input)?;
                    Ok(true)
                },
            )?;
            if !has_inputs {
                return Err(InputError::NoCompatibleFiles(path).into());
            }
        } else {
            return Err(InputError::UnsupportedPath(path).into());
        }
    }
    Ok(inputs)
}

fn check_discovery_canceled(is_canceled: &impl Fn() -> bool) -> anyhow::Result<()> {
    if is_canceled() {
        return Err(Canceled.into());
    }
    Ok(())
}

pub use dedupe_core::{CancelCheck, CancellationToken};
pub use dedupe_job_runner::JobEvent as BackendJobEvent;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApiMode {
    Auto,
    Ram,
    Disk,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApiOrdering {
    PreserveFirstSeen,
    Alphabetical,
    UnorderedFast,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApiDiskAlphabeticalMode {
    FastBucketLocal,
    GlobalPerfect,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartJobConfig<P = String> {
    pub inputs: Vec<P>,
    pub output: P,
    #[serde(default)]
    pub allow_overwrite: bool,
    #[serde(default = "default_separator")]
    pub output_separator: String,
    #[serde(default)]
    pub interpret_separator_escapes: bool,
    #[serde(default = "default_mode")]
    pub mode: ApiMode,
    #[serde(default = "default_ordering")]
    pub ordering: ApiOrdering,
    #[serde(default = "default_trim")]
    pub trim: bool,
    #[serde(default = "default_drop_empty")]
    pub drop_empty: bool,
    #[serde(default)]
    pub drop_length_min: Option<usize>,
    #[serde(default)]
    pub drop_length_max: Option<usize>,
    #[serde(default = "default_disk_buckets")]
    pub disk_buckets: usize,
    #[serde(default = "default_disk_alphabetical_mode")]
    pub disk_alphabetical_mode: ApiDiskAlphabeticalMode,
    #[serde(default = "default_disk_run_bytes")]
    pub disk_run_bytes: usize,
    #[serde(default)]
    pub per_file_stats: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartJobRequest {
    pub config: StartJobConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StartJobResponse {
    pub job_id: JobId,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelJobRequest {
    pub job_id: JobId,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CancelJobResponse {
    pub acknowledged: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub app_name: String,
    pub app_version: String,
    pub backend_version: String,
    pub update_channel: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeState {
    pub is_running: bool,
    pub active_job_id: Option<JobId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub category: String,
    pub message: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EmittedEvent {
    pub topic: String,
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoadCheckerResponse {
    pub word_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckWordResponse {
    pub found: bool,
    pub word_count: usize,
}

/// Request payload for [`BackendService::run_frequency_analysis`].
///
/// Only the filter fields that `token_frequency` uses are exposed here.
/// Mode, ordering, and output path are irrelevant (no file is written).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrequencyRequest {
    /// Input file paths or directory paths (expanded with the same rules as
    /// [`StartJobConfig`]).
    pub inputs: Vec<String>,
    /// Strip leading/trailing whitespace from each token (default: `true`).
    #[serde(default = "default_trim")]
    pub trim: bool,
    /// Drop empty tokens after trimming (default: `true`).
    #[serde(default = "default_drop_empty")]
    pub drop_empty: bool,
    /// Drop tokens whose character length is within `[min, max]` (inclusive).
    #[serde(default)]
    pub drop_length_min: Option<usize>,
    #[serde(default)]
    pub drop_length_max: Option<usize>,
    /// Return only the N most-frequent tokens.  `None` returns all tokens.
    #[serde(default)]
    pub top_n: Option<usize>,
}

/// One entry in the frequency table.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FrequencyEntry {
    pub token: String,
    pub count: u64,
}

/// Response payload for [`BackendService::run_frequency_analysis`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FrequencyResponse {
    /// Frequency table, sorted descending by count, ties broken alphabetically.
    /// Truncated to `top_n` entries when that field was set in the request.
    pub entries: Vec<FrequencyEntry>,
    /// Total tokens observed across all input files (before any filters).
    pub tokens_seen: u64,
    /// Total tokens accepted by the filters (including repeated tokens).
    #[serde(default)]
    pub tokens_accepted: u64,
    /// Total tokens removed by the length filter.
    #[serde(default)]
    pub filtered_by_length: u64,
    /// Total distinct tokens found (= full table length before `top_n` cap).
    pub unique_tokens: u64,
}

// ── Set-operation types ───────────────────────────────────────────────────────

/// Which relational set operation to perform.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApiSetOp {
    /// Tokens in the left group not present in the right.
    Diff,
    /// Tokens present in both groups.
    Intersect,
    /// All unique tokens across both groups.
    Union,
}

/// Request payload for [`BackendService::run_set_op`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetOpRequest {
    /// Left-side input file or directory paths.
    pub left: Vec<String>,
    /// Right-side input file or directory paths.
    pub right: Vec<String>,
    /// Which operation to compute.
    pub op: ApiSetOp,
    /// Output file path (required — the result is written to disk).
    pub output: String,
    /// Allow overwriting an existing output file without error.
    #[serde(default)]
    pub allow_overwrite: bool,
    /// Output token ordering.
    #[serde(default = "default_ordering")]
    pub ordering: ApiOrdering,
    /// Strip leading/trailing whitespace from each token (default: `true`).
    #[serde(default = "default_trim")]
    pub trim: bool,
    /// Drop empty tokens after trimming (default: `true`).
    #[serde(default = "default_drop_empty")]
    pub drop_empty: bool,
    /// Drop tokens whose character length is within `[min, max]` (inclusive).
    #[serde(default)]
    pub drop_length_min: Option<usize>,
    #[serde(default)]
    pub drop_length_max: Option<usize>,
    /// Output separator string (default: `"\n"`).
    #[serde(default = "default_separator")]
    pub output_separator: String,
    /// When `true`, interpret `\n`, `\t`, etc. in `output_separator`.
    #[serde(default)]
    pub interpret_separator_escapes: bool,
}

/// Response payload for [`BackendService::run_set_op`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetOpResponse {
    /// Number of unique tokens written to the output file.
    pub unique_tokens: u64,
    /// Total tokens read from both left and right inputs (before filters).
    pub tokens_seen: u64,
    /// Wall-clock milliseconds spent on the operation.
    pub elapsed_ms: u64,
    /// The resolved output path (echoed back for convenience).
    pub output_path: String,
}

// ── Fuzzy-cluster types ───────────────────────────────────────────────────────

/// Request payload for [`BackendService::run_fuzzy_cluster`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FuzzyClusterRequest {
    /// Input file or directory paths (expanded with the same rules as
    /// [`StartJobConfig`]).
    pub inputs: Vec<String>,
    /// Output file path (required — the clustered result is written to disk).
    pub output: String,
    /// Allow overwriting an existing output file without error.
    #[serde(default)]
    pub allow_overwrite: bool,
    /// Maximum Levenshtein edit distance for two tokens to be considered
    /// near-duplicates.  Valid range: 1–10.  Typical values: 1 or 2.
    #[serde(default = "default_max_edit_distance")]
    pub max_edit_distance: usize,
    /// Output token ordering.
    #[serde(default = "default_ordering")]
    pub ordering: ApiOrdering,
    /// Strip leading/trailing whitespace from each token (default: `true`).
    #[serde(default = "default_trim")]
    pub trim: bool,
    /// Drop empty tokens after trimming (default: `true`).
    #[serde(default = "default_drop_empty")]
    pub drop_empty: bool,
    /// Drop tokens whose character length is within `[min, max]` (inclusive).
    #[serde(default)]
    pub drop_length_min: Option<usize>,
    #[serde(default)]
    pub drop_length_max: Option<usize>,
    /// Output separator string (default: `"\n"`).
    #[serde(default = "default_separator")]
    pub output_separator: String,
    /// When `true`, interpret `\n`, `\t`, etc. in `output_separator`.
    #[serde(default)]
    pub interpret_separator_escapes: bool,
}

/// Response payload for [`BackendService::run_fuzzy_cluster`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FuzzyClusterResponse {
    /// Total tokens seen across all input files (before exact dedup).
    pub tokens_seen: u64,
    /// Distinct tokens after exact dedup — size of the fuzzy-pass input.
    pub exact_unique: u64,
    /// Clusters produced (= tokens written to the output file).
    pub clusters_found: u64,
    /// Wall-clock milliseconds for the entire operation.
    pub elapsed_ms: u64,
    /// The resolved output path (echoed back for convenience).
    pub output_path: String,
}

fn default_max_edit_distance() -> usize {
    1
}

pub struct BackendService {
    manager: JobManager,
    checker: Mutex<Option<WordChecker>>,
}

impl Default for BackendService {
    fn default() -> Self {
        Self::new()
    }
}

impl BackendService {
    pub fn new() -> Self {
        Self {
            manager: JobManager::new(),
            checker: Mutex::new(None),
        }
    }

    pub fn start_job(&self, req: StartJobRequest) -> Result<StartJobResponse, CommandError> {
        self.start_job_with_paths(req.config, &|| false)
    }

    pub fn start_job_native(
        &self,
        config: StartJobConfig<PathBuf>,
        is_canceled: impl Fn() -> bool,
    ) -> Result<StartJobResponse, CommandError> {
        self.start_job_with_paths(config, &is_canceled)
    }

    fn start_job_with_paths(
        &self,
        config: StartJobConfig<impl Into<PathBuf>>,
        is_canceled: &impl Fn() -> bool,
    ) -> Result<StartJobResponse, CommandError> {
        let cfg = config
            .into_core_config(is_canceled)
            .map_err(map_anyhow_to_command_error)?;
        cfg.validate()
            .map_err(|err| map_anyhow_to_command_error(err.into()))?;
        cfg.validate_output_path()
            .map_err(map_anyhow_to_command_error)?;
        check_discovery_canceled(is_canceled).map_err(map_anyhow_to_command_error)?;
        let job_id = self
            .manager
            .start_job(cfg)
            .map_err(map_anyhow_to_command_error)?;
        Ok(StartJobResponse { job_id })
    }

    pub fn cancel_job(&self, req: CancelJobRequest) -> CancelJobResponse {
        let acknowledged = self.manager.cancel_job(req.job_id);
        CancelJobResponse { acknowledged }
    }

    pub fn get_app_info(&self) -> AppInfo {
        AppInfo {
            app_name: "Dupli-Annihilator-G".to_string(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            backend_version: env!("CARGO_PKG_VERSION").to_string(),
            update_channel: resolve_update_channel(),
        }
    }

    pub fn get_runtime_state(&self) -> RuntimeState {
        let active_job_id = self.manager.active_job_id();
        RuntimeState {
            is_running: active_job_id.is_some(),
            active_job_id,
        }
    }

    pub fn load_wordlist_for_checker(
        &self,
        path: String,
    ) -> Result<LoadCheckerResponse, CommandError> {
        self.load_wordlist_for_checker_with_control(path, &NoCancel)
    }

    pub fn load_wordlist_for_checker_with_control<C: CancelCheck>(
        &self,
        path: String,
        cancel: &C,
    ) -> Result<LoadCheckerResponse, CommandError> {
        let wc = WordChecker::load_with_control(Path::new(&path), cancel)
            .map_err(map_anyhow_to_command_error)?;
        let word_count = wc.len();
        let mut guard = self.checker.lock().map_err(|_| CommandError {
            category: "internal_error".to_string(),
            message: "wordlist checker lock poisoned".to_string(),
            detail: None,
        })?;
        if !cancel.begin_commit() {
            return Err(map_anyhow_to_command_error(Canceled.into()));
        }
        let previous = guard.replace(wc);
        drop(guard);
        drop(previous);
        Ok(LoadCheckerResponse { word_count })
    }

    pub fn check_word(&self, word: String) -> Result<CheckWordResponse, CommandError> {
        let guard = self.checker.lock().map_err(|_| CommandError {
            category: "internal_error".to_string(),
            message: "wordlist checker lock poisoned".to_string(),
            detail: None,
        })?;
        match guard.as_ref() {
            None => Err(CommandError {
                category: "checker_not_loaded".to_string(),
                message: "No wordlist loaded. Call load_wordlist_for_checker first.".to_string(),
                detail: None,
            }),
            Some(wc) => Ok(CheckWordResponse {
                found: wc.contains(&word),
                word_count: wc.len(),
            }),
        }
    }

    /// Run a synchronous frequency analysis over the given inputs and return
    /// a ranked token → count table.
    ///
    /// See [`Self::run_frequency_analysis_with_control`] for cancellation.
    pub fn run_frequency_analysis(
        &self,
        req: FrequencyRequest,
    ) -> Result<FrequencyResponse, CommandError> {
        self.run_frequency_analysis_with_control(req, &NoCancel)
    }

    pub fn run_frequency_analysis_with_control<C: CancelCheck>(
        &self,
        req: FrequencyRequest,
        cancel: &C,
    ) -> Result<FrequencyResponse, CommandError> {
        let inputs = expand_paths(req.inputs.into_iter().map(PathBuf::from), None, &|| {
            cancel.is_canceled()
        })
        .map_err(map_anyhow_to_command_error)?;
        if inputs.is_empty() {
            return Err(CommandError {
                category: "invalid_config".to_string(),
                message: "no input files provided".to_string(),
                detail: None,
            });
        }

        let config = Config {
            inputs,
            trim: req.trim,
            drop_empty: req.drop_empty,
            drop_length_min: req.drop_length_min,
            drop_length_max: req.drop_length_max,
            ..Config::default()
        };

        let result = token_frequency_top_n(&config, req.top_n, &NoProgress, cancel)
            .map_err(map_anyhow_to_command_error)?;
        let mut entries = Vec::with_capacity(result.entries.len());
        for (index, (token, count)) in result.entries.into_iter().enumerate() {
            if index % 1024 == 0 && cancel.is_canceled() {
                return Err(map_anyhow_to_command_error(Canceled.into()));
            }
            entries.push(FrequencyEntry {
                token: token.into(),
                count,
            });
        }
        if !cancel.begin_commit() {
            return Err(map_anyhow_to_command_error(Canceled.into()));
        }

        Ok(FrequencyResponse {
            entries,
            tokens_seen: result.tokens_seen,
            tokens_accepted: result.tokens_accepted,
            filtered_by_length: result.filtered_by_length,
            unique_tokens: result.unique_tokens,
        })
    }

    pub fn run_set_op(&self, req: SetOpRequest) -> Result<SetOpResponse, CommandError> {
        self.run_set_op_with_control(req, &NoCancel)
    }

    pub fn run_set_op_with_control<C: CancelCheck>(
        &self,
        req: SetOpRequest,
        cancel: &C,
    ) -> Result<SetOpResponse, CommandError> {
        let output_path = PathBuf::from(req.output);
        let left = expand_paths(
            req.left.into_iter().map(PathBuf::from),
            Some(&output_path),
            &|| cancel.is_canceled(),
        )
        .map_err(map_anyhow_to_command_error)?;
        if left.is_empty() {
            return Err(CommandError {
                category: "invalid_config".to_string(),
                message: "left: no input files provided".to_string(),
                detail: None,
            });
        }

        let right = expand_paths(
            req.right.into_iter().map(PathBuf::from),
            Some(&output_path),
            &|| cancel.is_canceled(),
        )
        .map_err(map_anyhow_to_command_error)?;

        let output_separator = if req.interpret_separator_escapes {
            parse_escaped_separator(&req.output_separator)
        } else {
            req.output_separator
        };

        let config = Config {
            inputs: left,
            output: output_path.clone(),
            allow_overwrite: req.allow_overwrite,
            output_separator,
            ordering: map_ordering(req.ordering),
            trim: req.trim,
            drop_empty: req.drop_empty,
            drop_length_min: req.drop_length_min,
            drop_length_max: req.drop_length_max,
            ..Config::default()
        };
        config
            .validate_output_path()
            .map_err(map_anyhow_to_command_error)?;

        let op = match req.op {
            ApiSetOp::Diff => SetOp::Diff,
            ApiSetOp::Intersect => SetOp::Intersect,
            ApiSetOp::Union => SetOp::Union,
        };

        let stats = set_op(&right, op, &config, &NoProgress, cancel)
            .map_err(map_anyhow_to_command_error)?;

        Ok(SetOpResponse {
            unique_tokens: stats.unique_tokens,
            tokens_seen: stats.tokens_seen,
            elapsed_ms: stats.elapsed.as_millis() as u64,
            output_path: output_path.to_string_lossy().into_owned(),
        })
    }

    /// Run a synchronous fuzzy-cluster dedup over the given inputs.
    ///
    /// Phase 1 performs exact deduplication to reduce the token set; Phase 2
    /// groups near-duplicates via Levenshtein + Union-Find and writes the result.
    pub fn run_fuzzy_cluster(
        &self,
        req: FuzzyClusterRequest,
    ) -> Result<FuzzyClusterResponse, CommandError> {
        self.run_fuzzy_cluster_with_control(req, &NoCancel)
    }

    pub fn run_fuzzy_cluster_with_control<C: CancelCheck>(
        &self,
        req: FuzzyClusterRequest,
        cancel: &C,
    ) -> Result<FuzzyClusterResponse, CommandError> {
        let output_path = PathBuf::from(req.output);
        let inputs = expand_paths(
            req.inputs.into_iter().map(PathBuf::from),
            Some(&output_path),
            &|| cancel.is_canceled(),
        )
        .map_err(map_anyhow_to_command_error)?;
        if inputs.is_empty() {
            return Err(CommandError {
                category: "invalid_config".to_string(),
                message: "no input files provided".to_string(),
                detail: None,
            });
        }

        let output_separator = if req.interpret_separator_escapes {
            parse_escaped_separator(&req.output_separator)
        } else {
            req.output_separator
        };

        let config = Config {
            inputs,
            output: output_path.clone(),
            allow_overwrite: req.allow_overwrite,
            output_separator,
            ordering: map_ordering(req.ordering),
            trim: req.trim,
            drop_empty: req.drop_empty,
            drop_length_min: req.drop_length_min,
            drop_length_max: req.drop_length_max,
            ..Config::default()
        };
        config
            .validate_output_path()
            .map_err(map_anyhow_to_command_error)?;

        let stats = fuzzy_dedup_inputs(&config, req.max_edit_distance, &NoProgress, cancel)
            .map_err(map_anyhow_to_command_error)?;

        Ok(FuzzyClusterResponse {
            tokens_seen: stats.tokens_seen,
            exact_unique: stats.exact_unique,
            clusters_found: stats.clusters_found,
            elapsed_ms: stats.elapsed.as_millis() as u64,
            output_path: output_path.to_string_lossy().into_owned(),
        })
    }

    pub fn try_next_emitted_event(&self) -> Option<EmittedEvent> {
        self.try_next_event().map(EmittedEvent::from)
    }

    pub fn next_emitted_event_timeout(&self, timeout: Duration) -> Option<EmittedEvent> {
        self.next_event_timeout(timeout).map(EmittedEvent::from)
    }

    pub fn drain_emitted_events(&self) -> Vec<EmittedEvent> {
        self.drain_events()
            .into_iter()
            .map(EmittedEvent::from)
            .collect()
    }

    pub fn next_emitted_events_batch(
        &self,
        timeout: Duration,
        max_events: usize,
    ) -> Vec<EmittedEvent> {
        if max_events == 0 {
            return Vec::new();
        }

        let mut out = Vec::with_capacity(max_events.min(256));
        let Some(first) = self.next_event_timeout(timeout) else {
            return out;
        };
        out.push(EmittedEvent::from(first));

        while out.len() < max_events {
            let Some(next) = self.try_next_event() else {
                break;
            };
            out.push(EmittedEvent::from(next));
        }

        out
    }

    pub fn try_next_event(&self) -> Option<JobEvent> {
        self.manager.try_next_event()
    }

    pub fn next_event_timeout(&self, timeout: Duration) -> Option<JobEvent> {
        self.manager.next_event_timeout(timeout)
    }

    pub fn drain_events(&self) -> Vec<JobEvent> {
        self.manager.drain_events()
    }
}

fn resolve_update_channel() -> String {
    let from_env = std::env::var("DUPLI_UPDATE_CHANNEL").unwrap_or_default();
    let normalized = from_env.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        "stable".to_string()
    } else {
        normalized
    }
}

impl<P: Into<PathBuf>> StartJobConfig<P> {
    fn into_core_config(self, is_canceled: &impl Fn() -> bool) -> anyhow::Result<Config> {
        check_discovery_canceled(is_canceled)?;
        let output_separator = if self.interpret_separator_escapes {
            parse_escaped_separator(&self.output_separator)
        } else {
            self.output_separator
        };

        let output = self.output.into();
        Ok(Config {
            inputs: expand_paths(
                self.inputs.into_iter().map(Into::into),
                Some(&output),
                is_canceled,
            )?,
            output,
            allow_overwrite: self.allow_overwrite,
            output_separator,
            mode: map_mode(self.mode),
            ordering: map_ordering(self.ordering),
            trim: self.trim,
            drop_empty: self.drop_empty,
            drop_length_min: self.drop_length_min,
            drop_length_max: self.drop_length_max,
            disk_buckets: self.disk_buckets,
            disk_alphabetical_mode: map_disk_mode(self.disk_alphabetical_mode),
            disk_run_bytes: self.disk_run_bytes,
            per_file_stats: self.per_file_stats,
        })
    }
}

impl From<JobEvent> for EmittedEvent {
    fn from(value: JobEvent) -> Self {
        let topic = value.topic().to_string();
        let payload = value.to_json_value();
        Self { topic, payload }
    }
}

fn map_mode(mode: ApiMode) -> Mode {
    match mode {
        ApiMode::Auto => Mode::Auto,
        ApiMode::Ram => Mode::Ram,
        ApiMode::Disk => Mode::Disk,
    }
}

fn map_ordering(ordering: ApiOrdering) -> OutputOrdering {
    match ordering {
        ApiOrdering::PreserveFirstSeen => OutputOrdering::PreserveFirstSeen,
        ApiOrdering::Alphabetical => OutputOrdering::Alphabetical,
        ApiOrdering::UnorderedFast => OutputOrdering::UnorderedFast,
    }
}

fn map_disk_mode(mode: ApiDiskAlphabeticalMode) -> DiskAlphabeticalMode {
    match mode {
        ApiDiskAlphabeticalMode::FastBucketLocal => DiskAlphabeticalMode::FastBucketLocal,
        ApiDiskAlphabeticalMode::GlobalPerfect => DiskAlphabeticalMode::GlobalPerfect,
    }
}

fn map_anyhow_to_command_error(err: anyhow::Error) -> CommandError {
    let message = err.to_string();
    let category = if matches!(err.downcast_ref::<JobError>(), Some(JobError::Busy)) {
        "job_busy"
    } else if matches!(
        err.downcast_ref::<ConfigError>(),
        Some(ConfigError::OutputExists(_))
    ) {
        "output_exists"
    } else if err.downcast_ref::<ConfigError>().is_some()
        || err.downcast_ref::<InputError>().is_some()
    {
        "invalid_config"
    } else if is_canceled_error(&err) {
        "canceled"
    } else {
        "runtime_error"
    };

    CommandError {
        category: category.to_string(),
        message,
        detail: Some(format!("{err:#}")),
    }
}

fn parse_escaped_separator(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();

    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }

        match chars.next() {
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('r') => {
                if matches!(chars.peek(), Some('n')) {
                    chars.next();
                    out.push('\r');
                    out.push('\n');
                } else {
                    out.push('\r');
                }
            }
            Some('f') => out.push('\u{000C}'),
            Some('\\') => out.push('\\'),
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }

    out
}

fn default_mode() -> ApiMode {
    ApiMode::Auto
}

fn default_ordering() -> ApiOrdering {
    ApiOrdering::PreserveFirstSeen
}

fn default_trim() -> bool {
    true
}

fn default_drop_empty() -> bool {
    true
}

fn default_disk_buckets() -> usize {
    256
}

fn default_disk_alphabetical_mode() -> ApiDiskAlphabeticalMode {
    ApiDiskAlphabeticalMode::FastBucketLocal
}

fn default_disk_run_bytes() -> usize {
    256 * 1024 * 1024
}

fn default_separator() -> String {
    "\n".to_string()
}
