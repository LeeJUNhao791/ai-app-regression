# TraceFreeze: two explicit Web/API contracts

[Install from a clean source ZIP and reproduce a failing business result](tracefreeze-portable.md) · [中文操作指南](tracefreeze-portable.zh-CN.md)

TraceFreeze executes two explicit Web -> API flows: library reservations (contract v1) and equipment returns (contract v2). You review the JSON contract yourself; freeze validates it with a real Chromium submission and independent API lookup, then saves the contract. Replay performs a new submission and binds its fresh receipt ID to the lookup. It never substitutes recorded successful responses. These are two deterministic business examples, not general recording, AI exploration or an AI quality measurement.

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

Both versions are intentionally limited to `http://127.0.0.1:PORT`. V1 permits `GET /reserve`, `POST /v1/reservations`, and `GET /v1/receipts/{id}`; v2 permits only the equipment routes above. Unknown fields, unsupported versions, external URLs, credentials, file references and alternate/traversal paths fail preflight before any browser or API request. Browser HTTP requests outside the version's exact page/create pair and all WebSockets are aborted and fail the run; service workers are blocked. Node lookup refuses redirects. IDs must be safe single path segments.

`modelCalls: 0` means this runner has no model-client or model-service call path and the allowed browser/API requests only exercise the bundled business API. These are real deterministic reservation/return APIs, not mock model inference services. The audit and negative tests verify that attempted browser model HTTP/WebSocket requests never reach a server. It does not attest to the internals of an arbitrary service substituted on the same loopback port.

**Android not tested.** A passing status covers the declared Web/API contract only. Autonomous natural-language exploration, automatic repair, model exploration, Android and other destinations are deferred.

To verify the positive and injected-fault cases with an installed Chromium:

```sh
node --test tests/tracefreeze-browser.mjs tests/tracefreeze-equipment-browser.mjs
```

This checks both flows: fresh IDs, wrong expected labels, corrupted lookup, redirects, forbidden same-origin/external model HTTP and WebSocket requests, and malformed/unsafe contracts. V2 also checks mixed version routes, prototype field paths, existing-output refusal, and newly stored wrong business results in a copied API. CI runs both files after its existing Chromium setup and retains reports, screenshots, request audits and wrong stored records with its normal artifacts. No package is published by these commands.
