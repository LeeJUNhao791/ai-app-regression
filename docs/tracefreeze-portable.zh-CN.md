# TraceFreeze：从干净源码目录运行

[English](tracefreeze-portable.md) · [契约和限制](tracefreeze.md)

当前源码通过同一套命令支持图书馆预约（契约 v1）、设备归还（契约 v2），以及用户配置本地路径和字段映射（契约 v3）。Chromium 向业务 API 真实提交，冻结和回放会生成不同的 ID。两个内置示例使用确定性业务规则。无需模型密钥、Python、Docker、Android SDK 或设备。本模式 Android 未测，不包含通用录制、AI 探索、AI 效果测量或自动修复。之前已发布的源码预览包只有预约流程；v2 和 v3 需要当前源码。本次修改不更新旧预览包，也不发布新版本。

## 安装

准备 Node.js 22+（包含 npm）。将源码 ZIP 解压到新目录，在解压后的项目根目录打开 PowerShell：

```powershell
npm ci --no-audit --no-fund
npx playwright install chromium --only-shell
```

预览验收范围为 Windows 干净解压目录，复用 npm/Chromium 缓存。全新电脑安装与 Linux 预览环境尚未独立验收。

Linux 请用 `npx playwright install chromium --only-shell --with-deps`，同时安装浏览器系统依赖。源码包不包含 npm 依赖和 Playwright 配套 Chromium，它们需要单独安装。全新电脑首次安装需要联网。如果当前电脑已经缓存锁定版本的 npm 包和配套 Chromium，可以改用 `npm ci --offline --no-audit --no-fund`，并跳过浏览器安装。复用缓存的干净目录验证不等于全新电脑离线安装验证。请在解压后的项目根目录操作。

## 冻结，再回放

终端 1 在解压后的根目录启动示例 API，并保持运行：

```powershell
node examples/library/backend.mjs
```

等待出现 `Library reservation example listening on http://127.0.0.1:8091/reserve`。终端 2 也进入同一个解压后的根目录：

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

两条命令都应以退出码 0 结束，报告显示 `passed`、`modelCalls: 0`、`android: not tested`。每个输出目录包含 `report.json`、`report.html`、`web.png`；成功冻结还会保存 `contract.json`。回放会重新提交预约并独立查询新 ID，不会复用保存的成功响应。用浏览器打开 `artifacts/replay/report.html` 查看结果。每次必须使用新的输出目录，重新运行时换目录名，保留已有证据。结束后在终端 1 按 Ctrl+C 停止 API。

## 让实际业务结果出错

保留成功冻结的契约不变。在终端 1 按 Ctrl+C 停止原 API。终端 2 把小型示例复制到新的临时目录，只修改副本返回的分馆：

```powershell
if (Test-Path artifacts/fault-library) { throw 'Use a new fault-library directory' }
Copy-Item examples/library artifacts/fault-library -Recurse
$backend = Get-Content artifacts/fault-library/backend.mjs -Raw
if (-not $backend.Contains("branchCode: 'branch-2'")) { throw 'Unexpected sample source' }
$backend.Replace("branchCode: 'branch-2'", "branchCode: 'branch-3'") | Set-Content artifacts/fault-library/backend.mjs -Encoding utf8
```

终端 1 在同一个端口启动副本：

```powershell
node artifacts/fault-library/backend.mjs
```

终端 2 用原始冻结契约回放：

```powershell
node workflow/tracefreeze.mjs replay --contract artifacts/freeze/contract.json --base-url http://127.0.0.1:8091 --output artifacts/wrong-business
if ($LASTEXITCODE -ne 1) { throw 'Expected the corrupted business result to fail with exit code 1' }
$bad = Get-Content artifacts/wrong-business/report.json -Raw | ConvertFrom-Json
if ($bad.status -ne 'failed') { throw 'Expected failed report' }
$bad.steps | Where-Object status -eq failed | Select-Object name, summary
```

预期 `API lookup and assertions` 失败，原因包含 `Lookup did not have the expected labels`；报告显示实际 `branch-3` 与预期 `branch-2`。副本 API 真的创建并保存了错误分馆的新预约，即使创建和查询结果一致，契约仍能发现错误。这不是修改预期值，也不是播放录制的失败响应。`artifacts/wrong-business` 保留 JSON、HTML 和截图。最后在终端 1 按 Ctrl+C 停止副本 API；原始 `examples/library` 和冻结契约未修改。

已有完整回归还覆盖查询结果损坏和禁止的网络目的地：

```powershell
$env:TRACEFREEZE_EVIDENCE_ROOT = 'artifacts/regression'
node --test tests/tracefreeze-browser.mjs tests/tracefreeze-equipment-browser.mjs tests/tracefreeze-user-contract-browser.mjs
```

## 第二条流程：设备归还（契约 v2）

在当前源码根目录，终端 1 执行 `node examples/equipment-return/backend.mjs`，地址为 `http://127.0.0.1:8092/return-equipment`。终端 2 执行：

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

V2 只允许 `/return-equipment`、`/v2/returns`、`/v2/return-receipts/{id}`，方法依次为 GET、POST、GET。请求字段 `returnNote` 对应响应 `returnReceipt.note`；ID、状态分别对应 `returnReceipt.code`、`returnReceipt.status`；沿用的 `device`、`category` 字段分别映射为 `inspection.depot`、`inspection.condition`。预期状态、仓库、处理类别依次为 `accepted`、`depot-4`、`reusable`。页面、创建响应、独立查询的 ID 必须一致，回放会产生新 ID。固定业务标签来自确定性示例规则，不是 AI 提取。

验证真实错误业务结果：停止终端 1 的 API，在终端 2 只复制设备归还示例：

```powershell
if (Test-Path artifacts/fault-return) { throw 'Use a new fault-return directory' }
Copy-Item examples/equipment-return artifacts/fault-return -Recurse
$backend = Get-Content artifacts/fault-return/backend.mjs -Raw
if (-not $backend.Contains("depot: 'depot-4'")) { throw 'Unexpected sample source' }
$backend.Replace("depot: 'depot-4'", "depot: 'depot-5'") | Set-Content artifacts/fault-return/backend.mjs -Encoding utf8
```

终端 1 执行 `node artifacts/fault-return/backend.mjs`。终端 2 用原冻结契约回放：

```powershell
node workflow/tracefreeze.mjs replay --contract artifacts/return-freeze/contract.json --base-url http://127.0.0.1:8092 --output artifacts/return-wrong-business
if ($LASTEXITCODE -ne 1) { throw 'Expected wrong depot to fail' }
$bad = Get-Content artifacts/return-wrong-business/report.json -Raw | ConvertFrom-Json
$bad.steps | Where-Object status -eq failed | Select-Object name, summary
```

副本 API 实际创建并存储新的 `depot-5` 归还记录，创建与查询一致，但原契约仍要求 `depot-4`，因此 `API lookup and assertions` 以 `Lookup did not have the expected labels` 失败。新输出目录保留报告和截图。最后按 Ctrl+C 停止副本 API。失败的冻结同样退出 1，并且不会保存 `contract.json`。

## 自己的本地流程（契约 v3）

使用包含 `tests/tracefreeze-user-contract-browser.mjs` 的当前源码。你自己提供并启动本地页面和业务 API；接第三条流程只需修改 JSON，无需修改 runner 代码。下方路径对应测试专用的工单受理服务，用于说明字段，并非内置的独立启动服务。将模板保存为项目根目录的 `support-contract.json`，再按自己的真实服务修改路径、选择器、请求/响应字段、提交文本和预期值：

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

顶层字段仍严格为 `version`、`page_path`、`web`、`backend`、`text`、`expected`，未知或缺失字段会失败。`device`、`category` 沿用已有 runner 字段名，此处分别映射到团队、队列。创建响应必须包含全部五个映射字段；ID 必须显示在页面中，独立查询必须返回一致的 ID、文本、状态和标签。响应映射为安全的点分字段路径，禁止 `__proto__`、`prototype`、`constructor` 段。预期状态须与 `completed_status` 一致；状态和标签是标识符，不能填写任意长句。

先自行启动服务，例如监听 8093 端口。另一个终端进入项目根目录：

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

每次使用新输出目录；只有成功冻结才保存 `contract.json`。回放会新建记录，不会复用保存的响应。保持冻结契约不变，让自己的服务在下一条新记录中实际保存错误团队，例如 `wrong-team`：即使创建、查询结果一致，运行也必须因标签不符而失败。失败报告与可获取的截图会保留。

V3 路径最多 256 个 ASCII 字符，只能以一个 `/` 开头，各段非空，仅允许字母、数字、`.`、`_`、`-`，禁止整段 `.` 或 `..`。页面和创建路径可为根路径 `/`；查询路径必须包含且只包含一个完整的 `{id}` 段，后面可以跟其他安全路径段，禁止其他大括号。重复斜杠、非根路径末尾斜杠、百分号编码、空白/控制字符、反斜杠、查询参数、片段、凭据和绝对 URL 都在请求前拒绝。基础地址必须为规范形式 `http://127.0.0.1:PORT`，显式指定合法且非默认的端口，末尾可有一个 `/`；其他数字主机写法、端口前导零、空白或经过规范化才变安全的路径都拒绝。

浏览器只允许 GET 指定页面和 POST 指定创建接口，Node 只允许 GET 使用新安全 ID 的查询地址。所有重定向、额外 HTTP 地址/方法和 WebSocket 都拒绝，service worker 被禁用。页面需内联脚本和样式，不能额外加载资源、访问其他 API 或自行查询详情。不支持额外资源白名单、登录/会话处理、通用录制、AI 探索/修复或设备。`modelCalls: 0` 只说明 runner 自身，不检查你自己的服务是否在内部调用模型。V1/v2 保持原有固定路径校验。

前面的完整浏览器测试命令也运行独立的工单测试服务，覆盖缺失/错误映射、实际新存储的错误业务结果；设置 `TRACEFREEZE_EVIDENCE_ROOT` 后保留请求审计和截图。当前源码验证不代表旧发布 ZIP 已更新或重新验收。

## 构建并核验源码 ZIP

维护者可直接从已提交版本制作本地预览包，无需新增打包程序。在干净 Git 工作目录执行；`git archive` 只包含已提交文件，因此先提交要交付的修改。输出目录必须是新的：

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

文件名用提交版本标识预览包，不创建正式发布或标签。保留锁文件和 `LICENSE`。已跟踪的源码中包含原有 Android 源码和 Gradle wrapper，但 TraceFreeze 命令不会编译或运行 Android。ZIP 不包含未跟踪文件、`.git`、依赖安装目录、报告、凭据和本地配置，因为这些内容没有纳入版本控制。打包前核对 Git 跟踪文件列表，不要把密钥或生成结果加入 Git。

当前源码包的文件列表应包含 `examples/equipment-return/backend.mjs`、`examples/equipment-return/return.html`、`examples/equipment-return/tracefreeze.json`、`tests/tracefreeze-equipment-browser.mjs`、`tests/tracefreeze-user-contract-browser.mjs`、`tests/fixtures/support-intake.mjs`。这些文件提交后，前述 `git archive` 会自动纳入；没有另一份打包白名单。

收到预览包后，先用单独提供的 `SHA256SUMS.txt` 核对摘要，再解压（摘要能检测文件不一致，不能证明发布者身份）：

```powershell
$zip = Get-Item ./tracefreeze-source-*.zip
if (@($zip).Count -ne 1) { throw 'Select one source ZIP' }
$expected = ((Get-Content ./SHA256SUMS.txt -Raw).Trim() -split '\s+')[0]
if ((Get-FileHash $zip.FullName -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) { throw 'ZIP checksum mismatch' }
Expand-Archive -LiteralPath $zip.FullName -DestinationPath ./clean-extract
Set-Location ./clean-extract/tracefreeze
```

随后执行前面的安装和双终端命令。这是源码交付预览，不是注册表安装包、独立可执行程序或公开发布。
