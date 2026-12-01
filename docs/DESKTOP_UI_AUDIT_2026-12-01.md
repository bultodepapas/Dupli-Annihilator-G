# Desktop web UI audit on the M1 Mac

**December 1, 2026.** The shipping interface is a React dashboard embedded in Tauri's WKWebView. On the built-in Retina display, AppKit reported a 1440 × 900 point desktop, a 1440 × 870 point usable frame and a **1440 × 838 point web view**. The original layout left 409 points for the running job. On the revised screen, the job has 843 points in native Accessibility measurements, telemetry sits beside it and Cancel receives keyboard focus. A real job produced the expected output and a second job canceled without creating its destination.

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
