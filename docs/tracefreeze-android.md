# TraceFreeze Mobile (Contract v5)

**TraceFreeze Mobile** (`workflow/tracefreeze-android.mjs`) is a zero-Appium, zero-LLM (`modelCalls: 0`), 100% offline deterministic regression gate for Android and uni-app UIs. It runs strictly on Node.js 22+ built-in modules with zero external npm dependencies and zero network access, keeping all existing TraceFreeze v1–v4 commands unchanged.

## Quick start (offline synthetic fixtures)

```sh
# Passing run (exit 0)
node workflow/tracefreeze-android.mjs verify \
  --contract examples/tracefreeze-android/contract.json \
  --dump examples/tracefreeze-android/dump-pass.xml \
  --logcat examples/tracefreeze-android/logcat-pass.txt \
  --trace examples/tracefreeze-android/trace-pass.jsonl \
  --output artifacts/android-pass

# Failing run (exit 1): nav-bar & IME occlusion, <48dp icon, 16 KB dlopen fault, skipped MCP call
node workflow/tracefreeze-android.mjs verify \
  --contract examples/tracefreeze-android/contract.json \
  --dump examples/tracefreeze-android/dump-fail.xml \
  --logcat examples/tracefreeze-android/logcat-fail.txt \
  --trace examples/tracefreeze-android/trace-fail.jsonl \
  --output artifacts/android-fail
```

### CLI options

| Flag | Default | Description |
| --- | --- | --- |
| `--contract <json>` | required | Contract v5 JSON file (`"version": 5`) |
| `--dump <window_dump.xml>` | required | Android `uiautomator dump` XML file |
| `--logcat <logcat.txt>` | required | Captured `adb logcat -d` text log |
| `--trace <mcp-vcr.jsonl>` | optional | Contract v4-compatible `mcp-vcr` JSONL/JSON tool-call trace |
| `--output <new-dir>` | optional | Create-only output directory (refuses existing directory even if empty) |
| `--format text\|json` | `text` | Terminal output format |
| `--fail-on high\|medium\|low` | `low` | Minimum severity threshold that triggers exit code `1` |
| `--max-file-bytes N` | `10485760` | Maximum input file size in bytes |
| `--version` | — | Print `tracefreeze-android 0.5.0` and exit `0` |

### Three-state exit contract

| Exit code | Meaning |
| --- | --- |
| `0` | `PASS` — zero findings at or above `--fail-on` |
| `1` | `FAIL` — deterministic regression finding(s) at or above `--fail-on` |
| `2` | `UNABLE` — invalid CLI usage, missing/oversized/symlink/`..`-traversal/non-UTF-8/malformed JSON or XML, XXE/DTD/ENTITY declaration, unsupported contract version, or existing `--output` directory |

## Rule suites

### `TF-AND-1xx` — Android `uiautomator` XML Accessibility Semantic Gate

Uses a strict pure-JS XML parser (no external XML library) that rejects `<!DOCTYPE`, `<!ENTITY`, DTD declarations, custom entity references, CDATA sections, duplicate attributes, unclosed/mismatched tags, non-UTF-8 declarations, and excessive depth/node counts.

- Supports optional normalization of obfuscated prefixes (e.g. `__uni_*__`), dynamic list indices (`item_14_btn`, `[3]`, `#12`), timestamps, and safe regex patterns.
- `TF-AND-101` (`HIGH`): Required interactive node missing.
- `TF-AND-102` (`HIGH`): Required node not displayed (`displayed="false"`).
- `TF-AND-103` (`HIGH`): Required node disabled (`enabled="false"`).
- `TF-AND-104` (`HIGH`): Required interactive node not clickable (`clickable="false"`).
- `TF-AND-105` (`HIGH`): `text` / `content-desc` semantic mismatch or missing accessible label.
- `TF-AND-106` (`MEDIUM`): `class`, `package`, `checkable`, `checked`, `focused`, or `scrollable` mismatch.
- `TF-AND-107` (`HIGH`): Forbidden error banner/dialog/text displayed.
- `TF-AND-108` (`MEDIUM`): Non-unique match when `unique: true` or unexpected `packageName` outside `allowedPackages`.

### `TF-AND-2xx` — Edge-to-Edge Insets, IME Occlusion & 48dp Touch-Target Geometry Gate

Evaluates exact 2D rectangle intersections (`targetCoverageRatio` and `iou`) against viewport bounds, Android 15+ `safeArea` insets (status bar, gesture/navigation bar, side cutouts), optional soft keyboard `imeBounds`, contract `overlays`, and higher-order sibling overlay nodes.

- `TF-AND-201` (`HIGH`): Missing, collapsed, or inverted `[x1,y1][x2,y2]` bounds.
- `TF-AND-202` (`HIGH`): Interactive/required node extends outside the viewport.
- `TF-AND-203` (`HIGH`): Node occluded by a `safeArea` inset (status bar / bottom navigation bar / cutout).
- `TF-AND-204` (`HIGH`): Node occluded by `imeBounds` (soft keyboard rectangle).
- `TF-AND-205` (`HIGH`): Node occluded by a contract overlay or higher-order sibling overlay node.
- `TF-AND-206` (`MEDIUM`): Clickable target smaller than `minTouchTargetDp` (default `48dp`), computed from `densityDpi` (default `420`, i.e. `density = 2.625`, `48dp = 126px`) or explicit `density`.

### `TF-AND-3xx` — JNI / 16 KB / ANR Logcat Gate (+ optional MCP-VCR Trace)

- `TF-AND-301` (`HIGH`): `dlopen failed` or `UnsatisfiedLinkError`.
- `TF-AND-302` (`HIGH`): 16 KB / 16384 page-size or ELF `LOAD segment` alignment faults (ignoring benign lines like `"16 KB aligned: OK"`).
- `TF-AND-303` (`HIGH`): Native crash tombstones (`Fatal signal`, `SIGSEGV`, `SIGABRT`, `SIGBUS`, `SIGFPE`, `SIGILL`, `backtrace:`).
- `TF-AND-304` (`HIGH`): `ANR in <package>`.
- `TF-AND-305` (`HIGH`): Uncaught `FATAL EXCEPTION`.
- `TF-AND-306` (`MEDIUM`): Excessive main-thread jank (`Skipped <N> frames!` exceeding `logcat.maxSkippedFrames`, default `30`).
- `TF-AND-307` (`LOW`): Contract-configured `warnPatterns` match.
- Optional `--trace <mcp-vcr.jsonl>` reuses Contract v4's `parseMcpTrace` and `checkMcpTraceContract` rules (`E_MCP_*`).

## Reports, CSP hardening, and redaction

When `--output <new-dir>` is supplied (created atomically with exclusive `'wx'` file writes):

- `report.json` — machine-readable verdict, metrics, gate details, findings, and advisory findings.
- `report.md` — concise Markdown summary suitable for PRs and CI job summaries.
- `report.html` — zero-script CSP-hardened HTML report (`Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'none'`) with escaped content and an inline pure-SVG geometry diagram rendering the viewport, `safeArea` insets, `imeBounds`, controls, and exact overlap regions.

Host user paths (`C:\Users\*`, `D:/Users/*`, `/Users/*`, `/home/*`) are redacted to `<USER_HOME>` and secret prefixes (`sk-`, `ghp_`, `github_pat_`, `AKIA`, `AIza`, `xoxb-`, `glpat-`) to `<REDACTED_SECRET>` across stdout, stderr, and all reports.

## Testing

```sh
node --test tests/tracefreeze-android.test.mjs
npm test
```

## Honest scope & limitations

- TraceFreeze Mobile v5 validates **offline captured or synthetic** `uiautomator` XML dumps and `logcat` text logs (plus optional `mcp-vcr` traces).
- It does **not** launch Appium, attach to ADB, or execute tests on a live Android phone/emulator. Live device verification still requires an attached device via `workflow/run.mjs --android-map`.
- The bundled `examples/tracefreeze-android/` files and `docs/assets/tracefreeze-android-demo.gif` use synthetic offline fixtures rendered as a terminal transcript (not a screen recording).
