# Changelog

Dates are GitHub Release publication dates in UTC.

## Unreleased

- Add a project-specific pull request template covering changes, model mode, and the checks actually run, including Android status. [#6](https://github.com/LeeJUNhao791/ai-app-regression/pull/6)
- Add TraceFreeze v1 freeze/replay for the explicit loopback library `/reserve` Web/API contract. Chromium creates a fresh reservation on each run; an independent API lookup checks the bound receipt ID and expected business fields. Contract validation and request restrictions reject unsupported inputs and destinations. The bundled runner makes no model calls; Android is not tested. [#8](https://github.com/LeeJUNhao791/ai-app-regression/pull/8)
- Document source-ZIP delivery, prerequisites, freeze/replay commands, a real wrong-business-result check, and revision/SHA-256 verification. Windows clean-extraction acceptance reuses cached npm dependencies and Chromium; fresh-machine installation and Linux preview setup have not been independently accepted. [#9](https://github.com/LeeJUNhao791/ai-app-regression/pull/9)
- Show the original 15-second Windows TraceFreeze recording in both READMEs, with recording provenance and SHA-256. The recording demonstrates the fixed human-written reservation flow; it does not demonstrate general Playwright/CDP recording, autonomous exploration or repair, or Android device execution. [#10](https://github.com/LeeJUNhao791/ai-app-regression/pull/10)

## [v0.2.2](https://github.com/LeeJUNhao791/ai-app-regression/releases/tag/v0.2.2) - 2026-11-24

- Surface the library reservation walkthrough near the top of both READMEs. The example was introduced in v0.2.1; it submits through Chromium and independently checks the receipt through the API.
- Add CI, release, and license badges, contribution checks, and a bug report template. The release CI used fixed model responses; its Android job built APKs, while workflow smoke tests ran with Android disabled.

## Earlier releases

- [v0.2.1](https://github.com/LeeJUNhao791/ai-app-regression/releases/tag/v0.2.1)
- [v0.2.0](https://github.com/LeeJUNhao791/ai-app-regression/releases/tag/v0.2.0)
- [v0.1.1](https://github.com/LeeJUNhao791/ai-app-regression/releases/tag/v0.1.1)
- [v0.1.0](https://github.com/LeeJUNhao791/ai-app-regression/releases/tag/v0.1.0)
