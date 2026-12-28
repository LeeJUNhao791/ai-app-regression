# AI App Regression

[![CI](https://github.com/LeeJUNhao791/ai-app-regression/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/LeeJUNhao791/ai-app-regression/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/LeeJUNhao791/ai-app-regression)](https://github.com/LeeJUNhao791/ai-app-regression/releases/latest)
[![License](https://img.shields.io/github/license/LeeJUNhao791/ai-app-regression)](LICENSE)

[简体中文](README.zh-CN.md)

Run one maintenance ticket through a real browser, a backend API, a Linux model
service, and an Android phone. One command produces an HTML report with the
ticket ID, labelled examples, and evidence from each check.

[External Web, API and Android report](https://leejunhao791.github.io/ai-app-regression/external-android/) · [Four-layer model report](https://leejunhao791.github.io/ai-app-regression/) · [Quick start](#quick-start) · [Step-by-step guide](docs/getting-started.md)

Chromium submits a library reservation to a local sample app. An independent API
lookup uses the displayed receipt number to verify the reservation status, branch,
and space type. [Run the library reservation example](docs/getting-started.md#library-reservation-example).

TraceFreeze freezes and replays library reservations (contract v1), equipment returns (contract v2), and user-configured local Web/API routes and field maps (contract v3) with fresh IDs; adds an offline deterministic **A11y & Layout Geometry Gate + MCP-VCR Trace Alignment** verifier (**contract v4**, Node.js 22 built-ins only); adds **TraceFreeze Mobile** (**contract v5**), a zero-Appium, zero-LLM offline verifier for captured/synthetic Android & uni-app `uiautomator` XML dumps and `logcat` logs; adds **`insets-gate`** (`workflow/insets-gate.mjs`), an offline read-only **Android 16 (API 36) Edge-to-Edge & `uni-app` Pre-Build Static Gate** that emits ready-to-run TraceFreeze Mobile v5 contracts; and adds **`a11y-privacy-gate`** (`workflow/a11y-privacy-gate.mjs`), an offline read-only **Android & `uni-app` Mobile AI Agent Accessibility Tree PII Privacy & Leak Gate** with layout-preserving `--scrub-dump` redaction. None of these runners call a model. [Contracts and limits](docs/tracefreeze.md) · [a11y-privacy-gate](docs/a11y-privacy-gate.md) · [insets-gate](docs/insets-gate.md) · [TraceFreeze Mobile v5](docs/tracefreeze-android.md) · [Configure your own local flow](docs/tracefreeze-portable.md#your-own-local-flow-contract-v3). Offline static scanning (`a11y-privacy-gate`, `insets-gate`) and captured/synthetic `uiautomator` XML + `logcat` + `mcp-vcr` verification require no phone; live device execution still requires an attached Android phone/emulator.

**Start without model keys:** run `a11y-privacy-gate`, `insets-gate`, TraceFreeze Mobile v5, or Contract v4 offline with Node.js 22+ alone (no Appium, Playwright, Python, Docker, or device), or [install TraceFreeze v1–v3 from a source ZIP, freeze/replay, and reproduce a wrong business result](docs/tracefreeze-portable.md).

## `a11y-privacy-gate` (v0.7.0): 15-second offline Android & `uni-app` accessibility PII privacy gate demo (synthetic fixtures)

![Terminal transcript rendering of actual a11y-privacy-gate CLI runs on synthetic Android, Compose, and uni-app checkout fixtures: passing hardened-checkout vs failing leaky-checkout detecting AP101-AP102, AP201-AP202, AP301 MCP trace leaks, and round-trip verification of a layout-preserving scrubbed XML dump](docs/assets/a11y-privacy-gate-demo.gif)

`a11y-privacy-gate` (`workflow/a11y-privacy-gate.mjs`) runs 100% offline, strictly read-only on inputs, with zero new npm dependencies, zero Appium, zero LLM calls (`modelCalls: 0`), and zero network access. It blocks mobile AI agent PII leakage across three suites: **`AP1xx`** (static scan of sensitive Android Activities, Jetpack Compose screens, and `uni-app` Vue pages missing `FLAG_SECURE` / capture protection `AP101`, or sensitive `password`/`pin`/`otp`/`cvv`/`card`/`idNumber`/`ssn` inputs lacking password masking, `importantForAccessibility="no"` / `invisibleToUser` / `semantics { password() }`, or embedding PII variables in `contentDescription`/`aria-label` `AP102`), **`AP2xx`** (safe pure-JS anti-XXE `uiautomator` XML parser detecting raw emails, phone numbers, national IDs, Luhn-valid payment card PANs, and JWT/Bearer/`sk-*`/`ghp_*`/`AKIA*` tokens in `text`/`content-desc` `AP201`, plus unmasked sensitive inputs with `password="false"` `AP202`), and **`AP3xx`** (cross-checking outbound `--trace <mcp-vcr.jsonl>` tool arguments, prompts, and responses for verbatim dump PII exfiltration `AP301`). Pass create-only `--scrub-dump <new.xml>` to emit a layout-preserving scrubbed `uiautomator` XML (`<REDACTED_PII>`) that passes re-verification (`exit 0`) and feeds safely into TraceFreeze Mobile v5. Emits `<USER_HOME>` / `<REDACTED_PII>` / `<REDACTED_SECRET>` redacted JSON, Markdown, and zero-script CSP HTML (`script-src 'none'`) with an inline pure-SVG screen geometry privacy heatmap.

```sh
node workflow/a11y-privacy-gate.mjs verify --project examples/a11y-privacy/hardened-checkout --dump examples/a11y-privacy/hardened-checkout/dump-hardened.xml --trace examples/a11y-privacy/hardened-checkout/trace-hardened.jsonl --output artifacts/ap-pass
node workflow/a11y-privacy-gate.mjs verify --project examples/a11y-privacy/leaky-checkout --dump examples/a11y-privacy/leaky-checkout/dump-leaky.xml --trace examples/a11y-privacy/leaky-checkout/trace-leaky.jsonl --output artifacts/ap-fail --scrub-dump artifacts/ap-scrubbed.xml
node workflow/a11y-privacy-gate.mjs verify --dump artifacts/ap-scrubbed.xml
```

*Honest disclosure:* This 15-second GIF is a terminal transcript rendering (not a screen recording) of actual local CLI executions against the synthetic offline fixtures in `examples/a11y-privacy/` (purely synthetic `.invalid` emails, Luhn test PAN `4111-1111-1111-1111`, and synthetic tokens). No live Android device, emulator, Appium server, or LLM was executed. [Full guide](docs/a11y-privacy-gate.md) · [Verbatim CLI transcript](docs/assets/a11y-privacy-gate-demo-transcript.txt) · [Provenance and SHA-256](docs/assets/media-manifest.json).

## Offline zero-dependency gates at a glance

| Module | Release | Focus | Key Capabilities | Guide |
| --- | --- | --- | --- | --- |
| **`a11y-privacy-gate`** | `v0.7.0` | Android / Compose / `uni-app` PII privacy | `AP101`–`AP102` static scan, `AP201`–`AP202` XML PII/masking, `AP301` MCP trace leak check, layout-preserving `--scrub-dump`, pure-SVG privacy heatmap | [docs/a11y-privacy-gate.md](docs/a11y-privacy-gate.md) |
| **`insets-gate`** | `v0.6.0` | Android 16 (API 36) & `uni-app` pre-build | `IG1xx`–`IG3xx` edge-to-edge/cutout/Compose/uni-app static checks + `--emit-contract` v5 bridge | [docs/insets-gate.md](docs/insets-gate.md) |
| **TraceFreeze Mobile v5** | `v0.5.0` | Offline Android & `uni-app` runtime gate | `TF-AND-1xx`–`3xx` a11y semantics, safeArea/IME occlusion, 48dp touch targets, 16 KB/ANR logcat & MCP trace | [docs/tracefreeze-android.md](docs/tracefreeze-android.md) |
| **TraceFreeze Contract v4** | `v0.4.0` | Offline Web a11y & layout geometry gate | DOM a11y semantic diff, 2D bounding-box occlusion ratio/IoU, MCP-VCR trace alignment | [docs/tracefreeze.md](docs/tracefreeze.md) |

## `insets-gate` (v0.6.0): 15-second offline Android 16 & `uni-app` pre-build gate demo (synthetic fixtures)

![Terminal transcript rendering of actual insets-gate CLI runs on synthetic Android 16 API 36 & uni-app fixtures: passing compliant-app vs failing broken-app detecting IG101-IG103, IG201-IG203, IG301 and seeding a validated TraceFreeze Mobile v5 contract](docs/assets/insets-gate-demo.gif)

`insets-gate` (`workflow/insets-gate.mjs`) runs 100% offline, strictly read-only, with zero new npm dependencies, zero LLM calls (`modelCalls: 0`), and zero network access. Before you even build an APK, it catches **`IG1xx`** (Android 16 API 36 `windowOptOutEdgeToEdgeEnforcement="true"` dead-switch, legacy `adjustResize` / `SYSTEM_UI_FLAG_LAYOUT_*`, `fitsSystemWindows="false"`, and missing `enableEdgeToEdge()`), **`IG2xx`** (unpadded XML `Toolbar`/bottom CTA layouts, Jetpack Compose `Scaffold` lambdas ignoring `PaddingValues` & fullscreen `Box`/`Column` overlays, and `uni-app` / `uni-app x` `"navigationStyle": "custom"` pages omitting `statusBarHeight`/`safeAreaInsets`/`env(safe-area-inset-*)`), and **`IG3xx`** (`windowLayoutInDisplayCutoutMode` `never`/`default` under `targetSdk >= 35`). Pass `--emit-contract <new-json-path>` to seed a schema-validated **TraceFreeze Mobile v5** contract targeting flagged controls for runtime `uiautomator` inset/IME/48dp verification. Supports `--format text|json|markdown|html`, create-only `--output` with zero-script CSP HTML (`script-src 'none'`) + inline pure-SVG summary visual, symlink-escape guards, and `<USER_HOME>` / secret redaction.

```sh
node workflow/insets-gate.mjs scan examples/insets-gate/compliant-app --output artifacts/ig-pass
node workflow/insets-gate.mjs scan examples/insets-gate/broken-app --output artifacts/ig-fail --emit-contract artifacts/ig-fail-contract-v5.json
```

*Honest disclosure:* This 15-second GIF is a terminal transcript rendering (not a screen recording) of actual local CLI executions against the synthetic offline fixtures in `examples/insets-gate/`. No Gradle build, Android device, emulator, or LLM was executed. [Full guide](docs/insets-gate.md) · [Verbatim CLI transcript](docs/assets/insets-gate-demo-transcript.txt) · [Provenance and SHA-256](docs/assets/media-manifest.json).

## TraceFreeze Mobile v5: 15-second offline Android gate demo (synthetic fixtures)

![Terminal transcript rendering of actual TraceFreeze Mobile v5 CLI runs on synthetic Android 15 fixtures: passing normalized uni-app UI and clean 16 KB logcat vs failing 50% nav-bar / 100% IME occlusion on btn_submit, 36.57dp icon target, dlopen failed 16 KB alignment fault, and skipped MCP verification tool call](docs/assets/tracefreeze-android-demo.gif)

TraceFreeze Mobile (`workflow/tracefreeze-android.mjs`) runs 100% offline with zero Appium, zero LLM calls (`modelCalls: 0`), zero new npm dependencies, and zero network access. In one command it checks **`TF-AND-1xx`** (safe pure-JS `uiautomator` XML parser blocking XXE/DTD/ENTITY + semantic/normalization checks), **`TF-AND-2xx`** (Android 15+ edge-to-edge `safeArea` insets, soft keyboard `imeBounds`, overlay occlusion ratios/IoU, and `48dp` touch targets), **`TF-AND-3xx`** (`dlopen failed`, `UnsatisfiedLinkError`, 16 KB ELF `LOAD segment` alignment faults, `SIGSEGV`/tombstones, `ANR`, `FATAL EXCEPTION`, and excessive `Skipped <N> frames!` jank), plus optional `--trace <mcp-vcr.jsonl>` alignment. It emits create-only `report.json`, `report.md`, and zero-script CSP-hardened `report.html` (`script-src 'none'`) with an inline pure-SVG geometry overlay diagram and host-path/secret redaction.

```sh
node workflow/tracefreeze-android.mjs verify --contract examples/tracefreeze-android/contract.json --dump examples/tracefreeze-android/dump-pass.xml --logcat examples/tracefreeze-android/logcat-pass.txt --trace examples/tracefreeze-android/trace-pass.jsonl --output artifacts/android-pass
node workflow/tracefreeze-android.mjs verify --contract examples/tracefreeze-android/contract.json --dump examples/tracefreeze-android/dump-fail.xml --logcat examples/tracefreeze-android/logcat-fail.txt --trace examples/tracefreeze-android/trace-fail.jsonl --output artifacts/android-fail
```

*Honest disclosure:* This 15-second GIF is a terminal transcript rendering (not a screen recording) of actual local CLI executions against the synthetic offline fixtures in `examples/tracefreeze-android/`. No live Android device, emulator, Appium server, or LLM was executed. [Full guide](docs/tracefreeze-android.md) · [Verbatim CLI transcript](docs/assets/tracefreeze-android-demo-transcript.txt) · [Provenance and SHA-256](docs/assets/media-manifest.json).

## TraceFreeze Contract v4: 15-second offline gate demo (synthetic fixtures)

![Terminal transcript rendering of actual TraceFreeze Contract v4 CLI runs on synthetic offline fixtures: passing CSS/dynamic-ID refactor vs failing 80% CSS toast overlay occlusion on button[submit] and skipped MCP verification tool call](docs/assets/tracefreeze-v4-demo.gif)

Contract v4 runs 100% offline with zero npm dependencies, zero LLM calls (`modelCalls: 0`), zero external network access, and zero pixel diffs. It checks three deterministic gates in one command: **DOM Accessibility Tree Semantic Diff** (ignoring CSS styling and dynamic IDs), **2D Bounding-Box Layout Geometry** (viewport OOB, collapsed boxes, and exact higher-`zIndex` overlay occlusion coverage ratio & IoU), and **MCP-VCR Tool-Call Trace Alignment** (native `mcp-vcr` JSONL/JSON cassette parsing for required tools, ordering, forbidden tools, and unhandled errors). Reports redact host paths (`<USER_HOME>`) and secret prefixes and emit a zero-script CSP-hardened HTML report (`script-src 'none'`).

```sh
node workflow/tracefreeze.mjs verify --contract examples/tracefreeze-v4/contract.json --candidate examples/tracefreeze-v4/candidate-pass.json --trace examples/tracefreeze-v4/trace-pass.jsonl --output artifacts/v4-pass
node workflow/tracefreeze.mjs verify --contract examples/tracefreeze-v4/contract.json --candidate examples/tracefreeze-v4/candidate-fail.json --trace examples/tracefreeze-v4/trace-fail.jsonl --output artifacts/v4-fail
```

*Honest disclosure:* This 15-second GIF is a terminal transcript rendering (not a screen recording) of actual local CLI executions against the bundled synthetic fixtures in `examples/tracefreeze-v4/` (no live browser, LLM, or Android session). [Verbatim CLI transcript](docs/assets/tracefreeze-v4-demo-transcript.txt) · [Provenance and SHA-256](docs/assets/media-manifest.json).

## TraceFreeze v1–v3: 15-second browser demo

![Actual Windows capture: TraceFreeze freezes and replays the bundled Web/API reservation with different receipt IDs](docs/assets/tracefreeze-demo.gif)

Chromium submits to the real local sample API using a fixed, human-written contract. Freeze and replay each create a fresh receipt; the bundled runner reports `modelCalls: 0`. This is not autonomous exploration or repair, and this mode has no Android acceptance.

**Start here:** [Windows source-ZIP quickstart, including a wrong-business-result check](docs/tracefreeze-portable.md). The preview was verified from a clean extraction using cached dependencies and Chromium. Fresh-machine installation and Linux preview setup were not independently accepted. [Recording provenance and SHA-256](docs/assets/media-manifest.json).

![Four-layer work-order flow. Chromium submits and looks up the work order through the backend API, which calls the Linux model service. Android looks up the same work order by ID.](docs/assets/work-order-flow.svg)

The demo submits `三号泵启动后异响` (Pump 3 makes an abnormal noise). Web, an
independent API lookup, and the Android app verify the same completed work order
by ID. The expected result is `pump-3 / noise`.

## Quick start

Use Node.js 22+ and Python 3.10+. On Windows and macOS, start Docker with Linux
containers to run the model service. On Linux, the command starts the service
directly. From the repository root, run the demo with fixed model responses.

```sh
npm ci
npx playwright install chromium --only-shell
node workflow/run.mjs --android off
```

On Linux, use `npx playwright install chromium --only-shell --with-deps` for
the browser installation step to install system dependencies too.

The terminal and `artifacts/run-…/report.html` show **Basic demo passed. Android
skipped by request (--android off).** The workflow badge shows **partial**
because Android was excluded. Use the [step-by-step guide](docs/getting-started.md)
to add an Android phone, a real model, or both.

## Example report

![Fixed-response HTML report showing the basic demo passed, Android skipped by request, 4/4 accuracy cases, and 12/12 robustness variants.](docs/assets/basic-demo-report.png)

## Use your own samples

Try the editable [JSON template](fixtures/custom-tickets.example.json).

```sh
node workflow/run.mjs --fixtures fixtures/custom-tickets.example.json --android off
```

Copy the template and edit the inputs and expected results. The report shows
the expected and observed labels, duration, and verdict for each row.
See [sample format and validation](docs/getting-started.md#use-your-own-samples).

Evaluate the same samples without starting the demo app.

```sh
node workflow/run.mjs --model-only --fixtures fixtures/custom-tickets.example.json
```

See [model-only evaluation](docs/getting-started.md#model-only-evaluation) for live models and CI.

For another domain, pass `--profile` with your system prompt, device ID
pattern, and allowed categories. The [fan example](docs/getting-started.md#domain-profile)
uses `fan-1 / vibration`.

To verify your own work-order API, use `--backend-url` with `--backend-map`.
The [external backend example](docs/getting-started.md#external-backend) shows how
to map different routes and fields and verify the same ticket after creation.

Add `--web-url` and `--web-map` to submit your Web form and verify its displayed
ticket through the API. See the [external Web example](docs/getting-started.md#external-web).

Add `--android-map` to run your app and instrumentation APKs on a physical
device and look up the same work order. See the
[external Android example](docs/getting-started.md#external-android).

## What the report verifies

- **Web and API.** Playwright submits the form in Chromium. The runner
  independently fetches the completed ticket and checks its ID, status, and data.
- **Android.** Instrumentation enters that ticket ID in the app and checks the
  displayed fields on a physical device.
- **Model.** Four original cases check exact field accuracy. Twelve variants
  exercise paraphrases, field order, missing information, and a deliberate
  typo. A robustness case passes when the original and variant both match
  the label. Each row records elapsed milliseconds and, on failure, a
  reason such as a provider timeout, invalid JSON, or a label mismatch.
  Mock scores exercise the test harness. Live scores apply to this small
  labelled sample.

To see a failure report, inject a wrong device ID:

```sh
node workflow/run.mjs --fault wrong-device --android off
```

The Web and API steps can agree on the wrong label. The model check still fails
and shows the expected and observed values. The guide also includes a
[real model timeout example](docs/getting-started.md#model-timeout-example).

## Development checks

```sh
npm test
python -B -m unittest discover -s tests -p 'test_*.py' -v
```

[GitHub Actions](https://github.com/LeeJUNhao791/ai-app-regression/actions) runs the positive and negative workflow in
Chromium with the Linux model service. It also compiles the Android app and
instrumentation APKs. Use a connected phone for the device run.

The v0.1 device run passed on a Pixel 4 XL with Android 11 (API 30), using
Chromium, the Python backend, and the mock model service in a Linux container.
All 4 original cases and 12 robustness variants passed in mock mode.

The v0.1.1 live run used `qwen3.6-flash` in a Linux container and a Pixel 4 XL
running Android 11 (API 30, `arm64-v8a`). Chromium created work order
`e96fb437-30da-430f-a239-deb49891ddb6`. The independent API lookup and Android
instrumentation matched the same ID and fields (`pump-3`, `noise`, `completed`).

The live suite passed 4/4 original cases and 11/12 robustness variants.
`pump-noise.2` timed out after 30.03 seconds during the full run. An isolated
retest with the same model configuration returned the expected `pump-3 / noise`
in 2.88 seconds.

## Contributing

See the [contribution guide](CONTRIBUTING.md) for checks and the information to include in a bug report.

## License

[MIT](LICENSE)
