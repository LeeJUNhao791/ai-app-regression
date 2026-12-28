# AI App Regression

[![CI](https://github.com/LeeJUNhao791/ai-app-regression/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/LeeJUNhao791/ai-app-regression/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/LeeJUNhao791/ai-app-regression)](https://github.com/LeeJUNhao791/ai-app-regression/releases/latest)
[![License](https://img.shields.io/github/license/LeeJUNhao791/ai-app-regression)](LICENSE)

[English](README.md)

用同一张维修工单验证真实浏览器、后端 API、Linux 模型服务和 Android 真机。一条命令生成 HTML 报告，记录工单 ID、标注样例和各项检查的证据。

[外部 Web、API 和 Android 验收报告](https://leejunhao791.github.io/ai-app-regression/external-android/) · [四端模型示例报告](https://leejunhao791.github.io/ai-app-regression/) · [快速开始](#快速开始) · [上手教程](docs/getting-started.zh-CN.md)

在本机用 Chromium 提交图书馆场地预约。测试脚本根据页面显示的回执编号独立查询 API，核对预约状态、分馆和场地类型。[运行图书馆场地预约示例](docs/getting-started.zh-CN.md#图书馆场地预约示例)。

TraceFreeze 支持图书馆预约（契约 v1）、设备归还（契约 v2）、用户配置本地 Web/API 路径和字段映射（契约 v3）、100% 离线确定性的 **无障碍树语义 Diff、2D 布局几何门禁与 MCP-VCR 工具调用轨迹对齐** 验证器（**契约 v4**）、零 Appium、零 LLM 的 **TraceFreeze Mobile** 离线 Android/uni-app 门禁（**契约 v5**）、严格只读零依赖的 **`insets-gate`**（`workflow/insets-gate.mjs`）**Android 16（API 36）强制 Edge-to-Edge 与 `uni-app` 构建前静态门禁**（可直接导出 TraceFreeze Mobile v5 契约种子），以及全新的 **`a11y-privacy-gate`**（`workflow/a11y-privacy-gate.mjs`）**Android 与 `uni-app` 移动端 AI Agent 无障碍树 PII 隐私与防泄漏门禁**（支持保布局 `--scrub-dump` 脱敏，全部仅依赖 Node.js 22 内置模块）。所有上述模式均不调用模型。静态扫描（`a11y-privacy-gate`、`insets-gate`）和离线 `uiautomator` XML + `logcat` + `mcp-vcr` 校验无需连接真机；真机执行仍需连接 Android 手机或模拟器。详见 [契约和限制](docs/tracefreeze.md)、[a11y-privacy-gate 文档](docs/a11y-privacy-gate.md)、[insets-gate 文档](docs/insets-gate.md)、[TraceFreeze Mobile v5 文档](docs/tracefreeze-android.md) 和[配置自己的本地流程](docs/tracefreeze-portable.zh-CN.md#自己的本地流程契约-v3)。

**无需模型密钥即可开始：**`a11y-privacy-gate`、`insets-gate`、TraceFreeze Mobile v5 与契约 v4 仅需 Node.js 22+ 即可离线运行（无需 Appium、Playwright、Python、Docker 或真机）；如需运行 v1–v3 浏览器契约，参见[从源码 ZIP 安装 TraceFreeze、冻结回放并复现错误业务结果](docs/tracefreeze-portable.zh-CN.md)。

## `a11y-privacy-gate`（v0.7.0）：15 秒离线 Android 与 `uni-app` 无障碍树 PII 隐私门禁演示（合成样例）

![a11y-privacy-gate 离线合成 Android、Jetpack Compose 与 uni-app 结账样例终端输出渲染：展示通过的 hardened-checkout 与失败的 leaky-checkout 检出 AP101-AP102、AP201-AP202、AP301 MCP 轨迹泄漏，以及保布局脱敏 XML 往返复检通过](docs/assets/a11y-privacy-gate-demo.gif)

`a11y-privacy-gate`（`workflow/a11y-privacy-gate.mjs`）100% 离线确定性执行，对输入严格只读，零新增 npm 依赖、零 Appium、零 LLM 调用（`modelCalls: 0`）、零网络请求，在移动 AI Agent 读取无障碍树与调用 MCP 工具的链路中设立三道隐私门禁：

- **`AP1xx`（构建前源码静态扫描，`--project`）**：拦截缺少 `FLAG_SECURE` / 截屏保护（`WindowManager.LayoutParams.FLAG_SECURE`、`uni.setVisualEffectOnCapture`）的敏感 Android Activity、Compose 页面与 `uni-app` Vue 页面（`AP101`）；拦截 `password`/`pin`/`otp`/`cvv`/`card`/`idNumber`/`ssn` 等敏感输入框缺失掩码（`textPassword`/`numberPassword`/`PasswordVisualTransformation`/`password="true"`）或缺失无障碍隐藏语义（`importantForAccessibility="no"`/`invisibleToUser`/`semantics { password() }`/`aria-hidden="true"`），以及将敏感 PII 变量直接拼入 `contentDescription`/`aria-label`（`AP102`）。
- **`AP2xx`（运行时 `uiautomator` XML 无障碍树门禁，`--dump`）**：采用纯 JS 安全 XML 解析器（严格拒绝 `<!DOCTYPE`/`<!ENTITY`/XXE/DTD），拦截 `text` 或 `content-desc` 中明文暴露的邮箱、手机号、证件号（SSN / 中国 18 位身份证）、通过 **Luhn 校验**的银行卡号 PAN 及 JWT/Bearer/`sk-*`/`ghp_*`/`AKIA*` 令牌（`AP201`），以及敏感输入节点 `password="false"`（或省略）却暴露未掩码文本（`AP202`）。
- **`AP3xx`（MCP-VCR 轨迹 PII 外泄交叉核验，`--trace`）**：核验无障碍树中检出的明文 PII / 未掩码密文是否被原样（含卡号去横杠归一化）泄漏到出站 MCP 工具参数、提示词或响应中（`AP301`）。

加上仅新建参数 `--scrub-dump <new.xml>` 可生成**保布局、结构完全一致**的脱敏 `uiautomator` XML（明文 PII 与未掩码敏感文本确定性替换为 `<REDACTED_PII>`，保留全部 `bounds`/`resource-id`/`class`/`clickable` 属性），脱敏后既可通过 `a11y-privacy-gate verify` 复检（退出码 `0`），也可直接交给 TraceFreeze Mobile v5 做布局回归。所有报告（`report.json`、`report.md` 及无脚本 CSP 加固 `script-src 'none'` + 内嵌纯 SVG 屏幕几何隐私热力图的 `report.html`）与终端输出均 100% 脱敏（`<USER_HOME>`、`<REDACTED_PII>`、`<REDACTED_SECRET>`），绝不回显原始 PII 或密钥。

```sh
node workflow/a11y-privacy-gate.mjs verify --project examples/a11y-privacy/hardened-checkout --dump examples/a11y-privacy/hardened-checkout/dump-hardened.xml --trace examples/a11y-privacy/hardened-checkout/trace-hardened.jsonl --output artifacts/ap-pass
node workflow/a11y-privacy-gate.mjs verify --project examples/a11y-privacy/leaky-checkout --dump examples/a11y-privacy/leaky-checkout/dump-leaky.xml --trace examples/a11y-privacy/leaky-checkout/trace-leaky.jsonl --output artifacts/ap-fail --scrub-dump artifacts/ap-scrubbed.xml
node workflow/a11y-privacy-gate.mjs verify --dump artifacts/ap-scrubbed.xml
```

*如实说明：* 上方 15 秒 GIF 是基于内置离线合成样例（`examples/a11y-privacy/`，仅含合成 `.invalid` 邮箱、Luhn 测试卡号 `4111-1111-1111-1111` 与合成令牌）实际本地执行 CLI 输出渲染的终端回放图（非桌面录屏），不涉及真实 Android 设备、模拟器、Appium 或在线大模型。[完整文档](docs/a11y-privacy-gate.md) · [完整原始 CLI 输出](docs/assets/a11y-privacy-gate-demo-transcript.txt) · [来源与 SHA-256](docs/assets/media-manifest.json)。

## 离线零依赖门禁能力一览

| 模块 | 版本 | 核心场景 | 关键能力 | 文档 |
| --- | --- | --- | --- | --- |
| **`a11y-privacy-gate`** | `v0.7.0` | Android / Compose / `uni-app` 隐私防泄漏 | `AP101`–`AP102` 静态检查、`AP201`–`AP202` XML PII/掩码检查、`AP301` MCP 轨迹外泄核验、保布局 `--scrub-dump`、纯 SVG 隐私热力图 | [docs/a11y-privacy-gate.md](docs/a11y-privacy-gate.md) |
| **`insets-gate`** | `v0.6.0` | Android 16 (API 36) & `uni-app` 构建前门禁 | `IG1xx`–`IG3xx` Edge-to-Edge/刘海屏/Compose/uni-app 静态门禁 + `--emit-contract` 无缝生成 v5 契约 | [docs/insets-gate.md](docs/insets-gate.md) |
| **TraceFreeze Mobile v5** | `v0.5.0` | 离线 Android & `uni-app` 运行时门禁 | `TF-AND-1xx`–`3xx` 无障碍树语义、安全区/IME 遮挡、48dp 触控、16 KB 对齐/ANR 日志与 MCP 对齐 | [docs/tracefreeze-android.md](docs/tracefreeze-android.md) |
| **TraceFreeze Contract v4** | `v0.4.0` | 离线 Web 无障碍与布局几何门禁 | DOM 无障碍树语义 Diff、2D 边界框遮挡覆盖率/IoU、MCP-VCR 工具轨迹对齐 | [docs/tracefreeze.md](docs/tracefreeze.md) |

## `insets-gate`（v0.6.0）：15 秒离线 Android 16 与 `uni-app` 构建前静态门禁演示（合成样例）

![insets-gate 离线合成 Android 16 API 36 与 uni-app 样例终端输出渲染：展示通过的 compliant-app 与失败的 broken-app 检出 IG101-IG103、IG201-IG203、IG301 并生成经校验的 TraceFreeze Mobile v5 契约种子](docs/assets/insets-gate-demo.gif)

`insets-gate`（`workflow/insets-gate.mjs`）100% 离线、严格只读、零新增 npm 依赖、零 LLM 调用（`modelCalls: 0`）、零网络请求，在编译 APK 之前即可拦截三类高频回归：**`IG1xx`**（Android 16 API 36 已失效/被忽略的 `windowOptOutEdgeToEdgeEnforcement="true"` 死开关、缺少现代 IME insets 的 `adjustResize` 及废弃 `SYSTEM_UI_FLAG_LAYOUT_*`、`fitsSystemWindows="false"` 与启动 Activity 缺失 `enableEdgeToEdge()`）、**`IG2xx`**（XML 顶部 `Toolbar`/底部 CTA 缺 insets 处理、Jetpack Compose `Scaffold` 忽略 `PaddingValues` 及未做 insets 适配的全屏 `Box`/`Column`、`uni-app`/`uni-app x` 自定义导航栏页面缺少 `statusBarHeight`/`safeAreaInsets`/`env(safe-area-inset-*)`），以及 **`IG3xx`**（`targetSdk >= 35` 下 `windowLayoutInDisplayCutoutMode` 设为 `never`/`default`）。加上 `--emit-contract <new-json-path>` 可直接生成通过校验的 **TraceFreeze Mobile v5** 契约 JSON，无缝衔接 `workflow/tracefreeze-android.mjs verify` 做运行时安全区/输入法/48dp 验收。支持 `--format text|json|markdown|html`、仅新建 `--output`（输出无脚本 CSP 加固的 `report.html` 含内嵌纯 SVG 摘要图）、符号链接逃逸防护以及 `<USER_HOME>`/密钥自动脱敏。

```sh
node workflow/insets-gate.mjs scan examples/insets-gate/compliant-app --output artifacts/ig-pass
node workflow/insets-gate.mjs scan examples/insets-gate/broken-app --output artifacts/ig-fail --emit-contract artifacts/ig-fail-contract-v5.json
```

*如实说明：* 上方 15 秒 GIF 是基于内置合成样例（`examples/insets-gate/`）实际本地执行 CLI 输出渲染的终端回放图（非桌面录屏），不涉及 Gradle 编译、真实 Android 设备、模拟器或在线大模型。[完整文档](docs/insets-gate.md) · [完整原始 CLI 输出](docs/assets/insets-gate-demo-transcript.txt) · [来源与 SHA-256](docs/assets/media-manifest.json)。

## TraceFreeze Mobile v5：15 秒离线 Android 门禁演示（合成样例）

![TraceFreeze Mobile v5 离线合成 Android 15 样例终端输出渲染：展示通过的 uni-app 动态前缀/时间戳归一化与 16 KB 日志，以及失败的 50% 导航栏 / 100% 输入法遮挡 btn_submit、36.57dp 小图标、dlopen failed 16 KB 对齐故障及遗漏 MCP 核验调用](docs/assets/tracefreeze-android-demo.gif)

TraceFreeze Mobile（`workflow/tracefreeze-android.mjs`）100% 离线确定性运行，零 Appium、零 LLM 调用（`modelCalls: 0`）、零新增 npm 依赖、零网络访问，一条命令执行三组规则及可选 MCP-VCR 对齐：**`TF-AND-1xx`**（纯 JS 安全 XML 解析器，拦截 `<!DOCTYPE`/`<!ENTITY`/XXE 并做动态前缀/索引/时间戳归一化与语义校验）、**`TF-AND-2xx`**（Android 15+ Edge-to-Edge `safeArea` insets、软键盘 `imeBounds`、浮层精确遮挡率/IoU 及 `48dp` 最小触控区域校验）、**`TF-AND-3xx`**（`dlopen failed`、`UnsatisfiedLinkError`、16 KB / ELF `LOAD segment` 对齐故障、`SIGSEGV`/墓碑、`ANR`、`FATAL EXCEPTION` 与 `Skipped <N> frames!` 卡顿检测）以及可选 `--trace <mcp-vcr.jsonl>`。输出仅新建（拒绝已存在目录）`report.json`、`report.md` 及无脚本 CSP 加固的 `report.html`（`script-src 'none'`，内嵌纯 SVG 几何叠层图），并自动脱敏宿主路径与常见密钥前缀。

```sh
node workflow/tracefreeze-android.mjs verify --contract examples/tracefreeze-android/contract.json --dump examples/tracefreeze-android/dump-pass.xml --logcat examples/tracefreeze-android/logcat-pass.txt --trace examples/tracefreeze-android/trace-pass.jsonl --output artifacts/android-pass
node workflow/tracefreeze-android.mjs verify --contract examples/tracefreeze-android/contract.json --dump examples/tracefreeze-android/dump-fail.xml --logcat examples/tracefreeze-android/logcat-fail.txt --trace examples/tracefreeze-android/trace-fail.jsonl --output artifacts/android-fail
```

*如实说明：* 上方 15 秒 GIF 是基于内置合成样例（`examples/tracefreeze-android/`）实际本地执行 CLI 输出渲染的终端回放图（非桌面录屏），不涉及真实 Android 设备、模拟器、Appium 或在线大模型。[完整文档](docs/tracefreeze-android.md) · [完整原始 CLI 输出](docs/assets/tracefreeze-android-demo-transcript.txt) · [来源与 SHA-256](docs/assets/media-manifest.json)。

## TraceFreeze 契约 v4：15 秒离线门禁演示（合成样例）

![TraceFreeze 契约 v4 离线合成样例终端输出渲染：展示通过的样式与动态 ID 重构，以及失败的 80% CSS 浮层遮挡 button[submit] 和遗漏 MCP 核验工具调用](docs/assets/tracefreeze-v4-demo.gif)

契约 v4 100% 离线确定性执行，零额外 npm 依赖、零 LLM 调用（`modelCalls: 0`）、零外部网络请求、无易碎像素比对，一次命令检查三道门禁：**DOM 无障碍树语义 Diff**（忽略 CSS 样式与动态 ID）、**2D 边界框布局几何门禁**（视口越界、零面积/过小控件、高 `zIndex` 浮层遮挡精确覆盖率与 IoU）以及 **MCP-VCR 工具调用轨迹对齐**（原生读取 `mcp-vcr` JSONL/JSON 录制文件，校验必选工具、顺序/先后约束、禁用工具和未处理错误）。报告自动脱敏宿主路径（`<USER_HOME>`）与常见密钥前缀，并生成无脚本 CSP 加固的 HTML 报告（`script-src 'none'`）。

```sh
node workflow/tracefreeze.mjs verify --contract examples/tracefreeze-v4/contract.json --candidate examples/tracefreeze-v4/candidate-pass.json --trace examples/tracefreeze-v4/trace-pass.jsonl --output artifacts/v4-pass
node workflow/tracefreeze.mjs verify --contract examples/tracefreeze-v4/contract.json --candidate examples/tracefreeze-v4/candidate-fail.json --trace examples/tracefreeze-v4/trace-fail.jsonl --output artifacts/v4-fail
```

*如实说明：* 上方 15 秒 GIF 是基于内置合成样例（`examples/tracefreeze-v4/`）实际本地执行 CLI 输出渲染的终端回放图（非桌面录屏），不涉及真实浏览器、在线大模型或 Android 真机。[完整原始 CLI 输出](docs/assets/tracefreeze-v4-demo-transcript.txt) · [来源与 SHA-256](docs/assets/media-manifest.json)。

## TraceFreeze v1–v3：15 秒浏览器演示

![Windows 实际录屏：TraceFreeze 冻结和回放内置 Web/API 预约，生成不同回执 ID](docs/assets/tracefreeze-demo.gif)

Chromium 按人工编写的固定契约向真实的本地示例 API 提交预约。冻结和回放分别创建新回执，内置执行器显示 `modelCalls: 0`。本模式不包含自主探索或自动修复，也没有 Android 验收结论。

**从这里开始：**[Windows 源码 ZIP 上手，包括错误业务结果检查](docs/tracefreeze-portable.zh-CN.md)。预览已在干净解压目录中复用缓存依赖和 Chromium 验证；全新电脑安装、Linux 预览环境尚未独立验收。[录屏来源与 SHA-256](docs/assets/media-manifest.json)。

![四端工单流程。Chromium 通过后端 API 提交和查询工单，后端调用 Linux 模型服务，Android 按 ID 查询同一张工单。](docs/assets/work-order-flow.svg)

演示提交「三号泵启动后异响」。Web、独立 API 查询和 Android 应用按 ID 核对同一张已完成的工单，预期识别结果为 `pump-3 / noise`。

## 快速开始

使用 Node.js 22+ 和 Python 3.10+。Windows 和 macOS 上需要启动 Docker 的 Linux 容器环境来运行模型服务。Linux 上会直接启动模型服务。在项目根目录运行以下命令，使用固定模型响应完成演示。

```sh
npm ci
npx playwright install chromium --only-shell
node workflow/run.mjs --android off
```

Linux 上请将浏览器安装步骤替换为 `npx playwright install chromium --only-shell --with-deps`，同时安装系统依赖。

终端和 `artifacts/run-…/report.html` 都会显示 **Basic demo passed. Android skipped by request (--android off).**，即基础演示通过、Android 按选项跳过。由于本次未包含 Android，工作流标记为 **partial**。[上手教程](docs/getting-started.zh-CN.md)提供只接真机、只接真实模型、两者都接三种跑法。

## 报告示例

![固定响应的 HTML 报告。基础演示通过，Android 按选项跳过，准确性 4/4、鲁棒性 12/12。](docs/assets/basic-demo-report.png)

## 使用自己的样例

先运行这份[可编辑的 JSON 模板](fixtures/custom-tickets.example.json)。

```sh
node workflow/run.mjs --fixtures fixtures/custom-tickets.example.json --android off
```

复制模板，修改工单文本和预期结果。报告逐条显示预期值、实测值、耗时和判定。详见[样例格式与校验](docs/getting-started.zh-CN.md#使用自己的样例)。

只跑样例的模型评测时，使用以下命令。

```sh
node workflow/run.mjs --model-only --fixtures fixtures/custom-tickets.example.json
```

真实模型与 CI 的用法见[独立模型评测](docs/getting-started.zh-CN.md#独立模型评测)。

用 `--profile` 可自定义系统提示词、设备 ID 格式和允许的类别。[风机示例](docs/getting-started.zh-CN.md#领域配置)演示了 `fan-1 / vibration`。

用 `--backend-url` 和 `--backend-map` 可验收自己的工单 API。[外部后端示例](docs/getting-started.zh-CN.md#外部后端)演示如何映射不同的接口和字段，并在创建后按 ID 查询同一张工单。

再加 `--web-url` 和 `--web-map`，即可由浏览器提交自己的表单，再通过 API 核对页面显示的工单。[外部 Web 示例](docs/getting-started.zh-CN.md#外部-web)

加上 `--android-map` 后，可以指定应用 APK 和测试 APK，在真机上查询同一张工单。[外部 Android 示例](docs/getting-started.zh-CN.md#外部-android)

## 报告验证了什么

- **Web 和 API。** Playwright 在 Chromium 中提交表单。测试脚本独立查询已完成的工单，并核对 ID、状态和数据。
- **Android。** 仪器化测试在真机应用中输入工单 ID，核对屏幕上显示的字段。
- **模型。** 4 条原始样例检查字段是否与标注完全一致。12 条变体覆盖改写、字段顺序调整、信息缺失和故意引入的拼写错误。原始样例和对应变体都匹配标注时，该变体才算通过。报告逐条记录毫秒耗时，失败时列出超时、JSON 无效或字段与标注不符等原因。固定响应的分数用于验证测试流程，真实模型的分数对应本次标注样例。

想查看失败报告，可以注入一个错误的设备 ID。

```sh
node workflow/run.mjs --fault wrong-device --android off
```

Web 和 API 可能返回相同的错误结果。模型检查会标记失败，并展示预期值和实际值。也可以查看教程里的[模型超时示例](docs/getting-started.zh-CN.md#模型超时示例)。

## 开发验证

```sh
npm test
python -B -m unittest discover -s tests -p 'test_*.py' -v
```

CI 在 Chromium 和 Linux 模型服务上运行正常场景与故障场景，并编译 Android 应用 APK 和仪器化测试 APK。真机验收需要连接手机。[GitHub Actions](https://github.com/LeeJUNhao791/ai-app-regression/actions)

v0.1 在运行 Android 11（API 30）的 Pixel 4 XL 上通过真机验收，同时使用 Chromium、Python 后端和运行在 Linux 容器中的固定响应模型服务。4 条原始样例和 12 条鲁棒性变体全部通过。

v0.1.1 的真实模型验收使用 Linux 容器中的 `qwen3.6-flash` 和运行 Android 11（API 30，`arm64-v8a`）的 Pixel 4 XL。Chromium 创建了工单 `e96fb437-30da-430f-a239-deb49891ddb6`。独立 API 查询和 Android 仪器化测试核对了相同的工单 ID 和字段（`pump-3`、`noise`、`completed`）。

这次真实模型验收通过了 4/4 条原始样例和 11/12 条鲁棒性变体。完整运行中，`pump-noise.2` 在 30.03 秒时超时。用相同配置单独复测后，模型在 2.88 秒内返回了预期结果 `pump-3 / noise`。

## 参与贡献

提交问题和修改前，请参考[贡献指南](CONTRIBUTING.md)中的复现信息与验证命令。

## 许可证

[MIT](LICENSE)
