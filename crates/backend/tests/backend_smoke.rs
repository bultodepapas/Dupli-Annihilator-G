use dedupe_backend::{
    ApiDiskAlphabeticalMode, ApiMode, ApiOrdering, ApiSetOp, BackendJobEvent, BackendService,
    CancelCheck, CancelJobRequest, CancellationToken, FrequencyRequest, SetOpRequest,
    StartJobConfig, StartJobRequest,
};
use std::cell::Cell;
use std::fs;
use std::time::{Duration, Instant};

fn make_ram_request(input: String, output: String) -> StartJobRequest {
    StartJobRequest {
        config: make_ram_config(input, output),
    }
}

fn make_ram_config<P>(input: P, output: P) -> StartJobConfig<P> {
    StartJobConfig {
        inputs: vec![input],
        output,
        allow_overwrite: false,
        output_separator: ",".to_string(),
        interpret_separator_escapes: false,
        mode: ApiMode::Ram,
        ordering: ApiOrdering::PreserveFirstSeen,
        trim: true,
        drop_empty: true,
        drop_length_min: None,
        drop_length_max: None,
        disk_buckets: 64,
        disk_alphabetical_mode: ApiDiskAlphabeticalMode::FastBucketLocal,
        disk_run_bytes: 2 * 1024 * 1024,
        per_file_stats: false,
    }
}

fn make_disk_request(input: String, output: String) -> StartJobRequest {
    StartJobRequest {
        config: StartJobConfig {
            inputs: vec![input],
            output,
            allow_overwrite: false,
            output_separator: "\\n".to_string(),
            interpret_separator_escapes: true,
            mode: ApiMode::Disk,
            ordering: ApiOrdering::Alphabetical,
            trim: true,
            drop_empty: true,
            drop_length_min: None,
            drop_length_max: None,
            disk_buckets: 64,
            disk_alphabetical_mode: ApiDiskAlphabeticalMode::GlobalPerfect,
            disk_run_bytes: 1_000_000,
            per_file_stats: false,
        },
    }
}

#[test]
fn start_job_forwards_done_event() {
    let dir = tempfile::tempdir().expect("tempdir");
    let input = dir.path().join("in.txt");
    let output = dir.path().join("out.txt");
    fs::write(&input, "b,a,a;B\nb ; c, c, perro, Perro, PERRO").expect("write input");

    let backend = BackendService::new();
    let started = backend
        .start_job(make_ram_request(
            input.to_string_lossy().to_string(),
            output.to_string_lossy().to_string(),
        ))
        .expect("start job");

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut saw_done = false;
    while Instant::now() < deadline {
        if let Some(ev) = backend.next_emitted_event_timeout(Duration::from_millis(200)) {
            if ev.topic == "job://done" {
                saw_done = true;
                let got_job_id = ev
                    .payload
                    .get("job_id")
                    .and_then(|v| v.as_u64())
                    .expect("done.job_id");
                assert_eq!(got_job_id, started.job_id);
                break;
            }
            if ev.topic == "job://error" {
                panic!("unexpected error event: {}", ev.payload);
            }
        }
    }
    assert!(saw_done, "expected done event");

    let out = fs::read_to_string(&output).expect("read output");
    assert_eq!(out, "b,a,B,c,perro,Perro,PERRO");
}

#[test]
fn cancel_job_forwards_canceled_event() {
    let dir = tempfile::tempdir().expect("tempdir");
    let input = dir.path().join("in.txt");
    let output = dir.path().join("out.txt");

    let mut payload = String::new();
    for i in 0..120_000 {
        payload.push_str(&format!("token_{i} alpha beta gamma delta epsilon zeta\n"));
    }
    fs::write(&input, payload).expect("write input");

    let backend = BackendService::new();
    let started = backend
        .start_job(make_disk_request(
            input.to_string_lossy().to_string(),
            output.to_string_lossy().to_string(),
        ))
        .expect("start job");

    let cancel = backend.cancel_job(CancelJobRequest {
        job_id: started.job_id,
    });
    assert!(cancel.acknowledged, "cancel not acknowledged");

    let deadline = Instant::now() + Duration::from_secs(20);
    let mut saw_canceled = false;
    while Instant::now() < deadline {
        if let Some(ev) = backend.next_emitted_event_timeout(Duration::from_millis(250)) {
            if ev.topic == "job://canceled" {
                saw_canceled = true;
                break;
            }
            if ev.topic == "job://done" {
                panic!("job finished before cancellation");
            }
        }
    }
    assert!(saw_canceled, "expected canceled event");
}

#[test]
fn auto_rejects_invalid_disk_settings_before_admission() {
    let dir = tempfile::tempdir().expect("tempdir");
    let input = dir.path().join("in.txt");
    let output = dir.path().join("out.txt");
    fs::write(&input, "a b c").expect("write input");
    let backend = BackendService::new();
    let mut config = make_ram_config(input, output);
    config.mode = ApiMode::Auto;
    config.disk_buckets = 0;
    assert_eq!(
        backend
            .start_job_native(config, || false)
            .unwrap_err()
            .category,
        "invalid_config"
    );
    assert!(!backend.get_runtime_state().is_running);
}

#[test]
fn get_app_info_is_available() {
    let backend = BackendService::new();
    let info = backend.get_app_info();
    assert_eq!(info.app_name, "Dupli-Annihilator-G");
    assert!(!info.app_version.is_empty());
    assert!(!info.backend_version.is_empty());
    assert!(!info.update_channel.is_empty());
}

#[test]
fn invalid_config_fails_fast_on_start() {
    let backend = BackendService::new();
    let err = backend
        .start_job(StartJobRequest {
            config: StartJobConfig {
                inputs: vec![],
                output: String::new(),
                allow_overwrite: false,
                output_separator: "\n".to_string(),
                interpret_separator_escapes: false,
                mode: ApiMode::Ram,
                ordering: ApiOrdering::PreserveFirstSeen,
                trim: true,
                drop_empty: true,
                drop_length_min: None,
                drop_length_max: None,
                disk_buckets: 64,
                disk_alphabetical_mode: ApiDiskAlphabeticalMode::FastBucketLocal,
                disk_run_bytes: 2 * 1024 * 1024,
                per_file_stats: false,
            },
        })
        .expect_err("invalid config should fail before background start");

    assert_eq!(err.category, "invalid_config");
    let state = backend.get_runtime_state();
    assert!(!state.is_running);
    assert!(state.active_job_id.is_none());
}

#[test]
fn typed_event_stream_exposes_done_event() {
    let dir = tempfile::tempdir().expect("tempdir");
    let input = dir.path().join("in.txt");
    let output = dir.path().join("out.txt");
    fs::write(&input, "a a b c").expect("write input");

    let backend = BackendService::new();
    let start = backend
        .start_job(make_ram_request(
            input.to_string_lossy().to_string(),
            output.to_string_lossy().to_string(),
        ))
        .expect("start");

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut saw_done = false;
    while Instant::now() < deadline {
        let Some(ev) = backend.next_event_timeout(Duration::from_millis(200)) else {
            continue;
        };
        if let BackendJobEvent::Done { job_id, .. } = ev {
            assert_eq!(job_id, start.job_id);
            saw_done = true;
            break;
        }
    }

    assert!(saw_done, "expected typed done event");
}

#[test]
fn runtime_state_transitions_running_to_idle() {
    let dir = tempfile::tempdir().expect("tempdir");
    let input = dir.path().join("in.txt");
    let output = dir.path().join("out.txt");
    let mut payload = String::new();
    for i in 0..80_000 {
        payload.push_str(&format!("token_{i} alpha beta gamma delta epsilon zeta\n"));
    }
    fs::write(&input, payload).expect("write input");

    let backend = BackendService::new();
    let start = backend
        .start_job(make_disk_request(
            input.to_string_lossy().to_string(),
            output.to_string_lossy().to_string(),
        ))
        .expect("start");

    let mut observed_running = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        let state = backend.get_runtime_state();
        if state.is_running {
            observed_running = true;
            assert_eq!(state.active_job_id, Some(start.job_id));
            break;
        }
    }
    assert!(observed_running, "expected running state");

    let mut observed_idle = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Some(BackendJobEvent::Done { .. }) =
            backend.next_event_timeout(Duration::from_millis(200))
        {
            let state = backend.get_runtime_state();
            if !state.is_running && state.active_job_id.is_none() {
                observed_idle = true;
                break;
            }
        }
    }
    assert!(observed_idle, "expected idle state after terminal event");
}

#[test]
fn emitted_batch_respects_limit() {
    let dir = tempfile::tempdir().expect("tempdir");
    let input = dir.path().join("in.txt");
    let output = dir.path().join("out.txt");
    fs::write(&input, "x y z x y z").expect("write input");

    let backend = BackendService::new();
    backend
        .start_job(make_ram_request(
            input.to_string_lossy().to_string(),
            output.to_string_lossy().to_string(),
        ))
        .expect("start");

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut saw_done = false;
    while Instant::now() < deadline {
        let batch = backend.next_emitted_events_batch(Duration::from_millis(200), 2);
        assert!(batch.len() <= 2, "batch exceeded max_events");
        if batch.is_empty() {
            continue;
        }

        if batch.iter().any(|ev| ev.topic == "job://done") {
            saw_done = true;
            break;
        }
    }

    assert!(saw_done, "expected done event in emitted batch stream");
}

#[test]
fn start_rejects_existing_output_without_overwrite_flag() {
    let dir = tempfile::tempdir().expect("tempdir");
    let input = dir.path().join("in.txt");
    let output = dir.path().join("out.txt");
    fs::write(&input, "a b c").expect("write input");
    fs::write(&output, "already here").expect("write output");

    let backend = BackendService::new();
    let err = backend
        .start_job(make_ram_request(
            input.to_string_lossy().to_string(),
            output.to_string_lossy().to_string(),
        ))
        .expect_err("should reject existing output");
    assert_eq!(err.category, "output_exists");
}

#[test]
fn start_allows_existing_output_when_overwrite_enabled() {
    let dir = tempfile::tempdir().expect("tempdir");
    let input = dir.path().join("in.txt");
    let output = dir.path().join("out.txt");
    fs::write(&input, "a b a c").expect("write input");
    fs::write(&output, "already here").expect("write output");

    let mut req = make_ram_request(
        input.to_string_lossy().to_string(),
        output.to_string_lossy().to_string(),
    );
    req.config.allow_overwrite = true;

    let backend = BackendService::new();
    backend.start_job(req).expect("start with overwrite");

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut done = false;
    while Instant::now() < deadline {
        if let Some(BackendJobEvent::Done { .. }) =
            backend.next_event_timeout(Duration::from_millis(200))
        {
            done = true;
            break;
        }
    }
    assert!(done, "expected done");

    let out = fs::read_to_string(&output).expect("read output");
    assert_eq!(out, "a,b,c");
}

#[test]
fn folder_rerun_omits_the_destination_and_deduplicates_overlapping_roots() {
    let dir = tempfile::tempdir().unwrap();
    let nested = dir.path().join("nested");
    fs::create_dir(&nested).unwrap();
    let input = nested.join("in.txt");
    let output = dir.path().join("ready.csv");
    fs::write(&input, b"current current").unwrap();
    fs::write(&output, b"obsolete").unwrap();
    let mut config = make_ram_config(nested.clone(), output.clone());
    config
        .inputs
        .extend([dir.path().to_path_buf(), nested, input]);
    config.allow_overwrite = true;

    let backend = BackendService::new();
    backend.start_job_native(config, || false).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        match backend.next_event_timeout(Duration::from_millis(100)) {
            Some(BackendJobEvent::Done { stats, .. }) => {
                assert_eq!(stats.files, 1);
                assert_eq!(stats.tokens_seen, 2);
                assert_eq!(fs::read(output).unwrap(), b"current");
                return;
            }
            Some(BackendJobEvent::Error { message, .. }) => panic!("unexpected error: {message}"),
            _ => {}
        }
    }
    panic!("missing Done event");
}

#[test]
fn overlapping_folders_preserve_first_selection_and_file_order() {
    let dir = tempfile::tempdir().unwrap();
    let nested = dir.path().join("nested");
    fs::create_dir(&nested).unwrap();
    let output = dir.path().join("ready.csv");
    fs::write(nested.join("z.txt"), b"second").unwrap();
    fs::write(nested.join("a.txt"), b"first").unwrap();
    fs::write(dir.path().join("0.txt"), b"third").unwrap();
    fs::write(dir.path().join("zzz.txt"), b"fourth").unwrap();
    fs::write(&output, b"previous").unwrap();
    let alias = nested.join("old-output.csv");
    fs::hard_link(&output, &alias).unwrap();

    let mut request = make_ram_request(
        nested.to_str().unwrap().into(),
        output.to_str().unwrap().into(),
    );
    request.config.inputs.extend([
        dir.path().to_str().unwrap().into(),
        nested.to_str().unwrap().into(),
    ]);
    request.config.allow_overwrite = true;
    let backend = BackendService::new();
    backend.start_job(request).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        match backend.next_event_timeout(Duration::from_millis(100)) {
            Some(BackendJobEvent::Done { stats, .. }) => {
                assert_eq!(stats.files, 4);
                assert_eq!(fs::read(output).unwrap(), b"first,second,third,fourth");
                assert_eq!(fs::read(alias).unwrap(), b"previous");
                return;
            }
            Some(BackendJobEvent::Error { message, .. }) => panic!("unexpected error: {message}"),
            _ => {}
        }
    }
    panic!("missing Done event");
}

#[test]
fn an_explicit_output_only_folder_still_reports_no_compatible_files() {
    let dir = tempfile::tempdir().unwrap();
    let nested = dir.path().join("nested");
    fs::create_dir(&nested).unwrap();
    fs::write(dir.path().join("input.txt"), b"current").unwrap();
    let output = nested.join("ready.csv");
    fs::write(&output, b"previous").unwrap();
    let backend = BackendService::new();
    let mut config = make_ram_config(dir.path().to_path_buf(), output.clone());
    config.inputs.push(nested.clone());
    config.allow_overwrite = true;

    let error = backend.start_job_native(config, || false).unwrap_err();
    assert_eq!(error.category, "invalid_config");
    assert_eq!(
        error.message,
        format!("no compatible files found in folder: {}", nested.display())
    );
    assert!(!backend.get_runtime_state().is_running);
    assert_eq!(fs::read(output).unwrap(), b"previous");
}

#[cfg(unix)]
#[test]
fn a_folder_read_error_is_reported_even_when_another_input_is_available() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let unreadable = dir.path().join("unreadable");
    fs::create_dir(&unreadable).unwrap();
    fs::write(unreadable.join("in.txt"), b"restricted").unwrap();
    fs::write(dir.path().join("input.txt"), b"current").unwrap();
    let output = dir.path().join("ready.csv");
    fs::write(&output, b"previous").unwrap();
    let permissions = fs::metadata(&unreadable).unwrap().permissions();
    fs::set_permissions(&unreadable, fs::Permissions::from_mode(0)).unwrap();
    if fs::read_dir(&unreadable).is_ok() {
        fs::set_permissions(&unreadable, permissions).unwrap();
        return;
    }

    let backend = BackendService::new();
    let mut config = make_ram_config(dir.path().to_path_buf(), output.clone());
    config.allow_overwrite = true;
    let outcome = backend.start_job_native(config, || false);
    fs::set_permissions(&unreadable, permissions).unwrap();

    let error = outcome.unwrap_err();
    assert_eq!(error.category, "runtime_error");
    assert_eq!(
        error.message,
        format!("cannot read directory: {}", unreadable.display())
    );
    assert!(!backend.get_runtime_state().is_running);
    assert_eq!(fs::read(output).unwrap(), b"previous");
}

#[test]
fn destination_matching_either_set_operand_is_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("in.txt");
    let other = dir.path().join("other.txt");
    let output = dir.path().join("result.txt");
    fs::write(&input, b"original").unwrap();
    fs::write(&other, b"another input").unwrap();
    fs::hard_link(&input, &output).unwrap();

    let backend = BackendService::new();
    for (left, right) in [(&input, &other), (&other, &input)] {
        let err = backend
            .run_set_op(SetOpRequest {
                left: vec![left.to_str().unwrap().to_string()],
                right: vec![right.to_str().unwrap().to_string()],
                op: ApiSetOp::Union,
                output: output.to_str().unwrap().to_string(),
                allow_overwrite: true,
                ordering: ApiOrdering::PreserveFirstSeen,
                trim: true,
                drop_empty: true,
                drop_length_min: None,
                drop_length_max: None,
                output_separator: "\n".to_string(),
                interpret_separator_escapes: false,
            })
            .unwrap_err();
        assert_eq!(err.category, "invalid_config");
    }
    assert_eq!(fs::read(&input).unwrap(), b"original");
    assert_eq!(fs::read(&output).unwrap(), b"original");
}

#[cfg(unix)]
#[test]
fn destination_symlink_matching_explicit_input_is_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("in.txt");
    let output = dir.path().join("result.txt");
    fs::write(&input, b"original").unwrap();
    std::os::unix::fs::symlink(&input, &output).unwrap();
    let mut config = make_ram_config(input.clone(), output.clone());
    config.allow_overwrite = true;
    let err = BackendService::new()
        .start_job_native(config, || false)
        .unwrap_err();
    assert_eq!(err.category, "invalid_config");
    assert_eq!(fs::read(&input).unwrap(), b"original");
    assert_eq!(fs::read_link(&output).unwrap(), input);
}

#[test]
fn discovery_can_be_canceled_before_job_admission() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("in.txt"), b"input").unwrap();
    let output = dir.path().join("result.txt");
    let backend = BackendService::new();
    let checks = Cell::new(0);
    let err = backend
        .start_job_native(
            make_ram_config(dir.path().to_path_buf(), output.clone()),
            || {
                checks.set(checks.get() + 1);
                checks.get() >= 5
            },
        )
        .unwrap_err();
    assert_eq!(err.category, "canceled");
    assert!(!backend.get_runtime_state().is_running);
    assert!(!output.exists());
}

#[cfg(target_os = "linux")]
#[test]
fn native_entry_point_preserves_non_utf8_file_names() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;

    let dir = tempfile::tempdir().unwrap();
    let input = dir
        .path()
        .join(OsString::from_vec(b"input-\xff.txt".to_vec()));
    let output = dir
        .path()
        .join(OsString::from_vec(b"result-\xff.txt".to_vec()));
    fs::write(&input, b"one one two").unwrap();
    let backend = BackendService::new();
    backend
        .start_job_native(make_ram_config(input, output.clone()), || false)
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        match backend.next_event_timeout(Duration::from_millis(100)) {
            Some(BackendJobEvent::Done { .. }) => {
                assert_eq!(fs::read(output).unwrap(), b"one,two");
                return;
            }
            Some(BackendJobEvent::Error { message, .. }) => panic!("unexpected error: {message}"),
            _ => {}
        }
    }
    panic!("missing Done event");
}

#[test]
fn frequency_reports_raw_tokens_and_rejects_single_filter_bound() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("in.txt");
    fs::write(&input, b"a bb ccc bb").unwrap();
    let backend = BackendService::new();
    let mut req = FrequencyRequest {
        inputs: vec![input.to_str().unwrap().to_string()],
        trim: true,
        drop_empty: true,
        drop_length_min: Some(1),
        drop_length_max: Some(1),
        top_n: Some(1),
    };
    let stats = backend.run_frequency_analysis(req.clone()).unwrap();
    assert_eq!(stats.tokens_seen, 4);
    assert_eq!(stats.tokens_accepted, 3);
    assert_eq!(stats.filtered_by_length, 1);
    assert_eq!(stats.unique_tokens, 2);
    assert_eq!(stats.entries.len(), 1);
    assert_eq!(stats.entries[0].token, "bb");
    assert_eq!(stats.entries[0].count, 2);
    req.drop_length_max = None;
    assert_eq!(
        backend.run_frequency_analysis(req).unwrap_err().category,
        "invalid_config"
    );
}

struct CancelBeforePublish;

impl CancelCheck for CancelBeforePublish {
    fn begin_commit(&self) -> bool {
        false
    }
}

#[test]
fn cancellation_before_tool_publication_preserves_existing_outputs_and_checker() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("new.txt");
    let previous_list = dir.path().join("old.txt");
    let output = dir.path().join("result.txt");
    fs::write(&input, b"alpha alpah").unwrap();
    fs::write(&previous_list, b"known").unwrap();
    fs::write(&output, b"previous result").unwrap();

    let backend = BackendService::new();
    backend
        .load_wordlist_for_checker(previous_list.to_str().unwrap().to_string())
        .unwrap();
    let err = backend
        .load_wordlist_for_checker_with_control(
            input.to_str().unwrap().to_string(),
            &CancelBeforePublish,
        )
        .unwrap_err();
    assert_eq!(err.category, "canceled");
    assert!(backend.check_word("known".to_string()).unwrap().found);
    assert!(!backend.check_word("alpha".to_string()).unwrap().found);

    let fuzzy = serde_json::from_value(serde_json::json!({
        "inputs": [input], "output": output, "allowOverwrite": true,
    }))
    .unwrap();
    let err = backend
        .run_fuzzy_cluster_with_control(fuzzy, &CancelBeforePublish)
        .unwrap_err();
    assert_eq!(err.category, "canceled");
    assert_eq!(fs::read(&output).unwrap(), b"previous result");

    let set = serde_json::from_value(serde_json::json!({
        "left": [input], "right": [previous_list], "op": "union", "output": output,
        "allowOverwrite": true,
    }))
    .unwrap();
    let err = backend
        .run_set_op_with_control(set, &CancelBeforePublish)
        .unwrap_err();
    assert_eq!(err.category, "canceled");
    assert_eq!(fs::read(output).unwrap(), b"previous result");
}

#[test]
fn frequency_cancellation_survives_discovery_and_return_boundaries() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("in.txt"), b"one two three").unwrap();
    let req: FrequencyRequest = serde_json::from_value(serde_json::json!({
        "inputs": [dir.path()],
    }))
    .unwrap();
    let backend = BackendService::new();
    let already_canceled = CancellationToken::new();
    already_canceled.cancel();
    let err = backend
        .run_frequency_analysis_with_control(req.clone(), &already_canceled)
        .unwrap_err();
    assert_eq!(err.category, "canceled");
    let err = backend
        .run_frequency_analysis_with_control(req, &CancelBeforePublish)
        .unwrap_err();
    assert_eq!(err.category, "canceled");
}
