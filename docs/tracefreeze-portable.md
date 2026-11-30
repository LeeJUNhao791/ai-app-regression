# TraceFreeze: run from a clean source directory

[简体中文](tracefreeze-portable.zh-CN.md) · [Contract and limits](tracefreeze.md)

The current source supports library reservations (contract v1), equipment returns (contract v2), and user-configured local routes and field maps (contract v3), through the same CLI. Chromium submits to a real business API; freeze and replay create different IDs. The two bundled examples are deterministic. No model key, Python, Docker, Android SDK or device is needed. Android is not tested. There is no general recording, AI exploration, AI quality measurement or repair. The earlier published source preview contains only the library flow; v2 and v3 require current source. This change does not update that preview or publish a new release.

## Install

Use Node.js 22+ (including npm). Extract the source ZIP into a new directory, open PowerShell there, and run:

```powershell
npm ci --no-audit --no-fund
npx playwright install chromium --only-shell
```

Preview acceptance is Windows with a clean extraction and reused npm/Chromium caches. A fresh-machine installation and Linux preview setup have not been independently accepted.

On Linux, use `npx playwright install chromium --only-shell --with-deps` to install browser system dependencies too. Dependencies and a compatible Playwright Chromium are installed separately; they are not bundled in the source ZIP. A fresh machine needs network access for installation. If this computer already has the locked npm packages and compatible Chromium cached, use `npm ci --offline --no-audit --no-fund` and skip the browser installation. A clean extraction with reused caches is not a fresh-machine/offline installation test. Do not run these commands from an older checkout's `node_modules` directory.

## Freeze, then replay

From the extracted root, start the sample API in terminal 1 and leave it running:

```powershell
node examples/library/backend.mjs
```

Wait for `Library reservation example listening on http://127.0.0.1:8091/reserve`. Terminal 2 must also be in the extracted root:

```powershell
node workflow/tracefreeze.mjs freeze --contract examples/library/tracefreeze.json --base-url http://127.0.0.1:8091 --output artifacts/freeze
if ($LASTEXITCODE -ne 0) { throw 'Freeze failed; inspect artifacts/freeze/report.html' }
node workflow/tracefreeze.mjs replay --contract artifacts/freeze/contract.json --base-url http://127.0.0.1:8091 --output artifacts/replay
if ($LASTEXITCODE -ne 0) { throw 'Replay failed; inspect artifacts/replay/report.html' }
$freeze = Get-Content artifacts/freeze/report.json -Raw | ConvertFrom-Json
$replay = Get-Content artifacts/replay/report.json -Raw | ConvertFrom-Json
if ($freeze.ticketId -eq $replay.ticketId) { throw 'Expected a fresh receipt ID' }
$freeze, $replay | Select-Object status, ticketId, modelCalls, android
```

Both exit with code 0 and report `passed`, `modelCalls: 0`, and `android: not tested`. Each directory contains `report.json`, `report.html` and `web.png`; successful freeze also writes `contract.json`. Replay submits again and independently looks up its new receipt ID; it does not play back a saved response. Open `artifacts/replay/report.html` in a browser to inspect the result. Every output directory must be new: for another run, choose different names rather than overwriting evidence. Stop the API with Ctrl+C when finished.

## Make actual business results wrong

Keep the successful frozen contract unchanged. Stop terminal 1's API with Ctrl+C. In terminal 2, copy the small sample into a new temporary directory and change only that copy's branch result:

```powershell
if (Test-Path artifacts/fault-library) { throw 'Use a new fault-library directory' }
Copy-Item examples/library artifacts/fault-library -Recurse
$backend = Get-Content artifacts/fault-library/backend.mjs -Raw
if (-not $backend.Contains("branchCode: 'branch-2'")) { throw 'Unexpected sample source' }
$backend.Replace("branchCode: 'branch-2'", "branchCode: 'branch-3'") | Set-Content artifacts/fault-library/backend.mjs -Encoding utf8
```

In terminal 1, start the copied API on the same port:

```powershell
node artifacts/fault-library/backend.mjs
```

In terminal 2, replay the original frozen contract:

```powershell
node workflow/tracefreeze.mjs replay --contract artifacts/freeze/contract.json --base-url http://127.0.0.1:8091 --output artifacts/wrong-business
if ($LASTEXITCODE -ne 1) { throw 'Expected the corrupted business result to fail with exit code 1' }
$bad = Get-Content artifacts/wrong-business/report.json -Raw | ConvertFrom-Json
if ($bad.status -ne 'failed') { throw 'Expected failed report' }
$bad.steps | Where-Object status -eq failed | Select-Object name, summary
```

Expect `API lookup and assertions` to fail with `Lookup did not have the expected labels`; the report includes actual `branch-3` versus expected `branch-2`. The copied API really creates and stores the wrong branch in a new reservation, so creation and lookup can agree and the contract still catches the error. This is not an altered expectation or a recorded failure response. `artifacts/wrong-business` retains JSON, HTML and screenshot evidence. Stop the copied API with Ctrl+C. The original `examples/library` and frozen contract remain unchanged.

The broader existing regression suite also checks corrupted lookup responses and blocked destinations:

```powershell
$env:TRACEFREEZE_EVIDENCE_ROOT = 'artifacts/regression'
node --test tests/tracefreeze-browser.mjs tests/tracefreeze-equipment-browser.mjs tests/tracefreeze-user-contract-browser.mjs
```

## Second flow: equipment return (contract v2)

From current source, terminal 1 runs `node examples/equipment-return/backend.mjs` on `http://127.0.0.1:8092/return-equipment`. In terminal 2:

```powershell
node workflow/tracefreeze.mjs freeze --contract examples/equipment-return/tracefreeze.json --base-url http://127.0.0.1:8092 --output artifacts/return-freeze
if ($LASTEXITCODE -ne 0) { throw 'Equipment freeze failed' }
node workflow/tracefreeze.mjs replay --contract artifacts/return-freeze/contract.json --base-url http://127.0.0.1:8092 --output artifacts/return-replay
if ($LASTEXITCODE -ne 0) { throw 'Equipment replay failed' }
$first = Get-Content artifacts/return-freeze/report.json -Raw | ConvertFrom-Json
$next = Get-Content artifacts/return-replay/report.json -Raw | ConvertFrom-Json
if ($first.ticketId -eq $next.ticketId) { throw 'Expected a new return ID' }
$first, $next | Select-Object status, ticketId, modelCalls, android
```

V2 permits only `/return-equipment`, `/v2/returns`, and `/v2/return-receipts/{id}` with the same GET/POST/GET method boundary as v1. `returnNote` maps to `returnReceipt.note`; ID/status map to `returnReceipt.code`/`returnReceipt.status`, and `device`/`category` map to `inspection.depot`/`inspection.condition`. Expected values are `accepted`, `depot-4`, `reusable`. IDs are fresh, and the DOM ID, create ID and lookup ID must agree. These fixed labels are deterministic example behavior, not AI extraction.

To prove a new wrong business result fails, stop terminal 1's API and copy only this example in terminal 2:

```powershell
if (Test-Path artifacts/fault-return) { throw 'Use a new fault-return directory' }
Copy-Item examples/equipment-return artifacts/fault-return -Recurse
$backend = Get-Content artifacts/fault-return/backend.mjs -Raw
if (-not $backend.Contains("depot: 'depot-4'")) { throw 'Unexpected sample source' }
$backend.Replace("depot: 'depot-4'", "depot: 'depot-5'") | Set-Content artifacts/fault-return/backend.mjs -Encoding utf8
```

Start `node artifacts/fault-return/backend.mjs` in terminal 1. Then in terminal 2:

```powershell
node workflow/tracefreeze.mjs replay --contract artifacts/return-freeze/contract.json --base-url http://127.0.0.1:8092 --output artifacts/return-wrong-business
if ($LASTEXITCODE -ne 1) { throw 'Expected wrong depot to fail' }
$bad = Get-Content artifacts/return-wrong-business/report.json -Raw | ConvertFrom-Json
$bad.steps | Where-Object status -eq failed | Select-Object name, summary
```

Creation and independent lookup agree on a newly stored `depot-5` return, but the unchanged contract expects `depot-4`, so `API lookup and assertions` fails with `Lookup did not have the expected labels`. Reports and screenshot remain in the new output directory. Stop the copied API with Ctrl+C. A failed freeze also exits 1 and never writes a frozen contract.

## Your own local flow (contract v3)

Use current source containing `tests/tracefreeze-user-contract-browser.mjs`. You provide and start your own local, self-contained page and business API; changing to a third flow requires editing this JSON only, with no runner code change. The support routes below illustrate the schema and match a test-only fixture; they are not a bundled standalone server. Save this as `support-contract.json` in the project root and adjust paths, selectors, request/response fields, submitted text and expected values to your actual service:

```json
{
  "version": 3,
  "page_path": "/support/intake",
  "web": {
    "input_selector": "#support-message",
    "submit_selector": "#send-request",
    "ticket_id_selector": "#case-number"
  },
  "backend": {
    "create_path": "/support/requests",
    "lookup_path": "/support/records/{id}",
    "request_text_field": "message",
    "completed_status": "triaged",
    "response": {
      "id": "case.number",
      "text": "case.message",
      "status": "case.state",
      "device": "routing.team",
      "category": "routing.queue"
    }
  },
  "text": "Please route the damaged screen request to the display support team.",
  "expected": {
    "status": "triaged",
    "device": "display-team",
    "category": "repair"
  }
}
```

The exact top-level fields remain `version`, `page_path`, `web`, `backend`, `text`, `expected`; unknown/missing fields fail. `device` and `category` are existing runner names mapped here to team/queue. A successful create response must contain all five mapped fields; its ID must be visible in the page, and independent lookup must return the same ID, text, status and labels. Response maps use safe dot-separated fields (no `__proto__`, `prototype`, `constructor` segments). The status must agree with `completed_status`; expected status and labels are identifiers, not arbitrary prose.

Start your own service on an explicit local port, for example 8093. In another terminal, from the project root:

```powershell
node workflow/tracefreeze.mjs freeze --contract support-contract.json --base-url http://127.0.0.1:8093 --output artifacts/support-freeze
if ($LASTEXITCODE -ne 0) { throw 'Support freeze failed' }
node workflow/tracefreeze.mjs replay --contract artifacts/support-freeze/contract.json --base-url http://127.0.0.1:8093 --output artifacts/support-replay
if ($LASTEXITCODE -ne 0) { throw 'Support replay failed' }
$first = Get-Content artifacts/support-freeze/report.json -Raw | ConvertFrom-Json
$next = Get-Content artifacts/support-replay/report.json -Raw | ConvertFrom-Json
if ($first.ticketId -eq $next.ticketId) { throw 'Expected a new support ID' }
$first, $next | Select-Object status, ticketId, bindings, modelCalls, android
```

Each output must be new. Only a passing freeze writes `contract.json`. Replay submits a new record; it never reuses a saved response. Leave the frozen contract unchanged and make your service store an incorrect team (for example `wrong-team`) in its next newly created record: create and lookup may agree, but the run must fail expected-label checks. Failed runs retain reports and any available screenshot.

V3 paths have a strict grammar: at most 256 ASCII characters, one leading `/`, nonempty slash-separated segments containing only letters, digits, `.`, `_`, `-`, with exact `.` and `..` forbidden. Page/create may be root `/`. Lookup has exactly one whole `{id}` segment, optionally followed by more safe segments, with no other braces. Repeated slash, non-root trailing slash, percent encoding, whitespace/control characters, backslash, query, fragment, credentials and absolute URLs fail before requests. The base must be canonical `http://127.0.0.1:PORT` with a valid explicit nondefault port, optionally followed by one `/`; alternate numeric hosts, leading-zero ports, whitespace and normalized paths are refused.

Only browser GET of the exact page, browser POST of the exact create endpoint, and Node GET of lookup using the new safe ID are permitted. All redirects, other HTTP destinations/methods and WebSockets are rejected; service workers are blocked. The page must inline its scripts/styles and must not fetch extra assets, APIs or lookup itself. There is no extra asset allowlist, authentication/session flow, generic recording, AI exploration/repair, or device support. `modelCalls: 0` describes the runner; it does not inspect whether your own server calls a model internally. V1/v2 retain their original fixed-route validation.

The complete browser command above also runs this independent support fixture, checks missing/wrong maps and actual stored wrong results, and preserves request audits and screenshots when `TRACEFREEZE_EVIDENCE_ROOT` is set. This source validation does not update or re-accept the older published ZIP.

## Build and verify a source ZIP

Maintainers can create a local preview from a committed revision without adding a build wrapper. Run from a clean Git checkout; `git archive` includes committed files only, so commit intended changes first. Choose a new output directory:

```powershell
$revision = git rev-parse HEAD
$packageDir = Join-Path (Split-Path (Get-Location) -Parent) "tracefreeze-source-$($revision.Substring(0, 12))"
New-Item -ItemType Directory $packageDir -ErrorAction Stop | Out-Null
$zip = Join-Path $packageDir "tracefreeze-source-$($revision.Substring(0, 12)).zip"
git -c core.autocrlf=false archive --format=zip --prefix=tracefreeze/ --output=$zip $revision
if ($LASTEXITCODE -ne 0) { throw 'Source archive failed' }
"Source revision: $revision" | Set-Content (Join-Path $packageDir 'SOURCE.txt') -Encoding utf8
$hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant()
"$hash  $(Split-Path $zip -Leaf)" | Set-Content (Join-Path $packageDir 'SHA256SUMS.txt') -Encoding ascii
```

The revision in the filename identifies this preview without making a release or tag. Retain the lockfile and `LICENSE`. Tracked source includes the existing Android source and Gradle wrapper, but the TraceFreeze commands do not build or run Android. The ZIP excludes untracked files, `.git`, installed packages, reports, credentials and local configuration because these are not tracked. Review tracked filenames before packaging; do not add secrets or generated output to Git.

For a current archive, verify its file list includes `examples/equipment-return/backend.mjs`, `examples/equipment-return/return.html`, `examples/equipment-return/tracefreeze.json`, `tests/tracefreeze-equipment-browser.mjs`, `tests/tracefreeze-user-contract-browser.mjs`, and `tests/fixtures/support-intake.mjs`. The documented `git archive` includes them once committed; there is no separate source-builder allowlist.

Before extracting a received preview, compare its hash with the separately provided `SHA256SUMS.txt` (a checksum detects a mismatch, not publisher identity):

```powershell
$zip = Get-Item ./tracefreeze-source-*.zip
if (@($zip).Count -ne 1) { throw 'Select one source ZIP' }
$expected = ((Get-Content ./SHA256SUMS.txt -Raw).Trim() -split '\s+')[0]
if ((Get-FileHash $zip.FullName -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) { throw 'ZIP checksum mismatch' }
Expand-Archive -LiteralPath $zip.FullName -DestinationPath ./clean-extract
Set-Location ./clean-extract/tracefreeze
```

Continue with installation and the two-terminal commands above. This preview is source delivery, not a registry package, executable bundle or public release.
