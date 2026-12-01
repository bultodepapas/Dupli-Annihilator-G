# Desktop web UI audit on the M1 Mac

**December 1, 2026.** The shipping interface is a React dashboard embedded in Tauri's WKWebView. On the built-in Retina display, AppKit reported a 1440 × 900 point desktop, a 1440 × 870 point usable frame and a **1440 × 838 point web view**. The original layout left 409 points for the running job. On the revised screen, the job has 843 points in native Accessibility measurements, telemetry sits beside it and Cancel receives keyboard focus. A real job produced the expected output and a second job canceled without creating its destination.

The second pass covers file selection, stale tool results, language loading and event delivery. The latest pass covers overlapping folder selections, preflight errors and reopening reports. [Second pass](#follow-up-on-file-selection-and-job-feedback) · [Latest measurements](#folder-selection-validation-and-report-recovery)

**Before** · Native window during disk partitioning

![Before the fix, a blurred workspace consumes most of the window and the phase title collides with the destination panel.](assets/desktop-ui-audit/running-before.webp)

**After** · Final native bundle during the same phase

![After the fix, the phase and destination have separate columns, Cancel has keyboard focus and telemetry remains visible.](assets/desktop-ui-audit/running-after.webp)

## Findings and implemented fixes

P1 marks a blocked or seriously impaired task, misleading results, or a measured accessibility failure. P2 marks a material issue with a workaround. Measurements compare the initial frontend at `78a2f7e` with the working implementation. Native and browser measurements are identified separately.

| Priority | Finding and evidence | Change and verification |
| --- | --- | --- |
| P1 | The workspace retained two blurred, locked columns during execution. The stage and destination collided in native WebKit. In Chromium at 1280 × 720, output configuration text exceeded its boxes by up to 70 px. Cancel failed a center-point hit test at 390 × 700 and 320 × 568. | Released the locked workspace's grid space, placed actions before frozen settings and made short or narrow windows scroll continuously. All eight viewport and language combinations passed the running-panel overflow and Cancel checks. [Layout](../apps/desktop/src/styles.css) |
| P1 | The update notification occupied the header's top-right corner. Its intersection with the header controls measured 12,768 square CSS pixels at the Mac size and 23,288 at 390 × 700 in Spanish. | Gave the notification its own row. Measured intersection is zero throughout the viewport matrix. Header feedback also remains available when a report is open. [Browser regression tests](../apps/desktop/tests/layout.test.mjs) |
| P1 | Starting a job replaced the control that had focus. Cancellation feedback could disappear with the old view, repeated requests could reach the bridge and a split terminal-event/summary delivery could briefly expose the form. Auxiliary tools also preceded Run in keyboard order. | Reordered Inputs, Processing, Output and tools. Pending controls become inert. Focus moves to Cancel, to the report heading and back to Inputs. Cancellation status, IPC interruptions and recovery are exposed in the live UI. Tests cover repeated Cancel, late replies, focus restoration and separated terminal events. Native Accessibility confirmed focused Cancel under load. [Interaction tests](../apps/desktop/tests/desktop.test.mjs) |
| P1 | axe-core found two unnamed number fields and missing main/region landmarks in the idle workspace. On the blue header, text contrast measured 3.32:1 for Idle, 4.44:1 for Running and 3.57:1 for Done. The Spanish subtitle measured 4.38:1 in the narrow window. | Added control names, landmarks, named scroll regions and status announcements. Put the state chip on an opaque surface and increased subtitle contrast. Chip ratios are now 8.32:1, 11.13:1 and 8.95:1. The small-window subtitle reached 5.48:1. [Components](../apps/desktop/src/main.tsx) · [Styles](../apps/desktop/src/styles.css) |
| P1 | A scroll box concealed the cost of mounting every result. A 5,000-file report created 5,000 rows and took a median 174 ms from receiving the summary to measuring the laid-out table. Frequency results used the same unbounded rendering pattern. | Both tables render 100 rows per page. On the final bundle the same synthetic report took **21 ms**. Tests cover the last page, continuous ranks, focus, new result sets and export of all 205 fixture rows. Full file paths distinguish identically named inputs. [Paged tables](../apps/desktop/src/main.tsx) · [Pagination and export tests](../apps/desktop/tests/desktop.test.mjs) |
| P1 | The report displayed requested ordering even when the engine reported bucket-local ordering, and some disk stages fell back to a generic description. This could make bucket-local output look globally sorted. | The report displays the effective order supplied by Rust and uses the requested value for older summaries. Export retains the requested order and raw diagnostics. The five planning/disk phase labels are localized. A regression supplies requested alphabetical order and verifies the report says “Alphabetical within each bucket.” [Backend ordering contract](../crates/job_runner/src/lib.rs) · [Report test](../apps/desktop/tests/desktop.test.mjs) |
| P2 | An external Google Fonts stylesheet was on the rendering path of a local desktop app. Delaying the font request by 1,500 ms before failing it delayed the first input to a median **1,547 ms**. | Uses the Mac system UI font and local monospace stack. The same test reached the first input in **36 ms**, with zero remote font requests. With immediate failure, medians were 43 and 41 ms respectively. These are browser measurements over local HTTP. [Typography](../apps/desktop/src/styles.css) |
| P2 | The dashboard polled Rust every 300 ms in idle and report views. A client using the bridge's supported timed poll could also monopolize the synchronous IPC dispatcher. | Idle/report polls now run every 3 s, approximately **20 instead of 200 requests/minute**. Startup drains promptly and the active cadence stays at 300 ms through terminal delivery. Timed waits and filesystem operations execute off the dispatcher. In Tauri MockRuntime, a state query during a 500 ms wait returned in **0.51 ms**, previously 505.8 ms. The ordinary dashboard requests a zero-timeout batch. [JS cadence tests](../apps/desktop/tests/desktop.test.mjs) · [Native bridge tests](../apps/desktop/src-tauri/src/tests.rs) |
| P2 | The output checkbox inherited full-width input styling. Its box was 206 × 13 px in the Mac layout, far from its label. Some tool fields used undefined color variables. English and Spanish exposed internal setting names, the Spanish execution/report screens mixed languages, and macOS showed Windows path examples. | Restored a 16 × 16 px checkbox with a clickable label, shared input colors and visible keyboard focus. Replaced setting identifiers with operator-facing labels in English and Spanish, translated the Spanish execution/report flow and made path examples platform-aware. Invalid length ranges now surface before starting work. [Input styles](../apps/desktop/src/styles.css) · [Spanish copy](../apps/desktop/src/locales/es.ts) |
| P2 | Output and update actions offered misleading outcomes. A canceled report could offer to open an output that was never published. A relative output basename produced an empty parent path. Manual update checks could lose feedback on the report. | Open Output requires a successful run and a path, Open Folder resolves a relative basename to the working directory, and version-check results appear in the header. The UI test exercises the manual fallback with the report open. [Native actions](../apps/desktop/src-tauri/src/main.rs) · [UI tests](../apps/desktop/tests/desktop.test.mjs) |

## Verification

| Check | Result |
| --- | --- |
| Native engine through the final Tauri WKWebView | Six entries, four unique, two duplicates. Output matched the expected 22 UTF-8 bytes. During disk partitioning of a 288,000,000-byte fixture, Cancel received focus and reached the canceled report in 240 ms in the final smoke run. The destination remained absent. |
| Rendered viewport matrix | 1440 × 838 EN/ES, 1280 × 720 EN, 1080 × 760 ES, 768 × 700 Arabic RTL, 390 × 700 ES, 320 × 568 EN and 1440 × 500 EN. Running controls passed hit testing and the sampled containers had zero horizontal overflow. Narrow reports use scrolling to reach the actions. |
| Chromium layout regressions | Six window sizes run through setup, start, live telemetry, terminal report and update notification. The compact Spanish case exercises a long destination and a 270-character separator. Buttons at the bottom of the report are scrolled into view and checked for pointer actionability. [Test suite](../apps/desktop/tests/layout.test.mjs) |
| Accessibility | axe-core 4.10.3 reported zero automated violations across idle, running and report views at 1440 × 838 and 390 × 700 after correction. Manual pixel sampling across five scroll positions found a minimum active-text contrast of 4.84:1. The native focus check used macOS Accessibility APIs. |
| Styling and bundle cost | Impeccable's source detector initially returned two font-style advisories and returned none after the change. The decision to switch fonts came from the blocking request measurement. Gzipped CSS went from 5.84 to 4.66 kB. Gzipped JS grew from 88.46 to 95.17 kB with the added interactions and translations. |
| Automated builds and tests | TypeScript and Vite production build, 16 UI/IPC tests, six rendered layout scenarios, seven Tauri tests, 146 Rust workspace tests and three release-script tests passed locally. GitHub Actions is configured to run the Chromium layout checks. A local unsigned debug macOS bundle was built for native verification. |

### Native latency under load

Three runs per variant were interleaved on this Mac using the 288 MB corpus and native Accessibility polling. The table compares the original app with the integrated layout/polling candidate. The final packaged build was separately smoke-tested. These times include OS scheduling, the engine, IPC and the test observer.

| Median observation | Original | Candidate |
| --- | ---: | ---: |
| Run action to visible running state and Cancel | 40 ms | 37 ms |
| Run action to visible disk phase | 278 ms | 357 ms |
| Cancel action to canceled report | 307 ms | 154 ms |
| Within-run p95 of accessibility queries during processing | 3.67 ms | 0.96 ms |

The visible disk phase appeared later in this small sample. Individual native timings varied substantially. The browser table and font measurements used five runs per build, with a synthetic summary and an explicit network-delay condition respectively.

## Design decisions and remaining coverage

- The three-column setup remains available on the Mac. During execution, its two locked configuration columns gave no actionable information. Giving their width to the live job and telemetry solved the measured collisions without reducing text size.
- Pagination keeps native table semantics, stable keyboard controls and a bounded DOM. Virtual scrolling would also bound the DOM and would require additional keyboard, row-height and assistive-technology handling. Rust still sends the complete result for export, so bridge payload size can grow with file count.
- An adaptive poll keeps the existing event protocol and recovery path. Push events would require separate delivery, replay and reconnection work. Native time-to-stage and payload serialization for exceptionally large jobs remain useful targets for a longer profile.
- The evaluation covers this Mac, resized desktop windows and simulated browser layouts. VoiceOver speech, physical touch, native Windows/Linux webviews and a signed release build remain unverified. Spanish and English received copy review. Other locales retain pre-existing untranslated strings outside the new stage and pagination labels.

| Audit dimension, four points each | Before | After |
| --- | ---: | ---: |
| Accessibility | 1 | 3 |
| Performance | 2 | 3 |
| Theming and contrast | 2 | 3 |
| Responsive layout | 1 | 3 |
| Implementation integrity | 2 | 4 |
| **Total** | **8/20** | **16/20** |

The scores are reviewer judgments. The native captures, measurements and regression assertions above are the acceptance evidence. To repeat the rendered suite, run the following from `apps/desktop`.

```sh
npm ci
npx playwright-core install --only-shell chromium
npm test
npm run test:layout
cargo test --manifest-path src-tauri/Cargo.toml --locked
```

## Follow-up on file selection and job feedback

This pass compares the changes against `4dd6349`, which already contains the first round of layout and accessibility fixes. It uses the same Mac and 1440 × 838 point web view.

![Spanish setup on the Mac-sized viewport. The input review lists four full paths, including three files with the same basename, and the second Remove button has keyboard focus.](assets/desktop-ui-audit/input-review.webp)

| Priority | Reproduction and impact | Implemented change and evidence |
| --- | --- | --- |
| P1 | Run frequency analysis, then change Top N. The old table stayed visible under the new setting. Fuzzy and set operations similarly retained success statistics after editing files, destinations or options. A delayed save dialog also replaced a newer typed destination. | Results now belong to the configuration that produced them. Editing one tool retires its result and preserves results in other panels. Outdated dialog and operation replies are ignored. Fuzzy and set operations announce success once. The regression tests reproduced stale results and an overwritten destination before the fix. [Tool interaction tests](../apps/desktop/tests/desktop.test.mjs) |
| P1 | The exact job's Save dialog could overwrite a newer typed destination after the job had started. Word Checker also accepted a late file selection from before a dictionary reload. | The exact job retains the destination admitted by Rust. Reset invalidates outstanding selections. Canceling a picker still lets a pending default destination resolve. Word Checker discards obsolete selections and queries across dictionary reloads. Deferred-dialog tests reproduced both failures and now verify the displayed paths and dictionary results. [Dialog regression tests](../apps/desktop/tests/desktop.test.mjs) |
| P2 | The 300 ms active polling interval could leave a phase change, cancellation or completed report waiting in the native queue. Simply reducing the interval would increase calls throughout a run. | The bridge can wait up to 500 ms and wake when a job event arrives. Consecutive progress snapshots for one job can be grouped for up to 300 ms. Phases, job boundaries and reports retain their order. A pending Run shows “Starting job...” until admission completes. Tests exercise fast empty replies, retry after IPC failure, restart with an outstanding wait and a report arriving separately from its terminal event. [Native implementation](../apps/desktop/src-tauri/src/main.rs) · [Native tests](../apps/desktop/src-tauri/src/tests.rs) |
| P2 | The English entry point contained all ten language dictionaries. It required 376,419 bytes of JavaScript before rendering the form. | English and the language names stay in the entry point. WKWebView loads the selected dictionary from an installed file. Tests cover the first render in a saved RTL language, rapid changes, missing translations and a missing language file. Native testing switched to Spanish, switched to French and restored French on relaunch. [Language loading](../apps/desktop/src/i18n.ts) · [Startup tests](../apps/desktop/tests/desktop.test.mjs) |
| P2 | With 5,000 input paths and a visible 100-row frequency table, changing the output separator 20 times caused 2,000 redundant number-formatting calls in that table. The input list was also parsed twice during validation. | Component props and callbacks now stay stable across unrelated edits, and validation reuses the parsed list. In five fresh Chromium contexts per build, calls fell from 2,000 to zero on every trial. Median cumulative time from dispatch through forced layout for the 20 edits fell from 27.0 to 12.6 ms. This measures browser work during the edits. [Dashboard](../apps/desktop/src/main.tsx) |
| P2 | Removing a particular input required locating and editing a line in a multiline field. Long paths and repeated basenames made it easy to change the wrong entry. | **Review** displays full paths, 100 per page. A remove action targets one occurrence, clearing disables Run when the list becomes empty, and Undo restores the exact prior text. The raw editor still accepts pasted lines. Tests verify keyboard focus, page boundaries, duplicate paths and the list sent to Rust. Six browser viewports cover the new controls, including Spanish and Arabic RTL. [Interaction assertions](../apps/desktop/tests/desktop.test.mjs) · [Layout assertions](../apps/desktop/tests/layout.test.mjs) |

### Native timings

Four interleaved pairs of debug builds used temporary files, real Tauri commands and macOS Accessibility observations at approximately 25 ms intervals. The small job processed two typed paths containing six tokens. The cancellation job used a 288,000,000-byte disk fixture. All eight runs produced the expected 22 bytes on success and left the canceled destination absent.

| Median observation on this Mac | `4dd6349` | Follow-up |
| --- | ---: | ---: |
| Run to small-job report and correct output | 403.5 ms | 122.3 ms |
| Run to visible disk partitioning phase | 338.8 ms | 85.1 ms |
| Cancel to canceled report | 133.0 ms | 41.4 ms |
| Run to visible running state and Cancel | 25.0 ms | 55.8 ms |
| Within-run p95 for Accessibility queries during processing | 2.62 ms | 2.49 ms |
| Within-run p95 for Accessibility queries while idle | 2.15 ms | 3.47 ms |

The initial Cancel control appeared later in this sample. Its four follow-up observations ranged from 21.5 to 211.7 ms. A Release build was compiling concurrently during part of the comparison. The timings include engine execution, WebKit layout, OS scheduling and the observer.

A separate seven-run Chromium experiment isolated event delivery with simulated IPC and a 100 Hz progress producer. Median enqueue-to-DOM time fell from 134.9 to 0.9 ms for a phase, 136.5 to 0.7 ms for the terminal state and 216.1 to 11.2 ms for the report. Both versions rendered three progress updates. Median total IPC calls from admission rose from five to six. The existing batched command also supports clients that need every event. [Event contract tests](../apps/desktop/src-tauri/src/tests.rs)

### Packaged app and checks

| Built JavaScript, excluding source maps | Before | Follow-up |
| --- | ---: | ---: |
| Default English startup | 376,419 B | 254,939 B |
| Startup with Spanish selected | 376,419 B | 268,671 B |
| English startup, measured with gzip | 95,167 B | 75,649 B |
| All JavaScript files combined, across ten languages | 376,419 B | 387,049 B |

Default startup reads 32.3% less JavaScript. The complete set of shipped scripts grew by 10,630 bytes. An installed Spanish-language app reads the entry point and one additional local file. These figures describe production assets and do not estimate time to launch.

The production build passed TypeScript checks. All 30 UI/IPC tests, six rendered viewport cases, eight native bridge tests, 146 Rust workspace tests and three release-tool tests passed. In the new input review, axe-core 4.10.3 found zero WCAG 2/2.1 A or AA violations at 1440 × 838 and 390 × 700 in Spanish and 768 × 700 in Arabic. The document and the path list fit horizontally in all three cases. Native VoiceOver speech, physical touch and non-Mac webviews have separate coverage needs.

The final arm64 Release bundle is 18.70 MiB and passes strict ad hoc code-signature verification. Its executable SHA-256 is `7ffa5280f39dbd5c71e6a07bf89a1eb7a5a76acdf1a5648b72ff5ec70f9ece1c`. An isolated copy in WKWebView processed the two source paths into the expected 22 bytes, focused Cancel during partitioning of the 288 MB fixture and reached the cancellation report with the destination absent. Removing a file and choosing Undo restored the exact two input lines. Switching to Spanish and French worked, and a fresh process reopened in French. This local build has an ad hoc signature and has not been notarized for distribution.

## Folder selection, validation and report recovery

The baseline for this pass was the preceding arm64 Release with executable SHA-256 beginning `7ffa5280`. Native observations used an isolated copy, disposable directories and the 1440 × 838 point WKWebView. Browser comparisons used the equivalent production JavaScript bundles with mocked IPC.

| Priority | Reproduction and impact | Implemented change and verification |
| --- | --- | --- |
| P1 | Disk mode enabled Run with 4,097 buckets. Rust's maximum is 4,096. Switching to Auto could hide edited disk parameters while still sending them to Rust. Startup also presented the ordinary empty input list as an error in Telemetry. | Run now lists outstanding requirements beside the control. Each link focuses its field. Edited invalid fields expose their message through `aria-invalid` and `aria-describedby`. Auto keeps customized disk settings visible, including when the engine may choose Disk. The test rejects 4,097, accepts 4,096 and checks the actual configuration sent across IPC. Keyboard checks covered English, Spanish and Arabic RTL. [Form and payload](../apps/desktop/src/main.tsx) · [UI tests](../apps/desktop/tests/desktop.test.mjs) · [Rust bounds](../crates/core/src/config.rs) |
| P1 | An empty folder and a missing path were both rejected before a job ID existed. The native explanation appeared at y=790 while the path editor was at y=241. After admission, an invalid PDF opened a failed report with zero-valued output metrics before the cause. At 390 × 700, a representative failed report placed its reason at y=1,438. | Admission failures now appear beside Retry. A configuration edit clears the obsolete failure. An interrupted report opens with the publication status, native reason and an Edit settings action. Success metrics appear only on completed runs. Each of six viewport tests asserts that the error starts and ends within the first viewport. The original backend text stays available for diagnosis. [Report and recovery](../apps/desktop/src/main.tsx) · [Viewport regression](../apps/desktop/tests/layout.test.mjs) |
| P2 | Closing a report preserved the form but discarded the report. A later copy or export required running the job again, which could prompt for permission to overwrite the existing destination. | Last report reopens the most recent report during setup. New settings survive the round trip. Run Again is available on the report when the current form matches the admitted run. Reset or admission of a new job clears the prior report. Late feedback from a previous action cannot replace the current action's result. [Navigation and action tests](../apps/desktop/tests/desktop.test.mjs) |
| P2 | A report mounted one DOM element per warning. Rust can append one warning per failed PDF. An artificial report with 5,000 warnings mounted all of them. Sub-100 ms times also appeared as `00:00.0` in the stage table. | Warning lists use 100-row pages. On success, the warning count in the header focuses the diagnostics. Copy and JSON export retain every warning. Short stage and total times show the milliseconds recorded by Rust. A regression verifies page two, a full 205-warning export and a measured 12 ms stage. [Report tests](../apps/desktop/tests/desktop.test.mjs) · [Warning source](../crates/job_runner/src/lib.rs) |
| P2 | Selecting a directory and several of its descendants repeated the same filesystem enumeration before the overwrite decision. | The backend remembers completed directories for one expansion. Each entry records whether an eligible input remained after excluding the destination. Sorted order within each selection, selection order, and explicit empty or unreadable directory errors are preserved. Separate requests re-read the filesystem. [Expansion logic](../crates/backend/src/lib.rs) · [Folder regressions](../crates/backend/tests/backend_smoke.rs) |

### Admission measurements on Apple Silicon

The harness called the same `BackendService::start_job` entry point as the desktop bridge. Each median uses seven warm calls with 14,401 compatible files and an existing output, stopping at the overwrite decision. An independently authorized overwrite then completed with 14,401 input files and 28,801 tokens. The previous destination contributed no tokens.

| Selection | Previous median | Revised median |
| --- | ---: | ---: |
| One root directory | 200.66 ms | 198.26 ms |
| Root and overlapping descendants, 19 selections in total | 541.87 ms | 197.58 ms |

The saving of 63.5% applies to preparing the overlapping selection on this filesystem. The cache uses space proportional to the number of visited directories and is discarded at the end of the request.

### Report measurements and final build

| Observation | Previous Release or bundle | Revised Release or bundle |
| --- | ---: | ---: |
| Native empty-folder or missing-path message, vertical position in the 838-point view | 790 pt | 491 pt, 53 pt from Retry |
| Native invalid-PDF reason, vertical position in the same view | 345 pt | 206 pt |
| Representative failed report, vertical position of reason at 390 × 700 in Spanish, Chromium | 1,438 px | 289 px |
| Rendered warning rows with 5,000 supplied warnings | 5,000 | 100 |
| Median IPC delivery to laid-out report for those 5,000 warnings, Chromium | 75 ms | 16 ms |

The warning experiment used a fresh Chromium context for each of five runs per bundle on this Mac. The previous timings were 59, 67, 75, 79 and 83 ms. The revised timings were 9, 16, 28, 18 and 16 ms. This includes React updates, DOM inspection and forced layout after mocked delivery. Serialization and the full warning payload still scale with the number of warnings.

![Spanish failed-report layout at 1440 × 838. The publication status, PDF reader error and Edit settings button appear together before the diagnostics.](assets/desktop-ui-audit/report-recovery.webp)

The signed local arm64 Release produced the expected 11 bytes for a literal separator and 22 bytes for a two-input job. Canceling a real 288 MB disk job left its destination absent. In native WKWebView, Edit settings restored the failed job's input and Last report reopened its original error after the input was edited. A reopened success report saved a new 2,958-byte JSON file through the native macOS Save dialog. Reading it back confirmed job 1, success, three scanned tokens, two unique tokens, one duplicate and ten output bytes. The UI tests also check the complete 205-warning payload. The 35 UI/IPC tests, six rendered viewport cases, eight native bridge tests and 149 Rust workspace tests passed. Axe reported zero automated WCAG 2/2.1 A or AA violations on the representative failed report in Spanish at 1440 × 838 and 390 × 700 and in Arabic at 768 × 700. VoiceOver speech and cross-platform native rendering were outside this pass.

The local Release bundle is 18.78 MiB. The arm64 executable SHA-256 is `a310f5bbb76ef1fe1ed45f5a403c93c3e3a4db7c5f8fc17cd8485ec1bedc14b5`. The bundle passed strict ad hoc signature verification on this Mac. Distribution notarization was outside this build.
