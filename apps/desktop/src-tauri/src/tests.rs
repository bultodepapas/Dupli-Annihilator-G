use super::{read_events, with_app_commands, AppState, BusyGuard};
use dedupe_backend::{BackendJobEvent, CancelCheck};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{
    ipc::{CallbackFn, InvokeBody, InvokeResponse},
    test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY},
    webview::InvokeRequest,
    Manager, WebviewWindow, WebviewWindowBuilder,
};

fn invoke(
    webview: &WebviewWindow<MockRuntime>,
    command: &str,
    body: Value,
) -> Result<Value, Value> {
    get_ipc_response(webview, request(command, body))
        .map(|response| response.deserialize().unwrap())
}

fn request(command: &str, body: Value) -> InvokeRequest {
    InvokeRequest {
        cmd: command.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: "tauri://localhost".parse().unwrap(),
        body: InvokeBody::Json(body),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.to_owned(),
    }
}

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path =
            std::env::temp_dir().join(format!("dupli-desktop-{}-{nonce}", std::process::id()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn long_event_poll_releases_the_ipc_dispatcher_before_the_timeout() {
    let app = with_app_commands(mock_builder())
        .build(mock_context(noop_assets()))
        .unwrap();
    let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();

    let timeout_ms = 500;
    let (responded, response) = mpsc::channel();
    let started = Instant::now();
    webview.clone().on_message(
        request(
            "next_events",
            json!({"req": {"maxEvents": 64, "timeoutMs": timeout_ms}}),
        ),
        Box::new(move |_, _, result, _, _| responded.send(result).unwrap()),
    );
    let dispatched_in = started.elapsed();
    assert_eq!(
        invoke(&webview, "get_runtime_state", json!({})).unwrap()["isRunning"],
        false
    );
    let status_in = started.elapsed();
    let InvokeResponse::Ok(response) = response.recv_timeout(Duration::from_secs(5)).unwrap()
    else {
        panic!("expected an empty batch");
    };
    assert_eq!(response.deserialize::<Value>().unwrap(), json!([]));
    println!(
        "IPC dispatch {dispatched_in:?}, runtime query {status_in:?}, poll response {:?}",
        started.elapsed()
    );
    assert!(
        status_in < Duration::from_millis(timeout_ms),
        "runtime query waited for the event poll"
    );
}

#[test]
fn one_timed_poll_leaves_immediate_dashboard_polls_available() {
    let app = with_app_commands(mock_builder())
        .build(mock_context(noop_assets()))
        .unwrap();
    let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();

    let state = app.state::<AppState>();
    let waiting = BusyGuard::try_acquire(&state.waiting_for_events).unwrap();
    let poll = |timeout| {
        invoke(
            &webview,
            "next_events",
            json!({"req": {"maxEvents": 1, "timeoutMs": timeout}}),
        )
    };
    assert_eq!(poll(1).unwrap(), json!([]));
    assert_eq!(poll(0).unwrap(), json!([]));
    drop(waiting);
    assert_eq!(poll(1).unwrap(), json!([]));
}

#[test]
fn dashboard_wait_coalesces_progress_without_losing_phases_jobs_or_terminal_events() {
    let progress = |job_id, tokens_seen| BackendJobEvent::Progress {
        job_id,
        stage: Some("Tokenizing".into()),
        files_done: 0,
        files_total: 1,
        stage_items_done: 0,
        stage_items_total: 0,
        current_input_path: None,
        progress_ppm: None,
        tokens_seen,
        unique_tokens: tokens_seen,
        duplicates: 0,
        throughput_tps: 1,
        elapsed_ms: 1,
        eta_ms: None,
    };
    let stage = BackendJobEvent::Stage {
        job_id: 1,
        stage: "WritingOutput".into(),
    };
    let canceled = BackendJobEvent::Canceled { job_id: 2 };
    let input = [
        progress(1, 1),
        progress(1, 2),
        stage.clone(),
        progress(1, 3),
        progress(1, 4),
        progress(2, 1),
        canceled.clone(),
    ];
    let timeout = Duration::from_millis(500);
    let interval = Duration::from_millis(300);
    let mut events = input.clone().into_iter();
    let batch = read_events(|_| events.next(), timeout, 64, interval);
    assert_eq!(
        batch
            .into_iter()
            .map(|event| event.payload)
            .collect::<Vec<_>>(),
        [
            progress(1, 2),
            stage,
            progress(1, 4),
            progress(2, 1),
            canceled
        ]
    );
    assert!(events.next().is_none());

    let mut events = input.clone().into_iter();
    let batch = read_events(|_| events.next(), timeout, 64, Duration::ZERO);
    assert_eq!(
        batch
            .into_iter()
            .map(|event| event.payload)
            .collect::<Vec<_>>(),
        input
    );
}

#[test]
fn ipc_preserves_no_clobber_and_delivers_complete_auto_summary() {
    let fixture = Fixture::new();
    let input = fixture.0.join("in.txt");
    let output = fixture.0.join("result.txt");
    fs::write(&input, "alpha\nalpha\nbeta\n").unwrap();
    fs::write(&output, "preserve me").unwrap();

    let app = with_app_commands(mock_builder())
        .build(mock_context(noop_assets()))
        .unwrap();
    let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let mut request = json!({
        "req": {
            "config": {
                "inputs": [input],
                "output": output,
                "mode": "auto",
                "allowOverwrite": false,
                "perFileStats": true,
            }
        }
    });

    let conflict = invoke(&webview, "start_job", request.clone()).unwrap_err();
    assert_eq!(conflict["category"], "output_exists");
    assert_eq!(fs::read_to_string(&output).unwrap(), "preserve me");

    request["req"]["config"]["allowOverwrite"] = json!(true);
    let admitted = invoke(&webview, "start_job", request).unwrap();
    let job_id = &admitted["jobId"];

    let deadline = Instant::now() + Duration::from_secs(5);
    let summary = loop {
        let events = invoke(
            &webview,
            "next_events",
            json!({"req": {"maxEvents": 2, "timeoutMs": 0}}),
        )
        .unwrap();
        let events = events.as_array().unwrap();
        assert!(events.len() <= 2);
        if let Some(event) = events
            .iter()
            .find(|event| event["topic"] == "job://summary")
        {
            assert_eq!(&event["payload"]["job_id"], job_id);
            break event["payload"]["summary"].clone();
        }
        assert!(Instant::now() < deadline, "native IPC timed out");
        std::thread::sleep(Duration::from_millis(10));
    };
    assert_eq!(summary["status"], "success");
    assert_eq!(summary["mode"], "auto");
    assert_eq!(summary["unique_tokens"], 2);
    assert_eq!(summary["per_file"][0]["tokens_seen"], 3);
    assert!(summary["auto_sample_tokens"].is_u64());
    assert!(summary["auto_decision_reason"].is_string());
    assert_eq!(fs::read_to_string(&output).unwrap(), "alpha\nbeta");

    let loaded = invoke(
        &webview,
        "load_wordlist_for_checker",
        json!({"path": output}),
    )
    .unwrap();
    assert_eq!(loaded["wordCount"], 2);
    let checked = invoke(&webview, "check_word", json!({"word": "beta"})).unwrap();
    assert_eq!(checked["found"], true);
}

#[test]
fn report_export_preserves_the_content_and_ipc_result() {
    let fixture = Fixture::new();
    let path = fixture.0.join("summary.json");
    let app = with_app_commands(mock_builder())
        .build(mock_context(noop_assets()))
        .unwrap();
    let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();

    let content = "{\"status\":\"success\",\"unique_tokens\":2}\n";
    let request = json!({"req": {"path": path, "content": content}});
    assert_eq!(
        invoke(&webview, "export_summary_json", request).unwrap(),
        Value::Null
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), content);
    assert_eq!(
        invoke(&webview, "path_exists", json!({"path": path})).unwrap(),
        true
    );
}

#[test]
fn processing_lane_runs_off_the_caller_and_rejects_overlapping_work() {
    let state = Arc::new(AppState::default());
    let caller = std::thread::current().id();
    let (entered, waiting) = mpsc::channel();
    let (release, blocked) = mpsc::channel();

    tauri::async_runtime::block_on(async {
        let worker = Arc::clone(&state);
        let active = tauri::async_runtime::spawn(async move {
            worker
                .run_background(move |_| {
                    entered.send(std::thread::current().id()).unwrap();
                    blocked.recv_timeout(Duration::from_secs(5)).unwrap();
                    Ok(())
                })
                .await
        });
        assert_ne!(
            waiting.recv_timeout(Duration::from_secs(5)).unwrap(),
            caller
        );

        let overlap = state.run_background(|_| Ok(())).await.unwrap_err();
        assert_eq!(overlap.category, "busy");
        release.send(()).unwrap();
        active.await.unwrap().unwrap();

        state.run_background(|_| Ok(())).await.unwrap();
    });
}

#[test]
fn ipc_cancellation_before_start_preserves_output_and_leaves_the_next_attempt_alone() {
    let fixture = Fixture::new();
    let input = fixture.0.join("input.txt");
    let output = fixture.0.join("output.txt");
    fs::write(&input, "alpha\nalpha\nbeta\n").unwrap();
    fs::write(&output, "previous results").unwrap();

    let app = with_app_commands(mock_builder())
        .build(mock_context(noop_assets()))
        .unwrap();
    let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let cancellation = |id: &str| {
        invoke(
            &webview,
            "cancel_auxiliary_operation",
            json!({"operationId": id}),
        )
        .unwrap()["acknowledged"]
            .as_bool()
            .unwrap()
    };
    let prepare = |id: &str| {
        invoke(
            &webview,
            "prepare_auxiliary_operation",
            json!({"operationId": id}),
        )
        .unwrap();
    };
    let run = |id: &str| {
        invoke(
            &webview,
            "run_fuzzy_cluster",
            json!({
                "operationId": id,
                "req": { "inputs": [input], "output": output, "allowOverwrite": true }
            }),
        )
    };

    prepare("first");
    assert!(cancellation("first"));
    assert_eq!(run("first").unwrap_err()["category"], "canceled");
    assert_eq!(fs::read_to_string(&output).unwrap(), "previous results");

    prepare("next");
    assert!(!cancellation("first"));
    assert_eq!(run("next").unwrap()["clustersFound"], 2);
    assert_eq!(fs::read_to_string(&output).unwrap(), "alpha\nbeta");
    assert!(!cancellation("next"));
}

#[test]
fn cancellation_is_declined_after_a_tool_enters_publication() {
    let state = Arc::new(AppState::default());
    state.auxiliary.prepare("publishing".into()).unwrap();
    let (entered, waiting) = mpsc::channel();
    let (release, blocked) = mpsc::channel();

    tauri::async_runtime::block_on(async {
        let worker = Arc::clone(&state);
        let active = tauri::async_runtime::spawn(async move {
            worker
                .run_auxiliary(Some("publishing".into()), move |_, cancel| {
                    assert!(cancel.begin_commit());
                    entered.send(()).unwrap();
                    blocked.recv_timeout(Duration::from_secs(5)).unwrap();
                    assert!(!cancel.is_canceled());
                    Ok(())
                })
                .await
        });
        waiting.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(!state.auxiliary.cancel("publishing").unwrap());
        release.send(()).unwrap();
        active.await.unwrap().unwrap();
    });
}
