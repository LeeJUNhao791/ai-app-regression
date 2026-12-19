# Changelog

Dates are GitHub Release publication dates in UTC.

## Unreleased

## [v0.5.0](https://github.com/LeeJUNhao791/ai-app-regression/releases/tag/v0.5.0) - 2026-12-19

- Add **TraceFreeze Mobile** (`workflow/tracefreeze-android.mjs`, Contract v5) — a zero-Appium, zero-LLM (`modelCalls: 0`), 100% offline deterministic regression gate for Android & uni-app UIs built strictly on Node.js 22 built-in modules with zero new npm dependencies and zero network access. All TraceFreeze v1–v4 commands and tests remain 100% backward-compatible.
  - **`TF-AND-1xx` — Android `uiautomator` XML Accessibility Semantic Gate**: Pure-JS XML parser rejecting `<!DOCTYPE`, `<!ENTITY`, DTD/XXE declarations, custom entities, CDATA, duplicate attributes, and malformed bounds. Normalizes configured obfuscated prefixes (`__uni_*__`), dynamic list indices, and timestamps; verifies required interactive nodes (`displayed`, `enabled`, `clickable`, `text`, `content-desc`, state flags, `unique`) and detects forbidden error banners/dialogs/packages.
  - **`TF-AND-2xx` — Edge-to-Edge Insets, IME Occlusion & 48dp Touch-Target 2D Geometry Gate**: Exact rectangle intersection (`targetCoverageRatio` and `iou`, reusing Contract v4 math) against viewport bounds, Android 15+ `safeArea` insets (status/nav bar/cutouts), optional soft keyboard `imeBounds`, contract overlays, and higher-order sibling overlay nodes, plus `48dp` minimum touch-target enforcement computed from `densityDpi` (default `420`) or explicit `density`.
  - **`TF-AND-3xx` — JNI / 16KB / ANR Logcat Deterministic Gate & Optional MCP-VCR Trace**: Scans `logcat` lines for `dlopen failed`, `UnsatisfiedLinkError`, 16 KB / ELF `LOAD segment` alignment faults, native crash tombstones (`SIGSEGV`/`SIGABRT`/`Fatal signal`/`backtrace:`), `ANR in`, `FATAL EXCEPTION`, and excessive `Skipped <N> frames!` jank (plus optional `warnPatterns`). Optionally consumes `--trace <mcp-vcr.jsonl>` reusing Contract v4 trace alignment rules.
  - **Safety, Three-State Exit Codes & Pure-SVG CSP Reports**: Supports `--format text|json`, `--fail-on high|medium|low`, `--max-file-bytes N`, and `--version` with deterministic exit codes (`0` pass, `1` fail at/above `--fail-on`, `2` unable for invalid args, missing/oversized/symlink/`..`-traversal/malformed/XXE inputs or existing `--output` directory even if empty). Emits create-only `report.json`, `report.md`, and zero-script CSP-hardened `report.html` (`default-src 'none'; style-src 'unsafe-inline'; script-src 'none'`) featuring an inline pure-SVG geometry/inset/IME/overlap overlay diagram and automatic `<USER_HOME>` / `<REDACTED_SECRET>` redaction.
- Add synthetic offline Android 15 fixtures (`examples/tracefreeze-android/`), unit + CLI test suite (`tests/tracefreeze-android.test.mjs`), `npm run tracefreeze:android` convenience script, documentation (`docs/tracefreeze-android.md`), 15-second terminal transcript demo GIF (`docs/assets/tracefreeze-android-demo.gif`), verbatim transcript (`docs/assets/tracefreeze-android-demo-transcript.txt`), and SHA-256 provenance in `docs/assets/media-manifest.json`.
- Clarify honest Android scope across READMEs: offline captured/synthetic `uiautomator` XML + `logcat` verification is now supported in TraceFreeze Mobile v5; live device execution still requires an attached Android phone/emulator.

## [v0.4.0](https://github.com/LeeJUNhao791/ai-app-regression/releases/tag/v0.4.0) - 2026-12-17

- Add TraceFreeze Contract v4 (`A11y & Layout Geometry Gate + MCP-VCR Trace Alignment`) via `node workflow/tracefreeze.mjs verify`, running 100% offline on Node.js 22 built-ins with zero external npm dependencies, zero LLM calls (`modelCalls: 0`), zero external network requests, and full backward compatibility with v1/v2/v3 browser contracts.
  - **DOM Accessibility Tree Semantic Diff**: Compares frozen baseline vs candidate interactive controls (`testId`/`id`, `role`, `name`, `disabled`, `hidden`, `required`, `checked`, `pressed`), detecting missing controls, role/label regressions, and unexpected disabled/hidden/state drifts while ignoring CSS styling and dynamic IDs.
  - **2D Bounding-Box Layout Geometry Gate**: Evaluates interactive element bounding boxes against viewport bounds, collapsed/minimum dimensions, and higher-`zIndex` overlay/sibling occlusion collisions with exact 2D intersection area, `targetCoverageRatio`, and `iou` metrics.
  - **MCP-VCR Tool-Call Trace Alignment**: Natively parses `mcp-vcr` JSONL cassettes, `mcp-vcr` JSON cassettes, raw JSON-RPC 2.0 streams, and inline tool-call arrays to enforce `requiredTools`, `orderedSequence`, `before` constraints, `forbiddenTools`, and `allowErrorResponses: false`.
  - **Redaction & Safe Reporting**: Emits structured `report.json`, zero-script CSP-hardened `report.html` (`script-src 'none'`), and concise terminal summaries with deterministic exit codes (`0` pass, `1` regression, `2` invalid input/usage) and automatic redaction of host user paths (`<USER_HOME>`) and common secret prefixes (`<REDACTED_SECRET>`).
- Add synthetic offline v4 fixtures (`examples/tracefreeze-v4/`), automated v4 unit and CLI test suite (`tests/tracefreeze-v4.test.mjs`), 15-second terminal transcript demo GIF (`docs/assets/tracefreeze-v4-demo.gif`), verbatim transcript (`docs/assets/tracefreeze-v4-demo-transcript.txt`), and updated SHA-256 provenance in `docs/assets/media-manifest.json`.
- Lazy-load Playwright (`workflow/web.mjs`) inside `workflow/tracefreeze.mjs` only for v1–v3 browser execution so offline Contract v4 verification runs without Playwright installed.

## [v0.3.0](https://github.com/LeeJUNhao791/ai-app-regression/releases/tag/v0.3.0) - 2026-12-01

- Add a project-specific pull request template covering changes, model mode, and the checks actually run, including Android status. [#6](https://github.com/LeeJUNhao791/ai-app-regression/pull/6)
- Add TraceFreeze v1 freeze/replay for the explicit loopback library `/reserve` Web/API contract. Chromium creates a fresh reservation on each run; an independent API lookup checks the bound receipt ID and expected business fields. Contract validation and request restrictions reject unsupported inputs and destinations. The bundled runner makes no model calls; Android is not tested. [#8](https://github.com/LeeJUNhao791/ai-app-regression/pull/8)
- Document source-ZIP delivery, prerequisites, freeze/replay commands, a real wrong-business-result check, and revision/SHA-256 verification. Windows clean-extraction acceptance reuses cached npm dependencies and Chromium; fresh-machine installation and Linux preview setup have not been independently accepted. [#9](https://github.com/LeeJUNhao791/ai-app-regression/pull/9)
- Show the original 15-second Windows TraceFreeze recording in both READMEs, with recording provenance and SHA-256. The recording demonstrates the fixed human-written reservation flow; it does not demonstrate general Playwright/CDP recording, autonomous exploration or repair, or Android device execution. [#10](https://github.com/LeeJUNhao791/ai-app-regression/pull/10)
- Complete the TraceFreeze preview changelog entries in `CHANGELOG.md`. [#11](https://github.com/LeeJUNhao791/ai-app-regression/pull/11)
- Add a workflow to install and exercise the published source preview ZIP archives on Windows and Ubuntu (`preview-install.yml`). [#12](https://github.com/LeeJUNhao791/ai-app-regression/pull/12)
- Add TraceFreeze v2 freeze/replay for bounded local equipment returns (`GET /return-equipment`, `POST /v2/returns`, `GET /v2/return-receipts/{id}`), including the bundled `examples/equipment-return/` app, browser/API tests, and bilingual documentation. [#13](https://github.com/LeeJUNhao791/ai-app-regression/pull/13)
- Add TraceFreeze v3 user-configured local Web/API routes and field maps with strict canonical `http://127.0.0.1:PORT` origin checks, ASCII path validation, single `{id}` lookup segment enforcement, request/WebSocket/service-worker blocking, a test-only support-intake fixture, browser tests, and bilingual documentation. [#14](https://github.com/LeeJUNhao791/ai-app-regression/pull/14)

## [v0.2.2](https://github.com/LeeJUNhao791/ai-app-regression/releases/tag/v0.2.2) - 2026-11-24

- Surface the library reservation walkthrough near the top of both READMEs. The example was introduced in v0.2.1; it submits through Chromium and independently checks the receipt through the API.
- Add CI, release, and license badges, contribution checks, and a bug report template. The release CI used fixed model responses; its Android job built APKs, while workflow smoke tests ran with Android disabled.

## Earlier releases

- [v0.2.1](https://github.com/LeeJUNhao791/ai-app-regression/releases/tag/v0.2.1)
- [v0.2.0](https://github.com/LeeJUNhao791/ai-app-regression/releases/tag/v0.2.0)
- [v0.1.1](https://github.com/LeeJUNhao791/ai-app-regression/releases/tag/v0.1.1)
- [v0.1.0](https://github.com/LeeJUNhao791/ai-app-regression/releases/tag/v0.1.0)
