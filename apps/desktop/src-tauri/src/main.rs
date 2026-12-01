#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod auxiliary;

use auxiliary::{AuxiliaryCancellation, AuxiliaryOperations};
use dedupe_backend::{
    AppInfo, BackendJobEvent, BackendService, CancelCheck, CancelJobRequest, CancelJobResponse,
    CheckWordResponse, CommandError, FrequencyRequest, FrequencyResponse, FuzzyClusterRequest,
    FuzzyClusterResponse, LoadCheckerResponse, RuntimeState, SetOpRequest, SetOpResponse,
    StartJobRequest, StartJobResponse,
};
use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Default)]
struct AppState {
    backend: Arc<BackendService>,
    processing: Arc<AtomicBool>,
    waiting_for_events: Arc<AtomicBool>,
    auxiliary: AuxiliaryOperations,
}

struct BusyGuard(Arc<AtomicBool>);

impl BusyGuard {
    fn try_acquire(busy: &Arc<AtomicBool>) -> Option<Self> {
        busy.compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .ok()?;
        Some(Self(Arc::clone(busy)))
    }
}

impl Drop for BusyGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

impl AppState {
    async fn run_auxiliary<T: Send + 'static>(
        &self,
        operation_id: Option<String>,
        operation: impl FnOnce(&BackendService, &AuxiliaryCancellation) -> Result<T, CommandError>
            + Send
            + 'static,
    ) -> Result<T, CommandError> {
        let worker = self.auxiliary.claim(operation_id)?;
        self.run_background(move |backend| {
            let worker = worker;
            let canceled = || CommandError {
                category: "canceled".into(),
                message: "Operation canceled.".into(),
                detail: None,
            };
            if worker.cancellation.is_canceled() {
                return Err(canceled());
            }
            let result = operation(backend, &worker.cancellation);
            if !worker.cancellation.begin_commit() {
                return Err(canceled());
            }
            result
        })
        .await
    }

    async fn run_background<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&BackendService) -> Result<T, CommandError> + Send + 'static,
    ) -> Result<T, CommandError> {
        let Some(guard) = BusyGuard::try_acquire(&self.processing) else {
            return Err(CommandError {
                category: "busy".into(),
                message: "Another desktop operation is already running.".into(),
                detail: None,
            });
        };

        let backend = Arc::clone(&self.backend);
        tauri::async_runtime::spawn_blocking(move || {
            let _guard = guard;
            if backend.get_runtime_state().is_running {
                return Err(CommandError {
                    category: "busy".into(),
                    message: "A deduplication job is already running.".into(),
                    detail: None,
                });
            }
            operation(&backend)
        })
        .await
        .map_err(|error| CommandError {
            category: "internal_error".into(),
            message: "The desktop worker failed.".into(),
            detail: Some(error.to_string()),
        })?
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NextEventsRequest {
    max_events: usize,
    timeout_ms: u64,
    #[serde(default)]
    progress_interval_ms: u64,
}

#[derive(Serialize)]
struct DashboardEvent {
    topic: &'static str,
    payload: BackendJobEvent,
}

impl From<BackendJobEvent> for DashboardEvent {
    fn from(payload: BackendJobEvent) -> Self {
        Self {
            topic: payload.topic(),
            payload,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenPathRequest {
    path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportSummaryJsonRequest {
    path: String,
    content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenExternalUrlRequest {
    url: String,
}

#[tauri::command]
async fn start_job(
    state: tauri::State<'_, AppState>,
    req: StartJobRequest,
) -> Result<StartJobResponse, CommandError> {
    state
        .run_background(move |backend| backend.start_job(req))
        .await
}

#[tauri::command]
fn cancel_job(state: tauri::State<'_, AppState>, req: CancelJobRequest) -> CancelJobResponse {
    state.backend.cancel_job(req)
}

#[tauri::command]
fn get_app_info(state: tauri::State<'_, AppState>) -> AppInfo {
    state.backend.get_app_info()
}

#[tauri::command]
fn get_runtime_state(state: tauri::State<'_, AppState>) -> RuntimeState {
    state.backend.get_runtime_state()
}

#[tauri::command]
async fn path_exists(path: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || Path::new(&path).exists())
        .await
        .unwrap_or(false)
}

#[tauri::command]
async fn default_output_path() -> Result<String, String> {
    run_system_operation(|| {
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from);

        let base = if cfg!(target_os = "windows") || cfg!(target_os = "macos") {
            home.as_ref()
                .map(|path| path.join("Desktop"))
                .filter(|path| path.is_dir())
                .or(home)
        } else {
            home
        }
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));

        Ok(base.join("ready.csv").to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
async fn next_events(
    state: tauri::State<'_, AppState>,
    req: NextEventsRequest,
) -> Result<Vec<DashboardEvent>, String> {
    let max_events = req.max_events.clamp(1, 256);
    let timeout = Duration::from_millis(req.timeout_ms.min(5_000));
    let progress_interval = Duration::from_millis(req.progress_interval_ms.min(300));
    let guard = if timeout.is_zero() {
        None
    } else {
        BusyGuard::try_acquire(&state.waiting_for_events)
    };
    let Some(guard) = guard else {
        // A waiting reader already owns the blocking slot. A second consumer can
        // still take queued events and receives the same batch shape when empty.
        return Ok(read_events(
            |wait| state.backend.next_event_timeout(wait),
            Duration::ZERO,
            max_events,
            progress_interval,
        ));
    };
    let backend = Arc::clone(&state.backend);
    run_system_operation(move || {
        let _guard = guard;
        Ok(read_events(
            |wait| backend.next_event_timeout(wait),
            timeout,
            max_events,
            progress_interval,
        ))
    })
    .await
}

fn read_events(
    mut next: impl FnMut(Duration) -> Option<BackendJobEvent>,
    timeout: Duration,
    max_events: usize,
    progress_interval: Duration,
) -> Vec<DashboardEvent> {
    let deadline = Instant::now() + timeout;
    let Some(mut first) = next(timeout) else {
        return Vec::new();
    };
    if progress_interval.is_zero() {
        return std::iter::once(first)
            .chain(std::iter::from_fn(|| next(Duration::ZERO)))
            .take(max_events)
            .map(DashboardEvent::from)
            .collect();
    }

    let mut second = None;
    if let Some(job) = progress_job(&first).filter(|_| max_events > 1 && !timeout.is_zero()) {
        let refresh_at = (Instant::now() + progress_interval).min(deadline);
        loop {
            let remaining = refresh_at.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return vec![first.into()];
            }
            let Some(event) = next(remaining) else {
                return vec![first.into()];
            };
            if progress_job(&event) == Some(job) {
                first = event;
                continue;
            }
            // A phase change or terminal event wakes the reader immediately.
            second = Some(event);
            break;
        }
    }

    let mut batch = vec![DashboardEvent::from(first)];
    for event in second
        .into_iter()
        .chain(std::iter::from_fn(|| next(Duration::ZERO)))
        .take(max_events - 1)
    {
        if let Some(previous) = batch.last_mut() {
            if progress_job(&previous.payload).is_some_and(|job| progress_job(&event) == Some(job))
            {
                *previous = event.into();
                continue;
            }
        }
        batch.push(event.into());
    }
    batch
}

fn progress_job(event: &BackendJobEvent) -> Option<u64> {
    match event {
        BackendJobEvent::Progress { job_id, .. } => Some(*job_id),
        _ => None,
    }
}

#[tauri::command]
async fn open_output(req: OpenPathRequest) -> Result<(), String> {
    run_system_operation(move || open_path_with_default_app(&req.path)).await
}

#[tauri::command]
async fn open_output_folder(req: OpenPathRequest) -> Result<(), String> {
    run_system_operation(move || {
        let path = Path::new(&req.path);
        let Some(parent) = path.parent() else {
            return Err("output path has no parent directory".to_string());
        };
        let parent = if parent.as_os_str().is_empty() {
            Path::new(".")
        } else {
            parent
        };
        open_path_with_default_app(parent)
    })
    .await
}

#[tauri::command]
async fn export_summary_json(req: ExportSummaryJsonRequest) -> Result<(), String> {
    run_system_operation(move || {
        fs::write(&req.path, req.content)
            .map_err(|e| format!("failed to write summary JSON '{}': {e}", req.path))
    })
    .await
}

#[tauri::command]
fn prepare_auxiliary_operation(
    state: tauri::State<'_, AppState>,
    operation_id: String,
) -> Result<(), CommandError> {
    state.auxiliary.prepare(operation_id)
}

#[tauri::command]
fn cancel_auxiliary_operation(
    state: tauri::State<'_, AppState>,
    operation_id: String,
) -> Result<CancelJobResponse, CommandError> {
    let acknowledged = state.auxiliary.cancel(&operation_id)?;
    Ok(CancelJobResponse { acknowledged })
}

#[tauri::command]
async fn load_wordlist_for_checker(
    state: tauri::State<'_, AppState>,
    path: String,
    operation_id: Option<String>,
) -> Result<LoadCheckerResponse, CommandError> {
    state
        .run_auxiliary(operation_id, move |backend, cancel| {
            backend.load_wordlist_for_checker_with_control(path, cancel)
        })
        .await
}

#[tauri::command]
fn check_word(
    state: tauri::State<'_, AppState>,
    word: String,
) -> Result<CheckWordResponse, CommandError> {
    state.backend.check_word(word)
}

#[tauri::command]
async fn run_frequency_analysis(
    state: tauri::State<'_, AppState>,
    req: FrequencyRequest,
    operation_id: Option<String>,
) -> Result<FrequencyResponse, CommandError> {
    state
        .run_auxiliary(operation_id, move |backend, cancel| {
            backend.run_frequency_analysis_with_control(req, cancel)
        })
        .await
}

#[tauri::command]
async fn run_set_op(
    state: tauri::State<'_, AppState>,
    req: SetOpRequest,
    operation_id: Option<String>,
) -> Result<SetOpResponse, CommandError> {
    state
        .run_auxiliary(operation_id, move |backend, cancel| {
            backend.run_set_op_with_control(req, cancel)
        })
        .await
}

#[tauri::command]
async fn run_fuzzy_cluster(
    state: tauri::State<'_, AppState>,
    req: FuzzyClusterRequest,
    operation_id: Option<String>,
) -> Result<FuzzyClusterResponse, CommandError> {
    state
        .run_auxiliary(operation_id, move |backend, cancel| {
            backend.run_fuzzy_cluster_with_control(req, cancel)
        })
        .await
}

#[tauri::command]
async fn open_external_url(req: OpenExternalUrlRequest) -> Result<(), String> {
    const ALLOWED_PREFIX: &str = "https://github.com/bultodepapas/Dupli-Annihilator-G/releases";

    if !req.url.trim().starts_with(ALLOWED_PREFIX) {
        return Err("blocked external URL".to_string());
    }

    run_system_operation(move || open_path_with_default_app(req.url.trim())).await
}

async fn run_system_operation<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|error| format!("The desktop operation failed: {error}"))?
}

fn open_path_with_default_app(path: impl AsRef<OsStr>) -> Result<(), String> {
    let path = path.as_ref();
    open::that(path).map_err(|e| format!("failed to open '{}': {e}", path.to_string_lossy()))
}

fn with_app_commands<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            start_job,
            cancel_job,
            get_app_info,
            get_runtime_state,
            path_exists,
            default_output_path,
            next_events,
            open_output,
            open_output_folder,
            export_summary_json,
            open_external_url,
            prepare_auxiliary_operation,
            cancel_auxiliary_operation,
            load_wordlist_for_checker,
            check_word,
            run_frequency_analysis,
            run_set_op,
            run_fuzzy_cluster
        ])
}

fn main() {
    with_app_commands(tauri::Builder::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .run(tauri::generate_context!())
        .expect("failed to run tauri app");
}

#[cfg(test)]
mod tests;
