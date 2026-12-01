use super::{with_app_commands, AppState};
use dedupe_backend::CancelCheck;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{
    ipc::{CallbackFn, InvokeBody},
    test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY},
    webview::InvokeRequest,
    WebviewWindow, WebviewWindowBuilder,
};

fn invoke(
    webview: &WebviewWindow<MockRuntime>,
    command: &str,
    body: Value,
) -> Result<Value, Value> {
    get_ipc_response(
        webview,
        InvokeRequest {
            cmd: command.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().unwrap(),
            body: InvokeBody::Json(body),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_owned(),
        },
    )
    .map(|response| response.deserialize().unwrap())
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
            json!({"req": {"maxEvents": 64, "timeoutMs": 0}}),
        )
        .unwrap();
        if let Some(event) = events
            .as_array()
            .unwrap()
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
