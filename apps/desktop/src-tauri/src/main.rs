#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod auxiliary;

use auxiliary::{AuxiliaryCancellation, AuxiliaryOperations};
use dedupe_backend::{
    AppInfo, BackendService, CancelCheck, CancelJobRequest, CancelJobResponse, CheckWordResponse,
    CommandError, EmittedEvent, FrequencyRequest, FrequencyResponse, FuzzyClusterRequest,
    FuzzyClusterResponse, LoadCheckerResponse, RuntimeState, SetOpRequest, SetOpResponse,
    StartJobRequest, StartJobResponse,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

#[derive(Default)]
struct AppState {
    backend: Arc<BackendService>,
    processing: Arc<AtomicBool>,
    auxiliary: AuxiliaryOperations,
}

struct ProcessingGuard(Arc<AtomicBool>);

impl Drop for ProcessingGuard {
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
        if self
            .processing
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .is_err()
        {
            return Err(CommandError {
                category: "busy".into(),
                message: "Another desktop operation is already running.".into(),
                detail: None,
            });
        }

        let guard = ProcessingGuard(Arc::clone(&self.processing));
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
fn path_exists(path: String) -> bool {
    std::path::Path::new(&path).exists()
}

#[tauri::command]
fn default_output_path() -> String {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"));
    let home = home.map(PathBuf::from);
    let desktop = home
        .as_ref()
        .map(|p| p.join("Desktop"))
        .filter(|p| p.is_dir());

    let base = if cfg!(target_os = "windows") || cfg!(target_os = "macos") {
        desktop.or(home)
    } else {
        home
    }
    .or_else(|| std::env::current_dir().ok())
    .unwrap_or_else(|| PathBuf::from("."));

    base.join("ready.csv").to_string_lossy().into_owned()
}

#[tauri::command]
fn next_events(state: tauri::State<'_, AppState>, req: NextEventsRequest) -> Vec<EmittedEvent> {
    let max_events = req.max_events.clamp(1, 256);
    let timeout_ms = req.timeout_ms.min(5_000);
    state
        .backend
        .next_emitted_events_batch(Duration::from_millis(timeout_ms), max_events)
}

#[tauri::command]
fn open_output(req: OpenPathRequest) -> Result<(), String> {
    open_path_with_default_app(&req.path)
}

#[tauri::command]
fn open_output_folder(req: OpenPathRequest) -> Result<(), String> {
    let path = PathBuf::from(req.path);
    let Some(parent) = path.parent() else {
        return Err("output path has no parent directory".to_string());
    };
    open_path_with_default_app(&parent.to_string_lossy())
}

#[tauri::command]
fn export_summary_json(req: ExportSummaryJsonRequest) -> Result<(), String> {
    fs::write(&req.path, req.content)
        .map_err(|e| format!("failed to write summary JSON '{}': {e}", req.path))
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
fn open_external_url(req: OpenExternalUrlRequest) -> Result<(), String> {
    let url = req.url.trim();
    const ALLOWED_PREFIX: &str = "https://github.com/bultodepapas/Dupli-Annihilator-G/releases";

    if !url.starts_with(ALLOWED_PREFIX) {
        return Err("blocked external URL".to_string());
    }

    open_path_with_default_app(url)
}

fn open_path_with_default_app(path: &str) -> Result<(), String> {
    open::that(path).map_err(|e| format!("failed to open '{}': {e}", path))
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
