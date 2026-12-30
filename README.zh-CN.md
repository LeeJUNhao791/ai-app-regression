# AI App Regression

[![CI](https://github.com/LeeJUNhao791/ai-app-regression/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/LeeJUNhao791/ai-app-regression/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/LeeJUNhao791/ai-app-regression)](https://github.com/LeeJUNhao791/ai-app-regression/releases/latest)
[![License](https://img.shields.io/github/license/LeeJUNhao791/ai-app-regression)](LICENSE)

[English](README.md)

用同一张维修工单串联验证真实浏览器、后端 API、Linux 模型服务
与 Android 真机。一条命令生成 HTML 报告，完整记录
工单 ID、标注样例以及每一项检查的实测证据。

[外部 Web、API 和 Android 验收报告](https://leejunhao791.github.io/ai-app-regression/external-android/) · [四端模型示例报告](https://leejunhao791.github.io/ai-app-regression/) · [快速开始](#快速开始) · [上手教程](docs/getting-started.zh-CN.md)

Chromium 向本地示例应用提交图书馆场地预约。独立的 API 查询
根据页面显示的回执编号，核对预约状态、分馆
和场地类型。[运行图书馆场地预约示例](docs/getting-started.zh-CN.md#图书馆场地预约示例)。

TraceFreeze 可使用全新 ID 冻结并回放图书馆预约（契约 v1）、设备归还（契约 v2）以及用户配置的本地 Web/API 路由与字段映射（契约 v3）；新增仅依赖 Node.js 22 内置模块的离线确定性 **无障碍树与布局几何门禁 + MCP-VCR 轨迹对齐** 验证器（**契约 v4**）；新增零 Appium、零 LLM 的 **TraceFreeze Mobile**（**契约 v5**），离线校验采集或合成的 Android 与 `uni-app` `uiautomator` XML 转储及 `logcat` 日志；新增离线只读的 **`insets-gate`**（`workflow/insets-gate.mjs`）**Android 16（API 36）Edge-to-Edge 与 `uni-app` 构建前静态门禁**（可直接导出可运行的 TraceFreeze Mobile v5 契约）；并新增离线只读的 **`a11y-privacy-gate`**（`workflow/a11y-privacy-gate.mjs`）**Android 与 `uni-app` 移动端 AI Agent 无障碍树 PII 隐私与防泄漏门禁**（支持保布局 `--scrub-dump` 脱敏）。上述执行器均不调用模型。[契约和限制](docs/tracefreeze.md) · [a11y-privacy-gate](docs/a11y-privacy-gate.md) · [insets-gate](docs/insets-gate.md) · [TraceFreeze Mobile v5](docs/tracefreeze-android.md) · [配置自己的本地流程](docs/tracefreeze-portable.zh-CN.md#自己的本地流程契约-v3)。离线静态扫描（`a11y-privacy-gate`、`insets-gate`）以及采集/合成 `uiautomator` XML + `logcat` + `mcp-vcr` 校验无需连接手机；实时真机执行仍需连接 Android 手机或模拟器。

**无需模型密钥即可开始：**仅凭 Node.js 22+ 即可离线运行 `a11y-privacy-gate`、`insets-gate`、TraceFreeze Mobile v5 或契约 v4（无需 Appium、Playwright、Python、Docker 或真机），也可[从源码 ZIP 安装 TraceFreeze v1–v3、冻结回放并复现错误业务结果](docs/tracefreeze-portable.zh-CN.md)。

## `a11y-privacy-gate`（v0.7.0）：15 秒离线 Android 与 `uni-app` 无障碍树 PII 隐私门禁演示（合成样例）

![a11y-privacy-gate 离线合成 Android、Compose 与 uni-app 结账样例终端输出渲染：展示通过的 hardened-checkout 与失败的 leaky-checkout 检出 AP101-AP102、AP201-AP202、AP301 MCP 轨迹泄漏，以及保布局脱敏 XML 往返复检通过](docs/assets/a11y-privacy-gate-demo.gif)

`a11y-privacy-gate`（`workflow/a11y-privacy-gate.mjs`）100% 离线运行，对输入严格只读，零新增 npm 依赖、零 Appium、零 LLM 调用（`modelCalls: 0`）、零网络请求，通过三组套件阻断移动端 AI Agent PII 泄漏：**`AP1xx`**（静态扫描缺失 `FLAG_SECURE` / 截屏保护的敏感 Android Activity、Jetpack Compose 页面与 `uni-app` Vue 页面 `AP101`，或敏感 `password`/`pin`/`otp`/`cvv`/`card`/`idNumber`/`ssn` 输入框缺失密码掩码、缺失 `importantForAccessibility="no"` / `invisibleToUser` / `semantics { password() }` 无障碍保护、以及在 `contentDescription`/`aria-label` 中直接拼接 PII 变量 `AP102`）、**`AP2xx`**（纯 JS 防 XXE 安全解析 `uiautomator` XML，拦截 `text`/`content-desc` 中暴露的明文邮箱、手机号、证件号、通过 Luhn 校验的银行卡号 PAN 及 JWT/Bearer/`sk-*`/`ghp_*`/`AKIA*` 令牌 `AP201`，以及 `password="false"` 的未掩码敏感输入节点 `AP202`）与 **`AP3xx`**（交叉核验出站 `--trace <mcp-vcr.jsonl>` 工具参数、提示词与响应中的转储 PII 原样外泄 `AP301`）。传入仅新建参数 `--scrub-dump <new.xml>` 可导出保布局脱敏 `uiautomator` XML（`<REDACTED_PII>`），既可通过复检（`exit 0`）也可安全送入 TraceFreeze Mobile v5；输出经 `<USER_HOME>` / `<REDACTED_PII>` / `<REDACTED_SECRET>` 脱敏的 JSON、Markdown 及含内嵌纯 SVG 屏幕几何隐私热力图的无脚本 CSP HTML（`script-src 'none'`）。

```sh
node workflow/a11y-privacy-gate.mjs verify --project examples/a11y-privacy/hardened-checkout --dump examples/a11y-privacy/hardened-checkout/dump-hardened.xml --trace examples/a11y-privacy/hardened-checkout/trace-hardened.jsonl --output artifacts/ap-pass
node workflow/a11y-privacy-gate.mjs verify --project examples/a11y-privacy/leaky-checkout --dump examples/a11y-privacy/leaky-checkout/dump-leaky.xml --trace examples/a11y-privacy/leaky-checkout/trace-leaky.jsonl --output artifacts/ap-fail --scrub-dump artifacts/ap-scrubbed.xml
node workflow/a11y-privacy-gate.mjs verify --dump artifacts/ap-scrubbed.xml
```

*如实说明：* 上方 15 秒 GIF 是基于 `examples/a11y-privacy/` 内置离线合成样例（仅含纯合成 `.invalid` 邮箱、Luhn 测试卡号 `4111-1111-1111-1111` 与合成令牌）实际本地执行 CLI 输出渲染的终端回放图（非桌面录屏），未运行真实 Android 设备、模拟器、Appium 服务或大模型。[完整文档](docs/a11y-privacy-gate.md) · [完整原始 CLI 输出](docs/assets/a11y-privacy-gate-demo-transcript.txt) · [来源与 SHA-256](docs/assets/media-manifest.json)。

## 离线零依赖门禁能力一览

| 模块 | 版本 | 核心场景 | 关键能力 | 文档 |
| --- | --- | --- | --- | --- |
| **`a11y-privacy-gate`** | `v0.7.0` | Android / Compose / `uni-app` 隐私防泄漏 | `AP101`–`AP102` 静态检查、`AP201`–`AP202` XML PII/掩码检查、`AP301` MCP 轨迹外泄核验、保布局 `--scrub-dump`、纯 SVG 隐私热力图 | [docs/a11y-privacy-gate.md](docs/a11y-privacy-gate.md) |
| **`insets-gate`** | `v0.6.0` | Android 16 (API 36) & `uni-app` 构建前门禁 | `IG1xx`–`IG3xx` Edge-to-Edge/刘海屏/Compose/uni-app 静态门禁 + `--emit-contract` 无缝生成 v5 契约 | [docs/insets-gate.md](docs/insets-gate.md) |
| **TraceFreeze Mobile v5** | `v0.5.0` | 离线 Android & `uni-app` 运行时门禁 | `TF-AND-1xx`–`3xx` 无障碍树语义、安全区/IME 遮挡、48dp 触控、16 KB 对齐/ANR 日志与 MCP 对齐 | [docs/tracefreeze-android.md](docs/tracefreeze-android.md) |
| **TraceFreeze Contract v4** | `v0.4.0` | 离线 Web 无障碍与布局几何门禁 | DOM 无障碍树语义 Diff、2D 边界框遮挡覆盖率/IoU、MCP-VCR 工具轨迹对齐 | [docs/tracefreeze.md](docs/tracefreeze.md) |

## `insets-gate`（v0.6.0）：15 秒离线 Android 16 与 `uni-app` 构建前静态门禁演示（合成样例）

![insets-gate 离线合成 Android 16 API 36 与 uni-app 样例终端输出渲染：展示通过的 compliant-app 与失败的 broken-app 检出 IG101-IG103、IG201-IG203、IG301 并生成经校验的 TraceFreeze Mobile v5 契约种子](docs/assets/insets-gate-demo.gif)

`insets-gate`（`workflow/insets-gate.mjs`）100% 离线、严格只读、零新增 npm 依赖、零 LLM 调用（`modelCalls: 0`）、零网络请求，在编译 APK 之前即可拦截三类高频回归：**`IG1xx`**（Android 16 API 36 已失效的 `windowOptOutEdgeToEdgeEnforcement="true"` 死开关、旧式 `adjustResize` / `SYSTEM_UI_FLAG_LAYOUT_*`、`fitsSystemWindows="false"` 与缺失 `enableEdgeToEdge()`）、**`IG2xx`**（未留白 XML `Toolbar`/底部 CTA 布局、忽略 `PaddingValues` 的 Jetpack Compose `Scaffold` 与全屏 `Box`/`Column` 浮层，以及未处理 `statusBarHeight`/`safeAreaInsets`/`env(safe-area-inset-*)` 的 `uni-app` / `uni-app x` `"navigationStyle": "custom"` 页面）与 **`IG3xx`**（`targetSdk >= 35` 下 `windowLayoutInDisplayCutoutMode` 设为 `never`/`default`）。传入 `--emit-contract <new-json-path>` 可为受影响控件生成经 Schema 校验的 **TraceFreeze Mobile v5** 契约种子，衔接运行时 `uiautomator` 安全区/输入法/48dp 校验。支持 `--format text|json|markdown|html`、仅新建 `--output`（输出无脚本 CSP HTML `script-src 'none'` + 内嵌纯 SVG 摘要图）、符号链接逃逸防护及 `<USER_HOME>` / 密钥脱敏。

```sh
node workflow/insets-gate.mjs scan examples/insets-gate/compliant-app --output artifacts/ig-pass
node workflow/insets-gate.mjs scan examples/insets-gate/broken-app --output artifacts/ig-fail --emit-contract artifacts/ig-fail-contract-v5.json
```

*如实说明：* 上方 15 秒 GIF 是基于 `examples/insets-gate/` 内置离线合成样例实际本地执行 CLI 输出渲染的终端回放图（非桌面录屏），未运行 Gradle 构建、真实 Android 设备、模拟器或大模型。[完整文档](docs/insets-gate.md) · [完整原始 CLI 输出](docs/assets/insets-gate-demo-transcript.txt) · [来源与 SHA-256](docs/assets/media-manifest.json)。

## TraceFreeze Mobile v5：15 秒离线 Android 门禁演示（合成样例）

![TraceFreeze Mobile v5 离线合成 Android 15 样例终端输出渲染：展示通过的 uni-app 归一化 UI 与合规 16 KB 日志，以及失败的 50% 导航栏 / 100% 输入法遮挡 btn_submit、36.57dp 小图标、dlopen failed 16 KB 对齐故障及遗漏 MCP 核验调用](docs/assets/tracefreeze-android-demo.gif)

TraceFreeze Mobile（`workflow/tracefreeze-android.mjs`）100% 离线运行，零 Appium、零 LLM 调用（`modelCalls: 0`）、零新增 npm 依赖、零网络访问，一条命令检查 **`TF-AND-1xx`**（纯 JS 安全解析 `uiautomator` XML，阻断 XXE/DTD/ENTITY 并执行语义与归一化检查）、**`TF-AND-2xx`**（Android 15+ Edge-to-Edge `safeArea` 安全区、软键盘 `imeBounds`、浮层遮挡率/IoU 及 `48dp` 触控目标）、**`TF-AND-3xx`**（`dlopen failed`、`UnsatisfiedLinkError`、16 KB ELF `LOAD segment` 对齐故障、`SIGSEGV`/墓碑、`ANR`、`FATAL EXCEPTION` 与过多 `Skipped <N> frames!` 卡顿）以及可选 `--trace <mcp-vcr.jsonl>` 轨迹对齐。输出仅新建 `report.json`、`report.md` 及含内嵌纯 SVG 几何叠层图与宿主路径/密钥脱敏的无脚本 CSP 加固 `report.html`（`script-src 'none'`）。

```sh
node workflow/tracefreeze-android.mjs verify --contract examples/tracefreeze-android/contract.json --dump examples/tracefreeze-android/dump-pass.xml --logcat examples/tracefreeze-android/logcat-pass.txt --trace examples/tracefreeze-android/trace-pass.jsonl --output artifacts/android-pass
node workflow/tracefreeze-android.mjs verify --contract examples/tracefreeze-android/contract.json --dump examples/tracefreeze-android/dump-fail.xml --logcat examples/tracefreeze-android/logcat-fail.txt --trace examples/tracefreeze-android/trace-fail.jsonl --output artifacts/android-fail
```

*如实说明：* 上方 15 秒 GIF 是基于 `examples/tracefreeze-android/` 内置离线合成样例实际本地执行 CLI 输出渲染的终端回放图（非桌面录屏），未运行真实 Android 设备、模拟器、Appium 服务或大模型。[完整文档](docs/tracefreeze-android.md) · [完整原始 CLI 输出](docs/assets/tracefreeze-android-demo-transcript.txt) · [来源与 SHA-256](docs/assets/media-manifest.json)。

## TraceFreeze 契约 v4：15 秒离线门禁演示（合成样例）

![TraceFreeze 契约 v4 离线合成样例终端输出渲染：展示通过的样式与动态 ID 重构，以及失败的 80% CSS 浮层遮挡 button[submit] 和遗漏 MCP 核验工具调用](docs/assets/tracefreeze-v4-demo.gif)

契约 v4 100% 离线确定性执行，零 npm 依赖、零 LLM 调用（`modelCalls: 0`）、零外部网络请求、无像素比对，一条命令检查三道确定性门禁：**DOM 无障碍树语义 Diff**（忽略 CSS 样式与动态 ID）、**2D 边界框布局几何门禁**（视口越界、折叠零框及高 `zIndex` 浮层遮挡精确覆盖率与 IoU）以及 **MCP-VCR 工具调用轨迹对齐**（原生解析 `mcp-vcr` JSONL/JSON 录制文件，校验必选工具、调用顺序、禁用工具与未处理错误）。报告自动脱敏宿主路径（`<USER_HOME>`）与常见密钥前缀，并导出无脚本 CSP 加固的 HTML 报告（`script-src 'none'`）。

```sh
node workflow/tracefreeze.mjs verify --contract examples/tracefreeze-v4/contract.json --candidate examples/tracefreeze-v4/candidate-pass.json --trace examples/tracefreeze-v4/trace-pass.jsonl --output artifacts/v4-pass
node workflow/tracefreeze.mjs verify --contract examples/tracefreeze-v4/contract.json --candidate examples/tracefreeze-v4/candidate-fail.json --trace examples/tracefreeze-v4/trace-fail.jsonl --output artifacts/v4-fail
```

*如实说明：* 上方 15 秒 GIF 是基于 `examples/tracefreeze-v4/` 内置离线合成样例实际本地执行 CLI 输出渲染的终端回放图（非桌面录屏），未涉及真实浏览器、大模型或 Android 会话。[完整原始 CLI 输出](docs/assets/tracefreeze-v4-demo-transcript.txt) · [来源与 SHA-256](docs/assets/media-manifest.json)。

## TraceFreeze v1–v3：15 秒浏览器演示

![Windows 实际录屏：TraceFreeze 冻结和回放内置 Web/API 预约，生成不同回执 ID](docs/assets/tracefreeze-demo.gif)

Chromium 按人工编写的固定契约向真实的本地示例 API 提交预约。冻结和回放分别创建新回执，内置执行器报告 `modelCalls: 0`。本模式并非自主探索或自动修复，也不包含 Android 验收结论。

**从这里开始：**[Windows 源码 ZIP 上手，包括错误业务结果检查](docs/tracefreeze-portable.zh-CN.md)。预览已在干净解压目录中复用缓存依赖和 Chromium 验证；全新机器安装与 Linux 预览环境配置尚未独立验收。[录屏来源与 SHA-256](docs/assets/media-manifest.json)。

![四端工单流程。Chromium 通过后端 API 提交和查询工单，后端调用 Linux 模型服务，Android 按 ID 查询同一张工单。](docs/assets/work-order-flow.svg)

演示提交 `三号泵启动后异响`。Web 页面、独立的 API 查询
以及 Android 应用按 ID 核对同一张已完成的工单。
预期识别结果为 `pump-3 / noise`。

## 快速开始

请使用 Node.js 22+ 和 Python 3.10+。在 Windows 和 macOS 上，请先启动 Docker 的 Linux
容器环境以运行模型服务；在 Linux 上，命令会直接启动该服务。
在仓库根目录运行以下命令，使用固定模型响应完成演示。

```sh
npm ci
npx playwright install chromium --only-shell
node workflow/run.mjs --android off
```

在 Linux 上，请将浏览器安装步骤改为 `npx playwright install chromium --only-shell --with-deps`，
以一并安装系统依赖。

终端与 `artifacts/run-…/report.html` 会显示 **Basic demo passed. Android
skipped by request (--android off).**。由于排除了 Android，工作流状态徽标显示为 **partial**。
可按照[上手教程](docs/getting-started.zh-CN.md)
接入 Android 真机、真实模型，或同时接入两者。

## 报告示例

![固定响应的 HTML 报告：基础演示通过，Android 按选项跳过，4/4 准确性样例与 12/12 鲁棒性变体全部通过。](docs/assets/basic-demo-report.png)

## 使用自己的样例

先试试这份可编辑的 [JSON 模板](fixtures/custom-tickets.example.json)。

```sh
node workflow/run.mjs --fixtures fixtures/custom-tickets.example.json --android off
```

复制该模板并编辑输入文本与预期结果。报告会逐行展示
预期标签与实测标签、耗时以及最终判定。
详见[样例格式与校验](docs/getting-started.zh-CN.md#使用自己的样例)。

无需启动演示应用，即可评测同一批样例。

```sh
node workflow/run.mjs --model-only --fixtures fixtures/custom-tickets.example.json
```

真实模型与 CI 的用法参见[独立模型评测](docs/getting-started.zh-CN.md#独立模型评测)。

切换到其他业务领域时，可通过 `--profile` 传入自定义系统提示词、设备 ID
正则格式与允许的故障类别。[风机示例](docs/getting-started.zh-CN.md#领域配置)
演示了 `fan-1 / vibration`。

验收你自己的工单 API 时，可同时传入 `--backend-url` 与 `--backend-map`。
[外部后端示例](docs/getting-started.zh-CN.md#外部后端)演示了如何
映射不同的路由和字段，并在创建工单后核对同一张工单。

再加上 `--web-url` 和 `--web-map`，即可提交自己的 Web 表单，并通过 API
核对页面显示的工单。详见[外部 Web 示例](docs/getting-started.zh-CN.md#外部-web)。

加上 `--android-map` 后，可在物理真机上运行你的应用 APK 与仪器化测试 APK，
查询并核对同一张工单。详见
[外部 Android 示例](docs/getting-started.zh-CN.md#外部-android)。

## 报告验证了什么

- **Web 和 API。** Playwright 在 Chromium 中提交表单；执行器随后
  独立拉取已完成的工单，核对其 ID、状态和数据字段。
- **Android。** 仪器化测试在真机应用中输入该工单 ID，并在物理设备上
  核对界面展示的各个字段。
- **模型。** 4 条原始样例检查精确字段准确率；12 条变体
  覆盖同义改写、字段顺序调整、信息缺失以及故意引入的
  拼写错误。仅当原始样例与对应变体均匹配预期标签时，
  该鲁棒性用例才算通过。每行记录毫秒级耗时，并在失败时注明
  服务商超时、无效 JSON 或标签不匹配等具体原因。
  Mock 分数用于验证测试框架本身；真实模型分数仅代表
  当前这组小规模标注样例上的表现。

想查看失败报告，可注入错误设备 ID 故障：

```sh
node workflow/run.mjs --fault wrong-device --android off
```

此时 Web 和 API 步骤可能会一致返回这个错误标签，但模型评测仍会判定失败，
并对比展示预期值与实测值。上手教程中还包含一份
[真实模型超时示例](docs/getting-started.zh-CN.md#模型超时示例)。

## 开发验证

```sh
npm test
python -B -m unittest discover -s tests -p 'test_*.py' -v
```

[GitHub Actions](https://github.com/LeeJUNhao791/ai-app-regression/actions) 会在 Chromium 与 Linux 模型服务上运行正向与反向故障工作流，
并同时编译 Android 应用 APK 与
仪器化测试 APK。真机运行请连接物理手机。

v0.1 真机验收已在搭载 Android 11（API 30）的 Pixel 4 XL 上通过，配合使用
Chromium、Python 后端以及运行在 Linux 容器中的 Mock 模型服务。
Mock 模式下 4 条原始样例与 12 条鲁棒性变体全部通过。

v0.1.1 真实模型验收使用 Linux 容器中的 `qwen3.6-flash`，配合搭载
Android 11（API 30，`arm64-v8a`）的 Pixel 4 XL。Chromium 创建了工单
`e96fb437-30da-430f-a239-deb49891ddb6`；独立的 API 查询与 Android
仪器化测试核对了完全一致的工单 ID 与字段（`pump-3`、`noise`、`completed`）。

真实模型套件通过了 4/4 条原始样例与 11/12 条鲁棒性变体。
完整运行期间，`pump-noise.2` 在 30.03 秒后超时；使用相同模型配置
单独复测该样例时，模型在 2.88 秒内返回了预期结果
`pump-3 / noise`。

## 参与贡献

验证检查步骤及提交缺陷报告需提供的信息，请参见[贡献指南](CONTRIBUTING.md)。

## 许可证

[MIT](LICENSE)
