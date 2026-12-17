# TraceFreeze: explicit local Web/API contracts

[Install from a clean source ZIP and reproduce a failing business result](tracefreeze-portable.md) · [中文操作指南](tracefreeze-portable.zh-CN.md)

TraceFreeze executes explicit local Web -> API flows — library reservations (contract v1), equipment returns (contract v2), and user-configured routes and field maps (contract v3) — plus an offline deterministic **A11y & Layout Geometry Gate + MCP-VCR Trace Alignment** verifier (**contract v4**). For v1–v3, you review the JSON contract yourself; freeze validates it with a real Chromium submission and independent API lookup, then saves the contract. Replay performs a new submission and binds its fresh ID to the lookup. It never substitutes recorded successful responses. Contract v4 runs 100% offline with Node.js 22 built-ins only (zero npm dependencies, zero browser launch, zero LLM calls, zero external network). None of these modes perform autonomous exploration, AI quality measurement, or Android device testing.

Use Node.js 22+, the existing npm dependencies and installed Playwright Chromium. This mode needs no Python, Docker, model keys or model service. From the repository root, start the bundled business API in one terminal:

```sh
node examples/library/backend.mjs
```

In a second terminal:

```sh
node workflow/tracefreeze.mjs freeze --contract examples/library/tracefreeze.json --base-url http://127.0.0.1:8091 --output artifacts/freeze
node workflow/tracefreeze.mjs replay --contract artifacts/freeze/contract.json --base-url http://127.0.0.1:8091 --output artifacts/replay
```

Each output directory must be new. Both commands produce `report.json`, escaped `report.html`, and a real `web.png` screenshot when Chromium reaches the page. Only a successful freeze writes `contract.json`; a failed run exits with code 1 and retains its failing report. Existing directories are refused without overwriting their contents.

## Equipment return (contract v2)

Start the independent equipment API in terminal 1:

```sh
node examples/equipment-return/backend.mjs
```

In terminal 2:

```sh
node workflow/tracefreeze.mjs freeze --contract examples/equipment-return/tracefreeze.json --base-url http://127.0.0.1:8092 --output artifacts/return-freeze
node workflow/tracefreeze.mjs replay --contract artifacts/return-freeze/contract.json --base-url http://127.0.0.1:8092 --output artifacts/return-replay
```

V2 uses the same exact JSON field schema and runner as v1. Its only approved routes are `GET /return-equipment`, `POST /v2/returns`, and `GET /v2/return-receipts/{id}`. Version 1 still permits only the original library routes; neither version may mix routes from the other. The equipment request field is `returnNote`; the response maps are:

| Runner field | Equipment response field | Expected value |
| --- | --- | --- |
| ID | `returnReceipt.code` | Fresh `RET-...` ID, equal to DOM and lookup |
| Text | `returnReceipt.note` | Submitted contract text |
| Status | `returnReceipt.status` | `accepted` |
| Device | `inspection.depot` | `depot-4` |
| Category | `inspection.condition` | `reusable` |

The backend stores each new return in memory until it stops. Both examples use fixed business labels; text is preserved rather than interpreted by AI. See the [source quickstart](tracefreeze-portable.md#second-flow-equipment-return-contract-v2) for a wrong-business-result check against a copied API that stores `depot-5` while the frozen contract still expects `depot-4`.

The version 1 contract contains exactly `version`, `page_path`, `web`, `backend`, `text`, and `expected`. The inline Web/API field maps use the existing external runner format. `expected` specifies the reservation status, branch (`device`) and space type (`category`). The created response must preserve `text`; its ID must equal the visible DOM ID and become the lookup path variable. The lookup must return the complete same mapped record with the explicit expected status and labels. The JSON report retains both bound IDs and the runner/browser request audit.

All versions are intentionally limited to `http://127.0.0.1:PORT`. V1 permits `GET /reserve`, `POST /v1/reservations`, and `GET /v1/receipts/{id}`; v2 permits only the equipment routes above. These fixed route checks are unchanged. Unknown fields, unsupported versions, external URLs, credentials, file references and invalid paths fail preflight before any browser or API request. Browser HTTP requests outside the contract's exact page/create pair and all WebSockets are aborted and fail the run; service workers are blocked. Node lookup refuses redirects. IDs must be safe single path segments.

## User-configured local flow (contract v3)

V3 uses exactly the same six top-level fields and inline selectors/request/response maps. It replaces only the fixed route tuple with explicitly configured local paths. A third support-intake flow exists only under `tests/fixtures`; no third business route is built into the runner. See the complete copyable [English template](tracefreeze-portable.md#your-own-local-flow-contract-v3) or [中文模板](tracefreeze-portable.zh-CN.md#自己的本地流程契约-v3).

Paths are at most 256 ASCII characters, start with one `/`, and contain nonempty slash-separated segments using only `A-Z`, `a-z`, `0-9`, `.`, `_`, `-`. Exact `.` and `..` segments, trailing slash (except root `/`), repeated slash, percent encoding, whitespace/control characters, backslashes, query/fragment, credentials and absolute URLs are rejected. Page/create may be `/`. Lookup must have exactly one whole `{id}` segment; it can have other safe segments before or after it. No other braces or placeholders are allowed. V3 accepts only a canonical `http://127.0.0.1:PORT` base, optionally with one final `/`, with an explicit valid nondefault port; normalized numeric hosts, leading-zero ports and normalized paths are rejected.

The browser can only GET the selected page and POST the selected create endpoint. Node can only GET the lookup for the newly created safe ID. Page/create/lookup redirects are refused. There is no static asset allowlist: pages requiring separate scripts, CSS, fonts, images, other API calls or browser lookup calls fail. Supply a self-contained page and a direct create API. Login/session/authentication handling, additional endpoints, generic recording, AI exploration/repair and device support are outside this contract. Existing selector, safe dot-field, expected-label, DOM/create/lookup ID, text/status and complete-record checks all still apply. `device` and `category` remain the map's field names; a support service may map them to team/queue labels.

`modelCalls: 0` means this runner has no model-client or model-service call path. The bundled reservation/return APIs and test-only support fixture are deterministic business services, not model inference services. The audit and negative tests verify that attempted browser HTTP/WebSocket requests outside the exact contract never reach a server. It does not attest to the internals of a user-supplied service on the selected loopback port.

**Android not tested.** A passing status covers the declared Web/API contract only. Autonomous natural-language exploration, automatic repair, model exploration, Android and other destinations are deferred.

To verify the positive and injected-fault cases with an installed Chromium:

```sh
node --test tests/tracefreeze-browser.mjs tests/tracefreeze-equipment-browser.mjs tests/tracefreeze-user-contract-browser.mjs
```

This retains the complete v1/v2 browser suites, including mixed version routes and newly stored wrong results. V3 adds a third distinct test-only service, fresh IDs, stored wrong business results, missing/wrong response maps, unsafe IDs, DOM mismatch, redirects, forbidden exact-local HTTP/WebSocket and cross-origin requests, service-worker blocking, malformed paths and origin-normalization rejection. CI runs all three files after its existing Chromium setup and retains reports, screenshots, request audits and wrong stored records with its normal artifacts. No package is published by these commands. The earlier published source preview remains v1-only; v2, v3, and v4 require current source, and this change does not update that preview or create a release.

## A11y, 2D Layout Geometry, and MCP-VCR Trace Gate (contract v4)

Contract v4 (`version: 4`) adds a **100% offline deterministic verifier** (`node workflow/tracefreeze.mjs verify`) using Node.js 22 built-ins only — no Playwright Chromium, no external npm dependencies, zero LLM calls (`modelCalls: 0`, `llmTokensUsed: 0`), zero external network requests (`externalNetworkCalls: 0`), and no flaky pixel diffs. Existing `freeze` and `replay` v1/v2/v3 commands remain unchanged and fully backward-compatible.

Run the bundled synthetic offline fixtures from the repository root:

```sh
# Passing candidate: CSS classes and dynamic IDs changed, MCP trace aligned (exit 0)
node workflow/tracefreeze.mjs verify \
  --contract examples/tracefreeze-v4/contract.json \
  --candidate examples/tracefreeze-v4/candidate-pass.json \
  --trace examples/tracefreeze-v4/trace-pass.jsonl \
  --output artifacts/v4-pass

# Failing candidate: 80% CSS toast overlay occlusion on button[submit] + skipped verify_work_order MCP call (exit 1)
node workflow/tracefreeze.mjs verify \
  --contract examples/tracefreeze-v4/contract.json \
  --candidate examples/tracefreeze-v4/candidate-fail.json \
  --trace examples/tracefreeze-v4/trace-fail.jsonl \
  --output artifacts/v4-fail
```

### Three Deterministic Gates

1. **DOM Accessibility Tree Semantic Diff** (`diffA11yTree`):
   - Compares frozen baseline vs candidate interactive controls (`testId`/`id`, `role`, `name`, `disabled`, `hidden`, `required`, `checked`, `pressed`).
   - Ignores CSS styling fields (`className`, `class`, `style`, `computedStyle`) and framework-generated dynamic IDs (`:r1:`, UUIDs, random hex/numeric suffixes) so benign styling refactors produce zero false positives.
   - Fails deterministically on missing controls (`E_A11Y_MISSING_CONTROL`), role drift (`E_A11Y_ROLE_CHANGED`), broken or empty labels (`E_A11Y_LABEL_CHANGED`), unexpected disabled/hidden regressions (`E_A11Y_DISABLED_REGRESSION`, `E_A11Y_HIDDEN_REGRESSION`), and semantic state drift (`E_A11Y_STATE_CHANGED`).
2. **2D Bounding-Box Layout Geometry Gate** (`checkLayoutGeometry`):
   - Checks every visible interactive control bounding box (`x`, `y`, `width`, `height`, `zIndex`) against viewport `[0, viewport.width] x [0, viewport.height]`, collapsed/zero-area or sub-minimum dimensions (`E_GEOM_COLLAPSED_BOX`, `E_GEOM_MIN_SIZE`), and out-of-bounds overflow (`E_GEOM_OUT_OF_BOUNDS`).
   - Detects higher-`zIndex` overlay and sibling occlusion collisions (`E_GEOM_OVERLAY_OCCLUSION`) using exact 2D rectangle intersection area, `targetCoverageRatio = intersectionArea / targetArea`, and `iou = intersectionArea / unionArea`, failing when `targetCoverageRatio >= maxOcclusionRatio` (default `0.25`). Overlays with `hidden: true`, `pointerEvents: "none"`, or `zIndex <= target.zIndex` do not trigger occlusion failures.
3. **MCP-VCR Tool-Call Trace Alignment** (`parseMcpTrace` & `checkMcpTraceContract`):
   - Natively reads `mcp-vcr` JSONL cassettes (combined frame lines or paired raw JSON-RPC 2.0 request/response lines), `mcp-vcr` single-JSON cassettes (`{ schema_version, frames }`), `{ calls: [...] }`, and inline JSON tool-call arrays.
   - Enforces `requiredTools` (`E_MCP_REQUIRED_TOOL_MISSING`), `orderedSequence` (`E_MCP_ORDER_VIOLATION`), explicit `before` rules (`E_MCP_BEFORE_VIOLATION`), `forbiddenTools` (`E_MCP_FORBIDDEN_TOOL`), and unhandled JSON-RPC/`isError` responses when `allowErrorResponses: false` (`E_MCP_UNHANDLED_ERROR`).

### Redaction, CSP-Hardened Reports, and Exit Codes

- **Redaction**: Automatically scrubs host user paths (`C:\Users\*`, `D:/Users/*`, `/Users/*`, `/home/*`) to `<USER_HOME>` and common secret prefixes (`sk-`, `ghp_`, `github_pat_`, `AKIA`, `AIza`, `xoxb-`, `glpat-`) to `<REDACTED_SECRET>` across `report.json`, `report.html`, and terminal output.
- **Zero-Script HTML Report**: `--output NEW_DIR` writes `report.json` and a self-contained `report.html` with `Content-Security-Policy: default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'none'; base-uri 'none'; form-action 'none';` and full HTML entity escaping. Existing `--output` directories are refused without overwriting.
- **Deterministic Exit Codes**: `0` = all gates passed; `1` = contract regression detected; `2` = invalid CLI usage, unreadable/malformed input, unsupported contract version, or existing `--output` directory.

To verify the v4 unit and CLI test suite offline:

```sh
node --test tests/tracefreeze-v4.test.mjs
```

**Scope note:** The bundled `examples/tracefreeze-v4/` fixtures and 15-second terminal demo (`docs/assets/tracefreeze-v4-demo.gif`) use deterministic synthetic JSON snapshots and synthetic `mcp-vcr`-compatible JSONL traces. They do not launch a live browser, call an LLM, or test Android devices.

