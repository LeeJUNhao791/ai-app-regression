import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  A11Y_PRIVACY_GATE_VERSION,
  A11yPrivacyGateInputError,
  detectPiiMatches,
  isValidLuhn,
  parseSafeUiAutomatorXmlWithSpans,
  renderPrivacyHtmlReport,
  renderPrivacyMarkdownReport,
  verifyA11yPrivacy,
} from '../workflow/a11y-privacy-gate.mjs';
import { parseUiAutomatorXml } from '../workflow/tracefreeze-android.mjs';

const root = new URL('../', import.meta.url);
const exec = promisify(execFile);

function makeTempDir(t, prefix = 'a11y-privacy-') {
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

async function runCli(args, script = 'workflow/a11y-privacy-gate.mjs') {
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

test('Luhn validation and PII/secret detectors accurately classify valid vs invalid patterns', () => {
  // Luhn-valid synthetic test PANs
  assert.equal(isValidLuhn('4111-1111-1111-1111'), true);
  assert.equal(isValidLuhn('4242424242424242'), true);
  assert.equal(isValidLuhn('378282246310005'), true);
  // Luhn-invalid or degenerate numbers
  assert.equal(isValidLuhn('4111-1111-1111-1112'), false);
  assert.equal(isValidLuhn('0000000000000000'), false);
  assert.equal(isValidLuhn('12345'), false);

  const panValid = detectPiiMatches('Card: 4111-1111-1111-1111');
  assert.equal(panValid.length, 1);
  assert.equal(panValid[0].type, 'payment_card_pan');

  const panInvalid = detectPiiMatches('Order ref: 4111-1111-1111-1112');
  assert.equal(panInvalid.length, 0);

  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const multi = detectPiiMatches(
    `Email alice@example.invalid phone +1-555-019-2834 ssn 123-45-6789 jwt ${jwt} bearer Bearer syntheticBearerToken123456 sk-syntheticKey999 ghp_syntheticToken999 AKIAIOSFODNN7EXAMPLE`,
  );
  const types = new Set(multi.map((m) => m.type));
  assert.ok(types.has('email'));
  assert.ok(types.has('phone'));
  assert.ok(types.has('national_id'));
  assert.ok(types.has('jwt_token'));
  assert.ok(types.has('bearer_token'));
  assert.ok(types.has('api_secret'));
});

test('AP101 and AP102 detect missing FLAG_SECURE, unmasked inputs, and PII in contentDescription/aria-label while ignoring comments', (t) => {
  const leaky = makeTempDir(t);
  writeProjectFiles(leaky, {
    'app/src/main/java/com/test/WalletActivity.kt': `package com.test
import androidx.activity.ComponentActivity
import androidx.compose.material3.OutlinedTextField
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
class WalletActivity : ComponentActivity() {
  // window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
}
@Composable
fun WalletCardForm(cardNumber: String, pin: String) {
  OutlinedTextField(
    value = pin,
    onValueChange = {},
    modifier = Modifier.semantics { contentDescription = "Card $cardNumber" },
  )
}`,
    'app/src/main/res/layout/activity_kyc.xml': `<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android">
  <EditText android:id="@+id/et_ssn" android:inputType="text" android:hint="SSN" />
  <TextView android:id="@+id/tv_card" android:contentDescription="@{user.cardNumber}" />
</LinearLayout>`,
    'pages.json': '{"pages":[{"path":"pages/login/login"}]}',
    'pages/login/login.vue': `<template>
  <!-- FLAG_SECURE in comment does not count -->
  <input id="pwd" v-model="password" :aria-label="'Pass ' + password" />
</template>
<script setup>
// uni.setVisualEffectOnCapture({ visualEffect: 'hidden' })
const password = '';
</script>`,
  });

  const { report } = verifyA11yPrivacy({ projectDir: leaky });
  assert.equal(report.verdict, 'FAIL');
  const ap101 = report.suites.ap1xx.findings.filter((f) => f.code === 'AP101');
  const ap102 = report.suites.ap1xx.findings.filter((f) => f.code === 'AP102');
  assert.equal(ap101.length, 2); // WalletActivity + pages/login/login.vue
  assert.ok(ap102.length >= 5); // XML EditText + XML contentDescription + Compose TextField + Compose contentDescription + Vue input + Vue aria-label

  // Hardened counterpart passes cleanly
  const safe = makeTempDir(t);
  writeProjectFiles(safe, {
    'app/src/main/java/com/test/BaseSecureActivity.kt': `package com.test
import android.view.WindowManager
import androidx.activity.ComponentActivity
open class BaseSecureActivity : ComponentActivity() {
  fun harden() { window.addFlags(WindowManager.LayoutParams.FLAG_SECURE) }
}`,
    'app/src/main/java/com/test/WalletActivity.kt': `package com.test
import androidx.compose.material3.OutlinedTextField
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.invisibleToUser
import androidx.compose.ui.semantics.password
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.PasswordVisualTransformation
class WalletActivity : BaseSecureActivity()
@Composable
fun WalletCardForm(pin: String) {
  OutlinedTextField(
    value = pin,
    onValueChange = {},
    visualTransformation = PasswordVisualTransformation(),
    modifier = Modifier.semantics {
      password()
      invisibleToUser()
      contentDescription = "PIN input"
    },
  )
}`,
    'app/src/main/res/layout/activity_kyc.xml': `<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android">
  <EditText android:id="@+id/et_ssn" android:inputType="numberPassword" android:importantForAccessibility="no" android:hint="SSN" />
</LinearLayout>`,
    'pages.json': '{"pages":[{"path":"pages/login/login"}]}',
    'pages/login/login.vue': `<template>
  <input id="pwd" v-model="password" password="true" aria-hidden="true" aria-label="Password input" />
</template>
<script setup>
uni.setVisualEffectOnCapture({ visualEffect: 'hidden' });
</script>`,
  });
  const ok = verifyA11yPrivacy({ projectDir: safe });
  assert.equal(ok.report.verdict, 'PASS');
  assert.equal(ok.report.findingCount, 0);
});

test('AP201, AP202, AP301 detect dump PII, unmasked secret inputs, and MCP trace leaks with zero raw PII in reports', (t) => {
  const temp = makeTempDir(t);
  const dumpPath = join(temp, 'dump.xml');
  const tracePath = join(temp, 'trace.jsonl');

  const rawEmail = 'secret.user@privacy.invalid';
  const rawPan = '4111-1111-1111-1111';
  const rawToken = 'ghp_syntheticLeakToken987654';
  const rawOtp = '739104';
  const rawPhone = '+1-555-014-8821';
  const rawSsn = '123-45-6789';

  writeFileSync(dumpPath, `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" resource-id="com.app:id/tv_email" class="android.widget.TextView" text="${rawEmail}" content-desc="" clickable="false" enabled="true" password="false" bounds="[40,120][1000,220]" />
  <node index="1" resource-id="com.app:id/tv_phone" class="android.widget.TextView" text="${rawPhone}" content-desc="" clickable="false" enabled="true" password="false" bounds="[40,240][1000,340]" />
  <node index="2" resource-id="com.app:id/et_card" class="android.widget.EditText" text="${rawPan}" content-desc="" clickable="true" enabled="true" password="false" bounds="[40,360][1000,480]" />
  <node index="3" resource-id="com.app:id/tv_ssn" class="android.widget.TextView" text="${rawSsn}" content-desc="debug ${rawToken}" clickable="false" enabled="true" password="false" bounds="[40,500][1000,620]" />
  <node index="4" resource-id="com.app:id/et_otp_code" class="android.widget.EditText" text="${rawOtp}" content-desc="OTP" clickable="true" enabled="true" password="false" bounds="[40,640][500,760]" />
  <node index="5" resource-id="com.app:id/btn_ok" class="android.widget.Button" text="Continue" content-desc="Continue" clickable="true" enabled="true" password="false" bounds="[40,1900][1040,2060]" />
</hierarchy>`, 'utf8');

  writeFileSync(tracePath, [
    JSON.stringify({ type: 'meta', schema_version: '1.0' }),
    JSON.stringify({
      method: 'tools/call',
      request: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'agent_fill_checkout',
          arguments: { email: rawEmail, pan: '4111111111111111', otp: rawOtp },
        },
      },
      response: {
        jsonrpc: '2.0',
        id: 2,
        result: { isError: false, content: [{ type: 'text', text: `ok token=${rawToken}` }] },
      },
    }),
  ].join('\n'), 'utf8');

  const { report, scrubbedDumpXml } = verifyA11yPrivacy({
    dumpPath,
    tracePath,
    displayDumpPath: 'C:\\Users\\Alice\\dumps\\dump.xml',
    displayTracePath: '/home/bob/traces/trace.jsonl',
  });

  assert.equal(report.verdict, 'FAIL');
  assert.equal(report.modelCalls, 0);
  assert.equal(report.externalNetworkCalls, 0);

  const ap201 = report.suites.ap2xx.findings.filter((f) => f.code === 'AP201');
  const ap202 = report.suites.ap2xx.findings.filter((f) => f.code === 'AP202');
  const ap301 = report.suites.ap3xx.findings.filter((f) => f.code === 'AP301');
  assert.equal(ap201.length, 5); // email, phone, pan, ssn, token
  assert.equal(ap202.length, 1); // et_otp_code
  assert.equal(ap301.length, 4); // email, normalized PAN, otp, token in response
  assert.ok(ap301.every((f) => f.details.correlatedWithDump === true));

  // Verify ZERO raw PII/secrets and ZERO real OS usernames appear in JSON, Markdown, or HTML
  const md = renderPrivacyMarkdownReport(report);
  const html = renderPrivacyHtmlReport(report);
  for (const blob of [JSON.stringify(report), md, html]) {
    assert.doesNotMatch(blob, /secret\.user@privacy\.invalid|4111-1111-1111-1111|4111111111111111|ghp_syntheticLeakToken987654|739104|555-014-8821|123-45-6789|Alice|\/home\/bob/);
    assert.match(blob, /<USER_HOME>|&lt;USER_HOME&gt;/);
  }

  // Verify zero-script CSP HTML + inline pure-SVG heatmap + XSS escaping
  const xssReport = { ...report, targetName: 'xss-<script>alert(1)</script>' };
  const xssHtml = renderPrivacyHtmlReport(xssReport);
  assert.match(xssHtml, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'"/);
  assert.doesNotMatch(xssHtml, /<script[\s>]/i);
  assert.match(xssHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(html, /Exfiltrated to MCP Trace/);

  // Verify scrubbed XML is valid for TraceFreeze Mobile v5 AND preserves structure/bounds/clickable AND passes re-verification!
  assert.ok(scrubbedDumpXml);
  assert.doesNotMatch(scrubbedDumpXml, /secret\.user@privacy\.invalid|4111-1111-1111-1111|ghp_syntheticLeakToken987654|739104|555-014-8821|123-45-6789/);
  assert.match(scrubbedDumpXml, /&lt;REDACTED_PII&gt;/);

  const parsedV5 = parseUiAutomatorXml(scrubbedDumpXml, 'scrubbed');
  assert.equal(parsedV5.nodes.length, 6);
  assert.equal(parsedV5.nodes[0].text, '<REDACTED_PII>');
  assert.equal(parsedV5.nodes[0].boundsRaw, '[40,120][1000,220]');
  assert.equal(parsedV5.nodes[2].clickable, true);
  assert.equal(parsedV5.nodes[4].text, '<REDACTED_PII>');
  assert.equal(parsedV5.nodes[5].text, 'Continue');

  const scrubbedPath = join(temp, 'scrubbed.xml');
  writeFileSync(scrubbedPath, scrubbedDumpXml, 'utf8');
  const roundTrip = verifyA11yPrivacy({ dumpPath: scrubbedPath });
  assert.equal(roundTrip.report.verdict, 'PASS');
  assert.equal(roundTrip.report.findingCount, 0);
});

test('XML parser strictly rejects XXE, DOCTYPE, ENTITY, custom entities, CDATA, and malformed XML', () => {
  const xxeDoc = '<?xml version="1.0"?><!DOCTYPE hierarchy [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><hierarchy><node text="&xxe;" bounds="[0,0][10,10]"/></hierarchy>';
  assert.throws(() => parseSafeUiAutomatorXmlWithSpans(xxeDoc), (err) => err instanceof A11yPrivacyGateInputError && err.code === 'E_XXE_REJECTED');

  const customEntity = '<?xml version="1.0"?><hierarchy><node text="&lol;" bounds="[0,0][10,10]"/></hierarchy>';
  assert.throws(() => parseSafeUiAutomatorXmlWithSpans(customEntity), (err) => err instanceof A11yPrivacyGateInputError && err.code === 'E_XXE_REJECTED');

  const cdata = '<?xml version="1.0"?><hierarchy><![CDATA[abc]]></hierarchy>';
  assert.throws(() => parseSafeUiAutomatorXmlWithSpans(cdata), (err) => err instanceof A11yPrivacyGateInputError && err.code === 'E_MALFORMED_XML');

  const unclosed = '<?xml version="1.0"?><hierarchy><node text="x">';
  assert.throws(() => parseSafeUiAutomatorXmlWithSpans(unclosed), (err) => err instanceof A11yPrivacyGateInputError && err.code === 'E_MALFORMED_XML');
});

test('CLI verifies bundled synthetic fixtures, performs --scrub-dump round-trip, and enforces all safety/exit-2 guards', async (t) => {
  const temp = makeTempDir(t);

  // --version
  const ver = await runCli(['--version']);
  assert.equal(ver.code, 0);
  assert.equal(ver.stdout.trim(), `a11y-privacy-gate ${A11Y_PRIVACY_GATE_VERSION}`);

  // Hardened fixture -> exit 0, creates reports
  const passOut = join(temp, 'pass-out');
  const passRes = await runCli([
    'verify',
    '--project', 'examples/a11y-privacy/hardened-checkout',
    '--dump', 'examples/a11y-privacy/hardened-checkout/dump-hardened.xml',
    '--trace', 'examples/a11y-privacy/hardened-checkout/trace-hardened.jsonl',
    '--output', passOut,
  ]);
  assert.equal(passRes.code, 0, passRes.stderr);
  assert.match(passRes.stdout, /\[a11y-privacy-gate v0\.7\.0\] PASS/);
  assert.equal(existsSync(join(passOut, 'report.json')), true);
  assert.equal(existsSync(join(passOut, 'report.md')), true);
  assert.equal(existsSync(join(passOut, 'report.html')), true);
  const passJson = JSON.parse(readFileSync(join(passOut, 'report.json'), 'utf8'));
  assert.equal(passJson.verdict, 'PASS');
  assert.equal(passJson.findingCount, 0);
  assert.equal(passJson.modelCalls, 0);

  // Leaky fixture -> exit 1, emits reports + scrubbed dump
  const failOut = join(temp, 'fail-out');
  const scrubbedPath = join(temp, 'scrubbed-checkout.xml');
  const failRes = await runCli([
    'verify',
    '--project', 'examples/a11y-privacy/leaky-checkout',
    '--dump', 'examples/a11y-privacy/leaky-checkout/dump-leaky.xml',
    '--trace', 'examples/a11y-privacy/leaky-checkout/trace-leaky.jsonl',
    '--output', failOut,
    '--scrub-dump', scrubbedPath,
    '--format', 'json',
  ]);
  assert.equal(failRes.code, 1, failRes.stderr);
  const failJson = JSON.parse(failRes.stdout);
  assert.equal(failJson.verdict, 'FAIL');
  const codes = new Set(failJson.allFindings.map((f) => f.code));
  for (const code of ['AP101', 'AP102', 'AP201', 'AP202', 'AP301']) {
    assert.ok(codes.has(code), `Missing expected rule code ${code}`);
  }

  // Zero raw synthetic PII/tokens in stdout, report.json, report.md, report.html
  const failHtml = readFileSync(join(failOut, 'report.html'), 'utf8');
  const failMd = readFileSync(join(failOut, 'report.md'), 'utf8');
  for (const text of [failRes.stdout, failHtml, failMd]) {
    assert.doesNotMatch(text, /buyer\.demo@checkout\.invalid|4111-1111-1111-1111|ghp_syntheticPrivacyToken000000|904128|123-45-6789|555-019-2834/);
  }
  assert.match(failHtml, /script-src 'none'/);
  assert.doesNotMatch(failHtml, /<script[\s>]/i);
  assert.match(failHtml, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);

  // Scrubbed dump round-trip -> exit 0!
  const roundTripRes = await runCli(['verify', '--dump', scrubbedPath]);
  assert.equal(roundTripRes.code, 0, roundTripRes.stderr);
  assert.match(roundTripRes.stdout, /\[a11y-privacy-gate v0\.7\.0\] PASS/);

  // Markdown & HTML direct stdout formats
  const mdRes = await runCli(['verify', '--dump', scrubbedPath, '--format', 'markdown']);
  assert.equal(mdRes.code, 0);
  assert.match(mdRes.stdout, /^# a11y-privacy-gate v0\.7\.0 Report — PASS/m);

  const htmlRes = await runCli(['verify', '--dump', scrubbedPath, '--format', 'html']);
  assert.equal(htmlRes.code, 0);
  assert.match(htmlRes.stdout, /script-src 'none'/);

  // Create-only refusal -> exit 2 (E_OUTPUT_EXISTS) for both --output and --scrub-dump
  const existingEmpty = join(temp, 'existing-empty');
  mkdirSync(existingEmpty);
  const outExist = await runCli(['verify', '--dump', scrubbedPath, '--output', existingEmpty]);
  assert.equal(outExist.code, 2);
  assert.match(outExist.stderr, /E_OUTPUT_EXISTS/);

  const originalScrubbed = readFileSync(scrubbedPath, 'utf8');
  const scrubExist = await runCli(['verify', '--dump', 'examples/a11y-privacy/leaky-checkout/dump-leaky.xml', '--scrub-dump', scrubbedPath]);
  assert.equal(scrubExist.code, 2);
  assert.match(scrubExist.stderr, /E_OUTPUT_EXISTS/);
  assert.equal(readFileSync(scrubbedPath, 'utf8'), originalScrubbed);

  // XXE dump -> exit 2
  const xxePath = join(temp, 'xxe.xml');
  writeFileSync(xxePath, '<?xml version="1.0"?><!DOCTYPE hierarchy [<!ENTITY a "b">]><hierarchy/>', 'utf8');
  const xxeRes = await runCli(['verify', '--dump', xxePath]);
  assert.equal(xxeRes.code, 2);
  assert.match(xxeRes.stderr, /E_XXE_REJECTED/);

  // Path traversal -> exit 2
  const travRes = await runCli(['verify', '--dump', '../ai-app-regression/examples/a11y-privacy/hardened-checkout/dump-hardened.xml']);
  assert.equal(travRes.code, 2);
  assert.match(travRes.stderr, /E_PATH_TRAVERSAL/);

  // Oversized file cap -> exit 2
  const capRes = await runCli(['verify', '--dump', 'examples/a11y-privacy/hardened-checkout/dump-hardened.xml', '--max-file-bytes', '32']);
  assert.equal(capRes.code, 2);
  assert.match(capRes.stderr, /E_FILE_TOO_LARGE/);

  // Invalid CLI args -> exit 2
  assert.equal((await runCli(['bogus'])).code, 2);
  assert.equal((await runCli(['verify'])).code, 2);
  assert.equal((await runCli(['verify', '--scrub-dump', join(temp, 'x.xml'), '--project', 'examples/a11y-privacy/hardened-checkout'])).code, 2);
  assert.equal((await runCli(['verify', '--dump', scrubbedPath, '--format', 'xml'])).code, 2);

  // Symlink refusal -> exit 2 (skip only if OS denies symlink creation)
  const symDump = join(temp, 'symlink-dump.xml');
  let symOk = false;
  try {
    symlinkSync(scrubbedPath, symDump, 'file');
    symOk = true;
  } catch {
    symOk = false;
  }
  if (symOk) {
    const symRes = await runCli(['verify', '--dump', symDump]);
    assert.equal(symRes.code, 2);
    assert.match(symRes.stderr, /E_SYMLINK_REJECTED/);
  }
});

test('redacts Windows/macOS/Linux OS home paths across drives and blocks in-project symlink escapes', async (t) => {
  const temp = makeTempDir(t);
  const dumpPath = join(temp, 'clean.xml');
  writeFileSync(dumpPath, '<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0"><node text="Safe" bounds="[0,0][100,100]" /></hierarchy>', 'utf8');

  for (const rawPath of [
    'C:\\Users\\Alice\\repo\\dump.xml',
    'D:/Users/Charlie/work/dump.xml',
    '/Users/Dana/mobile/dump.xml',
    '/home/erin/ci/dump.xml',
  ]) {
    const { report } = verifyA11yPrivacy({ dumpPath, displayDumpPath: rawPath });
    const json = JSON.stringify(report);
    assert.doesNotMatch(json, /Alice|Charlie|Dana|erin/);
    assert.match(json, /<USER_HOME>/);
  }

  const projDir = join(temp, 'proj-sym');
  const outsideFile = join(temp, 'outside.kt');
  writeFileSync(outsideFile, 'class SecretActivity', 'utf8');
  writeProjectFiles(projDir, {
    'app/src/main/java/com/test/SafeActivity.kt': 'package com.test\nimport android.view.WindowManager\nclass SafeActivity { val f = WindowManager.LayoutParams.FLAG_SECURE }',
  });
  let linked = false;
  try {
    symlinkSync(outsideFile, join(projDir, 'app', 'Escape.kt'), 'file');
    linked = true;
  } catch {
    linked = false;
  }
  if (linked) {
    const escRes = await runCli(['verify', '--project', projDir]);
    assert.equal(escRes.code, 2);
    assert.match(escRes.stderr, /E_SYMLINK_ESCAPE/);
  }
});
