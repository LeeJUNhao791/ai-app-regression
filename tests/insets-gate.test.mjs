import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  INSETS_GATE_VERSION,
  InsetsGateInputError,
  renderInsetsHtmlReport,
  renderInsetsMarkdownReport,
  scanProjectInsets,
  stripCStyleComments,
  stripJsonComments,
  stripXmlComments,
} from '../workflow/insets-gate.mjs';
import { validateContractV5 } from '../workflow/tracefreeze-android.mjs';

const root = new URL('../', import.meta.url);
const exec = promisify(execFile);

function makeTempDir(t, prefix = 'insets-gate-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeProjectFiles(baseDir, fileMap) {
  for (const [relPath, content] of Object.entries(fileMap)) {
    const full = join(baseDir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
}

async function runCli(args, script = 'workflow/insets-gate.mjs') {
  try {
    const { stdout, stderr } = await exec(process.execPath, [script, ...args], {
      cwd: root,
      timeout: 20_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

test('comment strippers preserve line counts while removing XML, C-style, and JSON comments', () => {
  const xml = '<a/>\n<!-- line2\nline3 -->\n<b/>';
  const xmlStripped = stripXmlComments(xml);
  assert.equal(xmlStripped.split('\n').length, xml.split('\n').length);
  assert.doesNotMatch(xmlStripped, /line2/);

  const kt = 'val url = "https://example.com//not-comment"\n// SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN\n/* block\ncomment */\nval ok = 1';
  const ktStripped = stripCStyleComments(kt);
  assert.equal(ktStripped.split('\n').length, kt.split('\n').length);
  assert.match(ktStripped, /https:\/\/example\.com\/\/not-comment/);
  assert.doesNotMatch(ktStripped, /SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN/);

  const jsonc = '{\n  // comment\n  "url": "https://a//b",\n  /* multi\n     line */\n  "pages": []\n}';
  const jsonStripped = stripJsonComments(jsonc);
  assert.equal(jsonStripped.split('\n').length, jsonc.split('\n').length);
  assert.deepEqual(JSON.parse(jsonStripped), { url: 'https://a//b', pages: [] });
});

test('IG1xx detects API 36 opt-out dead-switch, legacy adjustResize/SYSTEM_UI_FLAG, fitsSystemWindows=false, and missing enableEdgeToEdge', (t) => {
  const dir = makeTempDir(t);
  writeProjectFiles(dir, {
    'app/build.gradle.kts': 'android {\n  compileSdk = 36\n  defaultConfig {\n    applicationId = "com.test.ig1"\n    targetSdk = 36\n  }\n}\n',
    'app/src/main/AndroidManifest.xml': `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application>
    <activity android:name=".MainActivity" android:windowSoftInputMode="stateVisible|adjustResize">
      <intent-filter>
        <action android:name="android.intent.action.MAIN" />
        <category android:name="android.intent.category.LAUNCHER" />
      </intent-filter>
    </activity>
  </application>
</manifest>`,
    'app/src/main/res/values/styles.xml': `<resources>
  <style name="AppTheme">
    <!-- <item name="android:windowOptOutEdgeToEdgeEnforcement">true</item> -->
    <item name="android:windowOptOutEdgeToEdgeEnforcement">true</item>
    <item name="android:fitsSystemWindows">false</item>
  </style>
</resources>`,
    'app/src/main/java/com/test/ig1/MainActivity.kt': `package com.test.ig1
import android.view.View
import androidx.appcompat.app.AppCompatActivity
class MainActivity : AppCompatActivity() {
  fun setup() {
    // View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN (commented out must not trigger)
    window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
  }
}`,
  });

  const { report } = scanProjectInsets(dir);
  assert.equal(report.verdict, 'FAIL');
  assert.equal(report.project.targetSdk, 36);
  const ig101 = report.suites.ig1xx.findings.filter((f) => f.code === 'IG101');
  const ig102 = report.suites.ig1xx.findings.filter((f) => f.code === 'IG102');
  const ig103 = report.suites.ig1xx.findings.filter((f) => f.code === 'IG103');
  assert.equal(ig101.length, 1);
  assert.equal(ig101[0].severity, 'HIGH');
  assert.equal(ig101[0].line, 4);
  assert.equal(ig102.length, 2); // adjustResize + SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
  assert.equal(ig103.length, 2); // theme fitsSystemWindows=false + missing enableEdgeToEdge()

  // Compliant counterpart: opt-out false, WindowCompat.setDecorFitsSystemWindows(window, false), WindowInsetsCompat.Type.ime()
  const okDir = makeTempDir(t);
  writeProjectFiles(okDir, {
    'app/build.gradle': 'android { defaultConfig { targetSdkVersion 36 } }',
    'app/src/main/AndroidManifest.xml': `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application>
    <activity android:name=".MainActivity" android:windowSoftInputMode="adjustResize">
      <intent-filter><action android:name="android.intent.action.MAIN" /><category android:name="android.intent.category.LAUNCHER" /></intent-filter>
    </activity>
  </application>
</manifest>`,
    'app/src/main/res/values/themes.xml': `<resources>
  <style name="AppTheme">
    <item name="android:windowOptOutEdgeToEdgeEnforcement">false</item>
    <item name="android:windowLayoutInDisplayCutoutMode">always</item>
  </style>
</resources>`,
    'app/src/main/java/com/test/BaseEdgeActivity.kt': `package com.test
import androidx.core.view.WindowCompat
open class BaseEdgeActivity : AppCompatActivity() {
  fun optIn() { WindowCompat.setDecorFitsSystemWindows(window, false) }
}`,
    'app/src/main/java/com/test/MainActivity.kt': `package com.test
import androidx.core.view.WindowInsetsCompat
class MainActivity : BaseEdgeActivity() {
  fun bindIme() { val t = WindowInsetsCompat.Type.ime() }
}`,
  });
  const okScan = scanProjectInsets(okDir);
  assert.equal(okScan.report.verdict, 'PASS');
  assert.equal(okScan.report.findingCount, 0);
});

test('IG201 detects unpadded top/bottom XML views and passes with fitsSystemWindows=true or ViewBinding insets listener', (t) => {
  const broken = makeTempDir(t);
  writeProjectFiles(broken, {
    'app/build.gradle.kts': 'android { defaultConfig { targetSdk = 35 } }',
    'app/src/main/res/layout/activity_order.xml': `<RelativeLayout xmlns:android="http://schemas.android.com/apk/res/android">
  <androidx.appcompat.widget.Toolbar android:id="@+id/top_bar" android:layout_width="match_parent" android:layout_height="56dp" />
  <com.google.android.material.bottomnavigation.BottomNavigationView android:id="@+id/bottom_nav" android:layout_width="match_parent" android:layout_height="wrap_content" />
  <com.google.android.material.floatingactionbutton.FloatingActionButton android:id="@+id/fab_add" android:layout_width="wrap_content" android:layout_height="wrap_content" />
  <Button android:id="@+id/btn_save" android:layout_alignParentBottom="true" android:text="Save" android:layout_width="match_parent" android:layout_height="56dp" />
</RelativeLayout>`,
  });
  const brokenRes = scanProjectInsets(broken);
  const ig201 = brokenRes.report.suites.ig2xx.findings.filter((f) => f.code === 'IG201');
  assert.equal(ig201.length, 4);
  assert.ok(ig201.every((f) => f.severity === 'HIGH'));

  // Passes when root layout has fitsSystemWindows="true"
  const xmlFixed = makeTempDir(t);
  writeProjectFiles(xmlFixed, {
    'app/build.gradle.kts': 'android { defaultConfig { targetSdk = 36 } }',
    'app/src/main/res/layout/activity_order.xml': `<RelativeLayout xmlns:android="http://schemas.android.com/apk/res/android" android:fitsSystemWindows="true">
  <androidx.appcompat.widget.Toolbar android:id="@+id/top_bar" android:layout_width="match_parent" android:layout_height="56dp" />
  <Button android:id="@+id/btn_save" android:layout_alignParentBottom="true" android:text="Save" android:layout_width="match_parent" android:layout_height="56dp" />
</RelativeLayout>`,
  });
  assert.equal(scanProjectInsets(xmlFixed).report.findingCount, 0);

  // Passes when linked ViewBinding Activity applies setOnApplyWindowInsetsListener
  const bindingFixed = makeTempDir(t);
  writeProjectFiles(bindingFixed, {
    'app/build.gradle.kts': 'android { defaultConfig { targetSdk = 36 } }',
    'app/src/main/res/layout/activity_order.xml': `<RelativeLayout xmlns:android="http://schemas.android.com/apk/res/android">
  <Button android:id="@+id/btn_save" android:layout_alignParentBottom="true" android:text="Save" android:layout_width="match_parent" android:layout_height="56dp" />
</RelativeLayout>`,
    'app/src/main/java/com/demo/OrderActivity.kt': `package com.demo
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
class OrderActivity {
  lateinit var binding: ActivityOrderBinding
  fun init() { ViewCompat.setOnApplyWindowInsetsListener(binding.root) { v, i -> i } }
}`,
  });
  assert.equal(scanProjectInsets(bindingFixed).report.findingCount, 0);
});

test('IG202 detects Compose Scaffold unused/ignored PaddingValues and unpadded fullscreen Box/Column', (t) => {
  const dir = makeTempDir(t);
  writeProjectFiles(dir, {
    'app/build.gradle.kts': 'android { defaultConfig { targetSdk = 36 } buildFeatures { compose = true } }',
    'app/src/main/java/com/demo/Screens.kt': `package com.demo
import androidx.compose.runtime.Composable
import androidx.compose.material3.Scaffold
import androidx.compose.foundation.layout.*

@Composable
fun WildcardScaffold() {
  Scaffold { _ -> Text("Ignored wildcard") }
}

@Composable
fun UnusedNamedScaffold() {
  Scaffold { innerPadding ->
    // innerPadding in comment does not count
    Text("Unused named")
  }
}

@Composable
fun ImplicitIgnoredScaffold() {
  Scaffold {
    Text("Ignored implicit it")
  }
}

@Composable
fun FullscreenUnpaddedColumn() {
  Column(modifier = Modifier.fillMaxSize()) {
    Text("Under system bars")
  }
}

@Composable
fun CompliantScreens() {
  Scaffold { paddingValues ->
    Column(modifier = Modifier.fillMaxSize().padding(paddingValues)) { Text("Safe") }
  }
  Scaffold {
    Box(modifier = Modifier.padding(it)) { Text("Safe implicit it") }
  }
  Box(modifier = Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
    Text("Safe fullscreen overlay")
  }
}`,
  });

  const { report } = scanProjectInsets(dir);
  const ig202 = report.suites.ig2xx.findings.filter((f) => f.code === 'IG202');
  assert.equal(ig202.length, 4);
  assert.ok(ig202.every((f) => f.severity === 'HIGH'));
  assert.ok(ig202.some((f) => f.message.includes('"_ ->"')));
  assert.ok(ig202.some((f) => f.message.includes('"innerPadding"')));
  assert.ok(ig202.some((f) => f.message.includes('implicit "it"')));
  assert.ok(ig202.some((f) => f.message.includes('Column(Modifier.fillMaxSize())')));
});

test('IG203 detects uni-app & uni-app x custom navigation pages missing safe-area/status-bar handling', (t) => {
  const dir = makeTempDir(t);
  writeProjectFiles(dir, {
    'pages.json': `{
  // uni-app JSONC comment support
  "globalStyle": { "navigationStyle": "default" },
  "pages": [
    { "path": "pages/bad/bad", "style": { "navigationStyle": "custom" } },
    { "path": "pages/good-js/good-js", "style": { "navigationStyle": "custom" } },
    { "path": "pages/good-css/good-css", "style": { "navigationStyle": "custom" } },
    { "path": "pages/default-nav/default-nav", "style": { "navigationBarTitleText": "Home" } }
  ],
  "subPackages": [
    {
      "root": "pkgA",
      "pages": [
        { "path": "xpage/xpage", "style": { "navigationStyle": "custom" } }
      ]
    }
  ]
}`,
    'pages/bad/bad.vue': `<template><view><!-- statusBarHeight only in comment --><button>Pay</button></view></template><script setup>// uni.getWindowInfo commented out</script>`,
    'pages/good-js/good-js.vue': `<template><view :style="{ paddingTop: top + 'px' }"></view></template><script setup>const top = uni.getSystemInfoSync().statusBarHeight;</script>`,
    'pages/good-css/good-css.vue': `<template><view class="bar"></view></template><style>.bar { padding-top: env(safe-area-inset-top); }</style>`,
    'pages/default-nav/default-nav.vue': `<template><view>Standard nav</view></template>`,
    'pkgA/xpage/xpage.uvue': `<template><view><button>UniAppX</button></view></template>`,
  });

  const { report } = scanProjectInsets(dir);
  assert.equal(report.verdict, 'FAIL');
  const ig203 = report.suites.ig2xx.findings.filter((f) => f.code === 'IG203');
  assert.equal(ig203.length, 2);
  assert.deepEqual(ig203.map((f) => f.file).sort(), ['pages/bad/bad.vue', 'pkgA/xpage/xpage.uvue']);
});

test('IG301 checks display cutout mode under targetSdk >= 35 and skips targetSdk < 35', (t) => {
  const api35 = makeTempDir(t);
  writeProjectFiles(api35, {
    'gradle/libs.versions.toml': '[versions]\ntargetSdk = "35"\n',
    'app/build.gradle.kts': 'android { defaultConfig { targetSdk = libs.versions.targetSdk.get().toInt() } }',
    'app/src/main/res/values/themes.xml': '<resources><style name="T"><item name="android:windowLayoutInDisplayCutoutMode">default</item></style></resources>',
  });
  const res35 = scanProjectInsets(api35);
  assert.equal(res35.report.project.targetSdk, 35);
  assert.equal(res35.report.suites.ig3xx.findingCount, 1);
  assert.equal(res35.report.suites.ig3xx.findings[0].code, 'IG301');
  assert.equal(res35.report.suites.ig3xx.findings[0].severity, 'MEDIUM');

  const api34 = makeTempDir(t);
  writeProjectFiles(api34, {
    'app/build.gradle.kts': 'android { defaultConfig { targetSdk = 34 } }',
    'app/src/main/res/values/themes.xml': '<resources><style name="T"><item name="android:windowLayoutInDisplayCutoutMode">never</item></style></resources>',
  });
  const res34 = scanProjectInsets(api34);
  assert.equal(res34.report.project.targetSdk, 34);
  assert.equal(res34.report.suites.ig3xx.findingCount, 0);
  assert.equal(res34.report.verdict, 'PASS');
});

test('redaction, XSS escaping, zero-script CSP HTML, inline pure-SVG summary, and Markdown report', (t) => {
  const dir = makeTempDir(t, 'insets-gate-xss-');
  writeProjectFiles(dir, {
    'app/build.gradle.kts': 'android { defaultConfig { targetSdk = 36 } }',
    'app/src/main/res/values/themes.xml': '<resources><style name="T"><item name="android:windowOptOutEdgeToEdgeEnforcement">true</item></style></resources>',
    'app/src/main/AndroidManifest.xml': '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application><activity android:name="C:\\Users\\Alice\\ghp_secret999999.&lt;img src=x onerror=alert(1)&gt;" android:windowSoftInputMode="adjustResize"/></application></manifest>',
  });

  const { report } = scanProjectInsets(dir, {
    displayProjectDir: 'C:\\Users\\Alice\\work\\sk-live12345678\\<script>alert(1)</script>',
  });
  report.projectName = 'xss-<script>alert(1)</script>-app';
  assert.ok(report.redactionsApplied >= 3);
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /Alice|ghp_secret999999|sk-live12345678/);
  assert.match(serialized, /<USER_HOME>/);
  assert.match(serialized, /<REDACTED_SECRET>/);

  const md = renderInsetsMarkdownReport(report);
  assert.doesNotMatch(md, /Alice|ghp_secret999999|sk-live12345678/);
  assert.match(md, /IG101/);
  assert.match(md, /TraceFreeze Mobile v5 Contract Bridge/);

  const html = renderInsetsHtmlReport(report);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'"/);
  assert.doesNotMatch(html, /<script[\s>]/i);
  assert.doesNotMatch(html, /Alice|ghp_secret999999|sk-live12345678/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(html, /TOP INSET \/ CUTOUT/);
  assert.match(html, /NAV BAR INSET/);
});

test('CLI scans synthetic fixtures, bridges --emit-contract into tracefreeze-android.mjs verify, and enforces safety guards', async (t) => {
  const temp = makeTempDir(t);

  // --version
  const ver = await runCli(['--version']);
  assert.equal(ver.code, 0);
  assert.equal(ver.stdout.trim(), `insets-gate ${INSETS_GATE_VERSION}`);

  // Compliant fixture -> exit 0, writes create-only reports
  const passOut = join(temp, 'pass-out');
  const passRes = await runCli([
    'scan',
    'examples/insets-gate/compliant-app',
    '--output',
    passOut,
  ]);
  assert.equal(passRes.code, 0, passRes.stderr);
  assert.match(passRes.stdout, /\[insets-gate v0\.6\.0\] PASS/);
  assert.equal(existsSync(join(passOut, 'report.json')), true);
  assert.equal(existsSync(join(passOut, 'report.md')), true);
  assert.equal(existsSync(join(passOut, 'report.html')), true);
  const passJson = JSON.parse(readFileSync(join(passOut, 'report.json'), 'utf8'));
  assert.equal(passJson.verdict, 'PASS');
  assert.equal(passJson.findingCount, 0);
  assert.equal(passJson.modelCalls, 0);
  assert.equal(passJson.externalNetworkCalls, 0);

  // Broken fixture -> exit 1, emits Contract v5 seed + reports
  const failOut = join(temp, 'fail-out');
  const seedPath = join(temp, 'seeded-contract-v5.json');
  const failRes = await runCli([
    'scan',
    'examples/insets-gate/broken-app',
    '--format',
    'json',
    '--output',
    failOut,
    '--emit-contract',
    seedPath,
  ]);
  assert.equal(failRes.code, 1, failRes.stderr);
  const failJson = JSON.parse(failRes.stdout);
  assert.equal(failJson.verdict, 'FAIL');
  const failCodes = new Set(failJson.allFindings.map((f) => f.code));
  for (const code of ['IG101', 'IG102', 'IG103', 'IG201', 'IG202', 'IG203', 'IG301']) {
    assert.ok(failCodes.has(code), `Missing expected rule code ${code}`);
  }

  // Verify markdown and html CLI formats directly
  const mdCli = await runCli(['scan', 'examples/insets-gate/compliant-app', '--format', 'markdown']);
  assert.equal(mdCli.code, 0);
  assert.match(mdCli.stdout, /^# insets-gate v0\.6\.0 Report — PASS/m);

  const htmlCli = await runCli(['scan', 'examples/insets-gate/compliant-app', '--format', 'html']);
  assert.equal(htmlCli.code, 0);
  assert.match(htmlCli.stdout, /script-src 'none'/);
  assert.doesNotMatch(htmlCli.stdout, /<script[\s>]/i);

  // End-to-end Contract v5 bridge: emitted seed parses cleanly and runs inside tracefreeze-android.mjs verify
  const seedContract = JSON.parse(readFileSync(seedPath, 'utf8'));
  const validatedSeed = validateContractV5(seedContract);
  assert.equal(validatedSeed.version, 5);
  assert.equal(validatedSeed.geometry.minTouchTargetDp, 48);
  assert.ok(validatedSeed.safeArea.top > 0 && validatedSeed.safeArea.bottom > 0);
  assert.ok(validatedSeed.imeBounds !== null);
  assert.ok(validatedSeed.accessibility.requiredNodes.length >= 4);

  const bridgePassDump = join(temp, 'bridge-dump-pass.xml');
  writeFileSync(bridgePassDump, `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node resource-id="com.example.checkout.edge:id/toolbar_checkout" class="android.view.ViewGroup" package="com.example.checkout.edge" text="Checkout" clickable="false" enabled="true" displayed="true" bounds="[0,112][1080,256]" />
  <node resource-id="com.example.checkout.edge:id/btn_pay_now" class="android.widget.Button" package="com.example.checkout.edge" text="Pay Now" clickable="true" enabled="true" displayed="true" bounds="[72,1430][1008,1574]" />
  <node resource-id="com.example.checkout.edge:id/btn_compose_submit" class="android.widget.Button" package="com.example.checkout.edge" text="Submit Order" clickable="true" enabled="true" displayed="true" bounds="[72,900][1008,1044]" />
  <node resource-id="com.example.checkout.edge:id/promo_overlay_cta" class="android.widget.Button" package="com.example.checkout.edge" text="Claim Offer" clickable="true" enabled="true" displayed="true" bounds="[72,600][1008,744]" />
  <node resource-id="com.example.checkout.edge:id/uni_btn_confirm" class="android.widget.Button" package="com.example.checkout.edge" text="Confirm Payment" clickable="true" enabled="true" displayed="true" bounds="[72,1150][1008,1294]" />
</hierarchy>`, 'utf8');

  const bridgeFailDump = join(temp, 'bridge-dump-fail.xml');
  writeFileSync(bridgeFailDump, `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node resource-id="com.example.checkout.edge:id/toolbar_checkout" class="android.view.ViewGroup" package="com.example.checkout.edge" text="Checkout" clickable="false" enabled="true" displayed="true" bounds="[0,0][1080,156]" />
  <node resource-id="com.example.checkout.edge:id/btn_pay_now" class="android.widget.Button" package="com.example.checkout.edge" text="Pay Now" clickable="true" enabled="true" displayed="true" bounds="[72,2202][1008,2346]" />
  <node resource-id="com.example.checkout.edge:id/btn_compose_submit" class="android.widget.Button" package="com.example.checkout.edge" text="Submit Order" clickable="true" enabled="true" displayed="true" bounds="[72,900][1008,1044]" />
  <node resource-id="com.example.checkout.edge:id/promo_overlay_cta" class="android.widget.Button" package="com.example.checkout.edge" text="Claim Offer" clickable="true" enabled="true" displayed="true" bounds="[72,600][1008,744]" />
  <node resource-id="com.example.checkout.edge:id/uni_btn_confirm" class="android.widget.Button" package="com.example.checkout.edge" text="Confirm Payment" clickable="true" enabled="true" displayed="true" bounds="[72,1150][1008,1294]" />
</hierarchy>`, 'utf8');

  const cleanLog = join(temp, 'clean.log');
  writeFileSync(cleanLog, '12-25 12:00:00.001 100 100 I Demo: 16 KB aligned: OK\n', 'utf8');

  const v5Pass = await runCli(
    ['verify', '--contract', seedPath, '--dump', bridgePassDump, '--logcat', cleanLog, '--format', 'json'],
    'workflow/tracefreeze-android.mjs',
  );
  assert.equal(v5Pass.code, 0, v5Pass.stderr);
  assert.equal(JSON.parse(v5Pass.stdout).verdict, 'PASS');

  const v5Fail = await runCli(
    ['verify', '--contract', seedPath, '--dump', bridgeFailDump, '--logcat', cleanLog, '--format', 'json'],
    'workflow/tracefreeze-android.mjs',
  );
  assert.equal(v5Fail.code, 1, v5Fail.stderr);
  const v5FailCodes = new Set(JSON.parse(v5Fail.stdout).findings.map((f) => f.code));
  assert.ok(v5FailCodes.has('TF-AND-203'));
  assert.ok(v5FailCodes.has('TF-AND-204'));

  // --fail-on high passes when only MEDIUM finding occurs
  const medProj = makeTempDir(t);
  writeProjectFiles(medProj, {
    'app/build.gradle.kts': 'android { defaultConfig { targetSdk = 36 } }',
    'app/src/main/res/values/themes.xml': '<resources><style name="T"><item name="android:windowLayoutInDisplayCutoutMode">never</item></style></resources>',
  });
  assert.equal((await runCli(['scan', medProj, '--fail-on', 'medium'])).code, 1);
  assert.equal((await runCli(['scan', medProj, '--fail-on', 'high'])).code, 0);

  // Create-only guards -> exit 2 (E_OUTPUT_EXISTS) without overwriting
  const existingEmpty = join(temp, 'existing-empty');
  mkdirSync(existingEmpty);
  const outExistsRes = await runCli(['scan', 'examples/insets-gate/compliant-app', '--output', existingEmpty]);
  assert.equal(outExistsRes.code, 2);
  assert.match(outExistsRes.stderr, /E_OUTPUT_EXISTS/);

  const originalSeed = readFileSync(seedPath, 'utf8');
  const contractExistsRes = await runCli(['scan', 'examples/insets-gate/compliant-app', '--emit-contract', seedPath]);
  assert.equal(contractExistsRes.code, 2);
  assert.match(contractExistsRes.stderr, /E_OUTPUT_EXISTS/);
  assert.equal(readFileSync(seedPath, 'utf8'), originalSeed);

  // Unable states (exit 2): missing path, empty/non-android dir, traversal, oversized cap, invalid args
  assert.equal((await runCli(['scan', join(temp, 'does-not-exist')])).code, 2);

  const emptyProj = makeTempDir(t);
  writeProjectFiles(emptyProj, { 'README.md': 'not an android project' });
  const noProjRes = await runCli(['scan', emptyProj]);
  assert.equal(noProjRes.code, 2);
  assert.match(noProjRes.stderr, /E_NO_PROJECT_FILES/);

  const travRes = await runCli(['scan', '../ai-app-regression/examples/insets-gate/compliant-app']);
  assert.equal(travRes.code, 2);
  assert.match(travRes.stderr, /E_PATH_TRAVERSAL/);

  const capRes = await runCli(['scan', 'examples/insets-gate/compliant-app', '--max-file-bytes', '16']);
  assert.equal(capRes.code, 2);
  assert.match(capRes.stderr, /E_FILE_TOO_LARGE/);

  assert.equal((await runCli(['bogus', 'examples/insets-gate/compliant-app'])).code, 2);
  assert.equal((await runCli(['scan', 'examples/insets-gate/compliant-app', '--format', 'xml'])).code, 2);

  // Symlink escape guard inside scanned project (gracefully skip only if host blocks symlink creation)
  const symProj = makeTempDir(t);
  const outsideFile = join(temp, 'outside-secret.xml');
  writeFileSync(outsideFile, '<resources/>', 'utf8');
  writeProjectFiles(symProj, {
    'app/build.gradle.kts': 'android { defaultConfig { targetSdk = 36 } }',
  });
  const escapingLink = join(symProj, 'app', 'escape.xml');
  let symlinkCreated = false;
  try {
    symlinkSync(outsideFile, escapingLink, 'file');
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    const escRes = await runCli(['scan', symProj]);
    assert.equal(escRes.code, 2);
    assert.match(escRes.stderr, /E_SYMLINK_ESCAPE/);
    assert.throws(() => scanProjectInsets(symProj), InsetsGateInputError);
  }
});
