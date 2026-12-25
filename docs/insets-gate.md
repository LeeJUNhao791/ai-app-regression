# `insets-gate` — Android 16 (API 36) Edge-to-Edge & `uni-app` Pre-Build Static Gate

**`insets-gate`** (`workflow/insets-gate.mjs`) is an offline, strictly read-only, zero-dependency (Node.js 22+ built-ins only) static pre-build gate for Android 16 (API 36) mandatory edge-to-edge compliance and `uni-app` / `uni-app x` custom-navigation safe-area handling. It makes zero LLM calls (`modelCalls: 0`), zero external network requests, and seamlessly bridges into **TraceFreeze Mobile v5** (`workflow/tracefreeze-android.mjs verify`) via `--emit-contract`.

## Quick start (offline synthetic fixtures)

```sh
# Passing scan (exit 0)
node workflow/insets-gate.mjs scan examples/insets-gate/compliant-app \
  --output artifacts/ig-pass

# Failing scan (exit 1) + seed a validated TraceFreeze Mobile v5 contract
node workflow/insets-gate.mjs scan examples/insets-gate/broken-app \
  --output artifacts/ig-fail \
  --emit-contract artifacts/ig-fail-contract-v5.json
```

### Bridging into TraceFreeze Mobile v5

`--emit-contract <new-json-path>` generates a schema-validated Contract v5 JSON (`version: 5`) targeting the discovered high-risk XML IDs, Compose screens/tags, and `uni-app` pages with Android 16 `safeArea`, `imeBounds`, and `48dp` touch-target assertions:

```sh
node workflow/tracefreeze-android.mjs verify \
  --contract artifacts/ig-fail-contract-v5.json \
  --dump path/to/window_dump.xml \
  --logcat path/to/logcat.txt \
  --output artifacts/v5-verify
```

### CLI options

| Flag | Default | Description |
| --- | --- | --- |
| `scan <project-dir>` | required | Read-only Android / Jetpack Compose / `uni-app` project directory to scan |
| `--format text\|json\|markdown\|html` | `text` | Output format printed to stdout |
| `--output <new-dir>` | optional | Create-only output directory (`E_OUTPUT_EXISTS` if exists, even if empty); writes `report.json`, `report.md`, `report.html` |
| `--emit-contract <new-json-path>` | optional | Create-only path (`E_OUTPUT_EXISTS` if exists) for the seeded TraceFreeze Mobile v5 contract JSON |
| `--fail-on high\|medium\|low` | `low` | Minimum severity threshold that triggers exit code `1` |
| `--max-file-bytes N` | `2097152` | Per-file read size cap in bytes (2 MiB default) |
| `--max-files N` | `2000` | Maximum number of project source files traversed |
| `--version` | — | Print `insets-gate 0.6.0` and exit `0` |

### Three-state exit contract

| Exit code | Meaning |
| --- | --- |
| `0` | `PASS` — zero findings at or above `--fail-on` |
| `1` | `FAIL` — deterministic blocking finding(s) at or above `--fail-on` |
| `2` | `UNABLE` — invalid CLI usage, missing/non-directory path, `..` traversal, symlink/reparse escape (`E_SYMLINK_REJECTED` / `E_SYMLINK_ESCAPE`), existing `--output` or `--emit-contract` target (`E_OUTPUT_EXISTS`), oversized cap exhaustion (`E_FILE_TOO_LARGE`), malformed `pages.json`, or no Android / `uni-app` project files found (`E_NO_PROJECT_FILES`) |

## Static Rule Suites

### `IG1xx` — Android 16 (API 36) Dead-Switch & Manifest/Theme Traps

- `IG101` (`HIGH`): Flags `android:windowOptOutEdgeToEdgeEnforcement="true"` in `res/values*/styles*.xml` or `themes*.xml`. Deprecated in API 35 and silently ignored on Android 16 (API 36), leaving unpadded UI colliding with system bars.
- `IG102` (`MEDIUM`): Flags `android:windowSoftInputMode="...adjustResize..."` in `AndroidManifest.xml` when the associated Activity lacks modern IME insets handling (`WindowInsetsCompat.Type.ime()` / `imePadding()`), or deprecated `SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN` / `SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION` in Kotlin/Java sources.
- `IG103` (`MEDIUM`): Flags `android:fitsSystemWindows="false"` in styles/themes or XML layouts without an associated `setOnApplyWindowInsetsListener` / `WindowInsetsCompat` handler, and flags launcher/main Activities targeting API 35/36 that omit `enableEdgeToEdge()` or `WindowCompat.setDecorFitsSystemWindows(window, false)`.

### `IG2xx` — Native XML / Jetpack Compose / `uni-app` Missing `WindowInsets` / `safeArea` Consumption

- `IG201` (`HIGH`): Flags Android XML layouts (`res/layout*/*.xml`) containing top bars (`Toolbar`, `MaterialToolbar`, `AppBarLayout`) or bottom CTAs/navigation (`BottomNavigationView`, `FloatingActionButton`, bottom-anchored `Button` with `layout_alignParentBottom="true"` or `layout_constraintBottom_toBottomOf="parent"`) when neither XML (`fitsSystemWindows="true"` / Material inset attributes) nor the linked Activity/Fragment (`R.layout.*` or ViewBinding `*Binding`) applies `setOnApplyWindowInsetsListener` / `WindowInsetsCompat`.
- `IG202` (`HIGH`): Flags Jetpack Compose (`*.kt`) `Scaffold(...) { ... }` lambdas that ignore `PaddingValues` (wildcard `_ ->`, unused named parameter, or unused implicit `it`), and fullscreen `Box(Modifier.fillMaxSize())` / `Column(Modifier.fillMaxSize())` overlays outside `Scaffold` missing `windowInsetsPadding`, `safeDrawingPadding`, `statusBarsPadding`, `navigationBarsPadding`, or `imePadding`.
- `IG203` (`HIGH`): Flags `uni-app` / `uni-app x` pages configured with `"navigationStyle": "custom"` in `pages.json` (including `globalStyle` and `subPackages`) whose `.vue` / `.uvue` source file does not reference `statusBarHeight`, `safeAreaInsets`, `uni.getWindowInfo`, `uni.getSystemInfoSync`, or CSS `env(safe-area-inset-top)` / `env(safe-area-inset-bottom)`.

### `IG3xx` — Display Cutout Compliance & TraceFreeze Mobile v5 Bridge

- `IG301` (`MEDIUM`): Flags `android:windowLayoutInDisplayCutoutMode` set to `never` or `default` (or Kotlin/Java `LAYOUT_IN_DISPLAY_CUTOUT_MODE_NEVER` / `LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT`) under `targetSdk >= 35`, where Android 15/16 edge-to-edge requires `shortEdges` or `always`.
- **Contract v5 Bridge (`--emit-contract`)**: Generates a create-only, schema-validated `TraceFreeze Mobile v5` Contract JSON ready for `workflow/tracefreeze-android.mjs verify`.

## Safety, CSP HTML Reporting & Redaction

- **Strictly read-only scan:** Never mutates files in `<project-dir>`, rejects symlinks/reparse escapes (`O_NOFOLLOW` + `lstatSync` + `realpathSync` containment checks), enforces per-file byte caps and file-count caps, and uses atomic create-only (`flag: 'wx'`) output writes.
- **Zero-script CSP HTML:** `report.html` enforces `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'none'`, HTML-escapes all dynamic content, and renders an inline pure-SVG Android 16 edge-to-edge risk & suite summary diagram.
- **Automatic redaction:** Scrubs host user home paths (`<USER_HOME>`) and common secret prefixes (`<REDACTED_SECRET>`) across JSON, Markdown, HTML, stdout, and stderr.

## Testing

```sh
node --test tests/insets-gate.test.mjs
npm test
```

## Honest scope & limitations

- `insets-gate` is a **deterministic pre-build static analyzer** over source files (Gradle, Manifest, XML, Kotlin/Java, `pages.json`, `.vue`/`.uvue`). It does not compile APKs, run Gradle, or render UI on a device.
- Pair `--emit-contract` with `workflow/tracefreeze-android.mjs verify` to validate captured runtime `uiautomator` XML bounds and `logcat` logs against the seeded Android 16 contract.
- The bundled `examples/insets-gate/` projects and `docs/assets/insets-gate-demo.gif` use synthetic offline fixtures rendered as a terminal transcript (not a screen recording).
