# `a11y-privacy-gate` — Android & `uni-app` Mobile AI Agent Accessibility Tree PII Privacy & Leak Gate

**`a11y-privacy-gate`** (`workflow/a11y-privacy-gate.mjs`) is an offline, strictly read-only, zero-dependency (Node.js 22+ built-ins only) privacy gate for Android, Jetpack Compose, and `uni-app` mobile applications accessed by AI agents. It makes zero LLM calls (`modelCalls: 0`), requires zero Appium or live devices, performs zero network requests, and detects both pre-build privacy gaps (`AP101`–`AP102`) and runtime `uiautomator` XML / MCP-VCR trace PII exfiltration (`AP201`–`AP301`), while optionally emitting a layout-preserving scrubbed XML dump (`--scrub-dump`) compatible with **TraceFreeze Mobile v5**.

## Quick start (offline synthetic fixtures)

```sh
# Passing check on hardened checkout fixture (exit 0)
node workflow/a11y-privacy-gate.mjs verify \
  --project examples/a11y-privacy/hardened-checkout \
  --dump examples/a11y-privacy/hardened-checkout/dump-hardened.xml \
  --trace examples/a11y-privacy/hardened-checkout/trace-hardened.jsonl \
  --output artifacts/ap-pass

# Failing check on leaky checkout fixture (exit 1) + create-only layout-preserving scrubbed XML
node workflow/a11y-privacy-gate.mjs verify \
  --project examples/a11y-privacy/leaky-checkout \
  --dump examples/a11y-privacy/leaky-checkout/dump-leaky.xml \
  --trace examples/a11y-privacy/leaky-checkout/trace-leaky.jsonl \
  --output artifacts/ap-fail \
  --scrub-dump artifacts/ap-scrubbed.xml

# Round-trip verification of the scrubbed dump (exit 0)
node workflow/a11y-privacy-gate.mjs verify --dump artifacts/ap-scrubbed.xml
```

### CLI options

| Flag | Default | Description |
| --- | --- | --- |
| `--project <dir>` | optional | Read-only Android / Jetpack Compose / `uni-app` project directory for static rules `AP101`–`AP102` |
| `--dump <uiautomator.xml>` | optional | Captured or synthetic `uiautomator` XML accessibility tree for runtime rules `AP201`–`AP202` |
| `--trace <mcp-vcr.jsonl>` | optional | Recorded MCP-VCR JSONL/JSON cassette for cross-checking outbound PII exfiltration (`AP301`) |
| `--output <new-dir>` | optional | Create-only output directory (`E_OUTPUT_EXISTS` if exists, even if empty); writes `report.json`, `report.md`, `report.html` |
| `--scrub-dump <new.xml>` | optional | Create-only path (`E_OUTPUT_EXISTS` if exists; requires `--dump`) for a layout-preserving scrubbed `uiautomator` XML dump |
| `--format text\|json\|markdown\|html` | `text` | Output format printed to stdout |
| `--fail-on high\|medium\|low` | `low` | Minimum severity threshold that triggers exit code `1` |
| `--max-file-bytes N` | `2097152` (project) / `10485760` (dump/trace) | Per-file read size cap in bytes |
| `--max-files N` | `2000` | Maximum number of project source files traversed |
| `--version` | — | Print `a11y-privacy-gate 0.7.0` and exit `0` |

### Three-state exit contract

| Exit code | Meaning |
| --- | --- |
| `0` | `PASS` — zero blocking privacy findings detected |
| `1` | `FAIL` — deterministic blocking privacy finding(s) detected |
| `2` | `UNABLE` — invalid CLI arguments, missing/non-regular input, `..` traversal (`E_PATH_TRAVERSAL`), symlink/reparse rejection (`E_SYMLINK_REJECTED` / `E_SYMLINK_ESCAPE`), DTD/XXE/ENTITY XML (`E_XXE_REJECTED`), malformed XML/JSONL, oversized file cap (`E_FILE_TOO_LARGE`), or existing `--output` / `--scrub-dump` target (`E_OUTPUT_EXISTS`) |

## Privacy Rule Suites (`AP1xx`–`AP3xx`)

### `AP1xx` — Static Pre-Build Privacy Source Gate (`--project`)

- **`AP101` (`HIGH`, blocking):** Flags sensitive Android Activities, Jetpack Compose screens, and `uni-app` `.vue`/`.uvue` pages (detected via payment/checkout/login/auth/kyc/wallet/card/password filenames or sensitive markers, comment-stripped) missing `WindowManager.LayoutParams.FLAG_SECURE` (`addFlags`/`setFlags` or inherited base Activity guard) or `uni-app` native capture protection (`FLAG_SECURE` / `uni.setVisualEffectOnCapture`).
- **`AP102` (`HIGH`, blocking):** Flags sensitive inputs (`password`, `pin`, `otp`, `cvv`, `card`, `idNumber`, `ssn`) lacking password masking (`textPassword`/`numberPassword`, Compose `PasswordVisualTransformation`, or `uni-app` `password="true"`/`type="password"`) or lacking accessibility hiding/password semantics (`importantForAccessibility="no"`, `invisibleToUser()`, `semantics { password() }`, `aria-hidden="true"`), OR embedding sensitive PII variables/literals directly into `contentDescription` / `aria-label`.

### `AP2xx` — Runtime `uiautomator` XML Accessibility Tree Gate (`--dump`)

- **`AP201` (`HIGH`, blocking):** Parses `--dump` with a pure-JS anti-XXE XML parser (strictly rejecting `<!DOCTYPE`, `<!ENTITY`, DTD, custom entities, and CDATA) and flags raw PII or secrets exposed in `text` or `content-desc`: email addresses, phone numbers, national ID patterns (US SSN / CN 18-digit Resident ID), **Luhn-valid** payment card PANs, and JWT / `Bearer` / `sk-*` / `ghp_*` / `AKIA*` tokens.
- **`AP202` (`HIGH`, blocking):** Flags any accessibility node whose `resource-id` or label indicates `password`/`pin`/`otp`/`cvv`/`passcode`/`secret` yet has `password="false"` (or omitted) with non-empty unmasked `text`.

### `AP3xx` — MCP-VCR Trace PII Exfiltration Cross-Check (`--trace`)

- **`AP301` (`HIGH`, blocking):** Cross-checks every outbound MCP tool argument, prompt, and response in `--trace <mcp-vcr.jsonl>` against all raw PII and unmasked `AP202` values detected in `--dump` (including digit-normalized PAN matching), as well as any raw PII/secret tokens appearing directly in the trace.

## Layout-Preserving `--scrub-dump` & TraceFreeze Mobile v5 Compatibility

Passing `--scrub-dump <new.xml>` produces a structurally identical `uiautomator` XML document where every detected `AP201` PII span and unmasked `AP202` input value is deterministically replaced with XML-encoded `&lt;REDACTED_PII&gt;` (which decodes cleanly to `<REDACTED_PII>`). All `bounds`, `resource-id`, `class`, `package`, `clickable`, `enabled`, and `displayed` attributes remain untouched, so:

1. Re-running `node workflow/a11y-privacy-gate.mjs verify --dump <scrubbed.xml>` passes with exit code `0`.
2. **TraceFreeze Mobile v5** (`workflow/tracefreeze-android.mjs verify`) can safely run edge-to-edge inset, IME, and `48dp` touch-target regressions directly on the scrubbed dump without ever storing raw customer PII in CI artifacts.

## Safety, Redaction & Zero-Script CSP HTML

- **Zero raw PII/secrets in reports:** Every raw synthetic or real PAN, email, phone, national ID, unmasked secret, and token is redacted to `<REDACTED_PII>` or `<REDACTED_SECRET>` (correlated only by truncated SHA-256 fingerprint) across stdout, stderr, `report.json`, `report.md`, and `report.html`.
- **Host path redaction:** OS home paths (`C:\Users\*`, `D:/Users/*`, `/Users/*`, `/home/*`) are redacted to `<USER_HOME>`.
- **Zero-script CSP HTML + inline pure-SVG heatmap:** `report.html` enforces `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'none'`, HTML-escapes all fields, and renders an inline pure-SVG screen geometry heatmap highlighting exfiltrated (`AP2xx + AP301`) and leaky (`AP201`/`AP202`) bounding boxes versus safe UI regions.

## Testing

```sh
node --test tests/a11y-privacy-gate.test.mjs
npm test
```

## Honest scope & limitations

- `a11y-privacy-gate` is a deterministic offline analyzer over source files, captured/synthetic `uiautomator` XML dumps, and recorded `mcp-vcr` traces. It does not attach to a live Android device, run Appium, compile APKs, or invoke any LLM.
- The bundled `examples/a11y-privacy/` fixtures and `docs/assets/a11y-privacy-gate-demo.gif` use purely synthetic offline test data (synthetic `.invalid` emails, Luhn test PAN `4111-1111-1111-1111`, synthetic `ghp_syntheticPrivacyToken000000`) rendered as a terminal transcript (not a screen recording).
