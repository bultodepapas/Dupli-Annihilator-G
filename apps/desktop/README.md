# Desktop App (Tauri + React)

This folder contains the desktop application for `Dupli-Annihilator-G`.

## User Flow (What happens in the app)

1. Add input paths with the picker, by dropping files or by pasting one path per line. Choose **Review** to remove a path or clear the selection. **Undo** restores the previous selection.
2. Choose processing mode and ordering.
3. Set output file path and separator.
4. Run the job and watch telemetry. If a setting prevents execution, select its message beside **Run** to focus that field.
5. After an error or cancellation, choose **Edit settings** to return to the same inputs. **Last report** reopens the most recent report while preparing the next job. A new admitted job or **Reset** clears that report.

## Features Available in UI

- Inputs:
  - file picker
  - drag and drop support
- Processing controls:
  - mode: `auto`, `ram`, `disk`
  - ordering: `preserve_first_seen`, `alphabetical`, `unordered_fast`
  - disk settings (`disk_buckets`, `disk_run_bytes`, disk alphabetical mode)
- Output controls:
  - separator input
  - separator presets
  - live separator preview
  - raw separator toggle
  - overwrite policy
- Runtime:
  - status chips (`IDLE`, `RUNNING`, `DONE`, `ERROR`, `CANCELED`)
  - action states (`RUN`, `RUN AGAIN`, `RETRY`, `CANCEL`)
  - cancel an active wordlist load, frequency analysis, set operation, or fuzzy cluster before it publishes results
  - progress and metrics (files, tokens, unique, duplicates, throughput, elapsed, ETA)
  - an active job wakes the dashboard when its phase changes or its report arrives. Consecutive progress samples can share one screen update.
  - terminal report with:
    - key results (`unique`, `duplicates`, `reduction`, output details)
    - diagnostics (paged warnings, stage timeline, mode/order context)
    - actions (`OPEN OUTPUT`, `OPEN FOLDER`, `COPY REPORT`, `EXPORT JSON`, `RUN AGAIN`)

## Localization

Current UI locales:
- `en`
- `zh-CN`
- `hi`
- `es`
- `fr`
- `ar`
- `bn`
- `pt`
- `ru`
- `ur`

Implementation notes:
- UI text is key-based (`apps/desktop/src/i18n.ts`, `apps/desktop/src/locales/`), not hardcoded.
- Selected locale is persisted in local storage key `dupli.locale`.
- English ships in the main JavaScript file. Each other language loads from its own bundled file, including when the app starts in a saved language.

## Internal Architecture

- Frontend: React + Vite (`apps/desktop`)
- Desktop shell: Tauri (`apps/desktop/src-tauri`)
- Processing path: `crates/backend` -> `crates/job_runner` -> `crates/core`

## Commands exposed by Tauri backend

- `start_job`
- `cancel_job`
- `get_app_info`
- `get_runtime_state`
- `path_exists`
- `next_events` (batched polling)
- `prepare_auxiliary_operation` and `cancel_auxiliary_operation` (cancellation by operation ID)
- `load_wordlist_for_checker`, `run_frequency_analysis`, `run_set_op`, and `run_fuzzy_cluster` accept the optional operation ID

## Run in development (Windows)

1. From repository root, install frontend dependencies:
   - `npm --prefix apps/desktop install`
2. Run desktop app in Tauri dev mode:
   - `cd apps/desktop/src-tauri`
   - `cargo tauri dev --ci`

## Build frontend bundle

- `npm --prefix apps/desktop run build`

## Test the desktop app

- `npm --prefix apps/desktop test` builds the frontend and exercises its UI with mocked desktop IPC.
- From this directory, run `npx playwright-core install --only-shell chromium` once, then `npm run test:layout` to check the rendered interface at six window sizes. The [Mac desktop UI audit](../../docs/DESKTOP_UI_AUDIT_2026-12-01.md) records the native comparison.
- `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked` exercises the Tauri command bridge and the background worker.

The report JSON keeps its existing `summary` fields and adds the original backend summary as `rawSummary`, with a `rawSummarySchemaVersion` field. The original summary includes Auto planning diagnostics when the runner makes an Auto decision.
