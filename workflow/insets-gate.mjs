import {
  constants as fsConstants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  parse as parsePath,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CONTRACT_V5_VERSION, validateContractV5 } from './tracefreeze-android.mjs';
import { redactText, redactValue } from './tracefreeze-v4.mjs';

export const INSETS_GATE_VERSION = '0.6.0';
export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_FILES = 2000;

const SEVERITY_RANK = { LOW: 1, MEDIUM: 2, HIGH: 3 };

const IGNORED_DIRS = new Set([
  '.git',
  '.gradle',
  '.idea',
  '.cxx',
  '.hbuilderx',
  'node_modules',
  'build',
  'dist',
  'out',
  'unpackage',
  'artifacts',
  'coverage',
  '__pycache__',
]);

const TEXT_EXTENSIONS = new Set([
  '.xml',
  '.kt',
  '.kts',
  '.java',
  '.gradle',
  '.toml',
  '.json',
  '.vue',
  '.uvue',
]);

export class InsetsGateInputError extends Error {
  constructor(message, code = 'E_INPUT') {
    super(message);
    this.name = 'InsetsGateInputError';
    this.code = code;
  }
}

// ============================================================================
// Safe Filesystem & Path Traversal / Symlink Escape Guards
// ============================================================================

function toPosix(p) {
  return String(p ?? '').replace(/\\/g, '/');
}

function hasPathTraversalSegment(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  return rawPath.split(/[\\/]+/).some((part) => part === '..');
}

function isPathInsideRoot(candidateReal, realRoot) {
  const normCandidate = process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal;
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  if (normCandidate === normRoot) return true;
  const rootPrefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCandidate.startsWith(rootPrefix);
}

function assertNoSymlinkPath(rawPath, label, { mustExist = true, expectDir = false, expectFile = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new InsetsGateInputError(`${label} path must be a non-empty string.`, 'E_USAGE');
  }
  if (rawPath.includes('\u0000')) {
    throw new InsetsGateInputError(`${label} path contains a null byte.`, 'E_PATH_INVALID');
  }
  if (hasPathTraversalSegment(rawPath)) {
    throw new InsetsGateInputError(
      `${label} path rejects ".." traversal segments: ${redactText(rawPath).text}`,
      'E_PATH_TRAVERSAL',
    );
  }

  const resolved = resolve(rawPath);
  const root = parsePath(resolved).root;
  const relativeRemainder = isAbsolute(rawPath)
    ? resolved.slice(root.length)
    : rawPath.replace(/^[.][\\/]/, '');
  const baseDir = isAbsolute(rawPath) ? root : process.cwd();
  const segments = relativeRemainder.split(/[\\/]+/).filter((s) => s.length > 0 && s !== '.');

  let current = baseDir;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]);
    const isLast = i === segments.length - 1;
    let st;
    try {
      st = lstatSync(current);
    } catch (error) {
      if (error.code === 'ENOENT' && !mustExist) {
        return resolved;
      }
      if (error.code === 'ENOENT') {
        throw new InsetsGateInputError(
          `${label} path not found: ${redactText(rawPath).text}`,
          expectDir ? 'E_DIR_NOT_FOUND' : 'E_FILE_NOT_FOUND',
        );
      }
      throw new InsetsGateInputError(
        `Cannot stat ${label} path "${redactText(rawPath).text}": ${error.code ?? error.message}`,
        'E_FILE_READ',
      );
    }
    if (st.isSymbolicLink()) {
      throw new InsetsGateInputError(
        `${label} rejects symlink/reparse point: ${redactText(current).text}`,
        'E_SYMLINK_REJECTED',
      );
    }
    if (isLast && expectDir && !st.isDirectory()) {
      throw new InsetsGateInputError(
        `${label} must be a directory: ${redactText(rawPath).text}`,
        'E_NOT_DIRECTORY',
      );
    }
    if (isLast && expectFile && !st.isFile()) {
      throw new InsetsGateInputError(
        `${label} must be a regular file: ${redactText(rawPath).text}`,
        'E_NOT_REGULAR_FILE',
      );
    }
  }

  if (mustExist) {
    let targetStat;
    try {
      targetStat = lstatSync(resolved);
    } catch (error) {
      throw new InsetsGateInputError(
        `${label} path not found: ${redactText(rawPath).text} (${error.code ?? error.message})`,
        expectDir ? 'E_DIR_NOT_FOUND' : 'E_FILE_NOT_FOUND',
      );
    }
    if (targetStat.isSymbolicLink()) {
      throw new InsetsGateInputError(
        `${label} rejects symlink/reparse point: ${redactText(resolved).text}`,
        'E_SYMLINK_REJECTED',
      );
    }
    if (expectDir && !targetStat.isDirectory()) {
      throw new InsetsGateInputError(
        `${label} must be a directory: ${redactText(rawPath).text}`,
        'E_NOT_DIRECTORY',
      );
    }
    if (expectFile && !targetStat.isFile()) {
      throw new InsetsGateInputError(
        `${label} must be a regular file: ${redactText(rawPath).text}`,
        'E_NOT_REGULAR_FILE',
      );
    }
    try {
      const parentDir = dirname(resolved);
      if (parentDir !== resolved) {
        const parentReal = realpathSync(parentDir);
        const targetReal = realpathSync(resolved);
        const expected = join(parentReal, resolved.slice(parentDir.length).replace(/^[\\/]+/, ''));
        if (
          process.platform === 'win32'
            ? targetReal.toLowerCase() !== expected.toLowerCase()
            : targetReal !== expected
        ) {
          throw new InsetsGateInputError(
            `${label} rejects symlink/reparse point target mismatch: ${redactText(rawPath).text}`,
            'E_SYMLINK_REJECTED',
          );
        }
      }
    } catch (error) {
      if (error instanceof InsetsGateInputError) throw error;
      throw new InsetsGateInputError(
        `Cannot resolve ${label} path "${redactText(rawPath).text}": ${error.code ?? error.message}`,
        'E_FILE_READ',
      );
    }
  }

  return resolved;
}

function readSafeProjectFile(fullPath, realRoot, maxFileBytes) {
  let fd = null;
  try {
    const targetReal = realpathSync(fullPath);
    if (!isPathInsideRoot(targetReal, realRoot)) {
      throw new InsetsGateInputError(
        `Symlink/reparse escape outside project root rejected: ${redactText(fullPath).text}`,
        'E_SYMLINK_ESCAPE',
      );
    }
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(fullPath, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { skipped: 'not_regular_file' };
    if (stat.size > maxFileBytes) {
      return { skipped: 'exceeds_max_file_bytes', bytes: stat.size };
    }
    const buffer = readFileSync(fd);
    if (buffer.length > maxFileBytes) {
      return { skipped: 'exceeds_max_file_bytes', bytes: buffer.length };
    }
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
      return { skipped: 'invalid_utf8', bytes: buffer.length };
    }
    return { skipped: null, bytes: buffer.length, text: text.replace(/^\uFEFF/, '') };
  } catch (error) {
    if (error instanceof InsetsGateInputError) throw error;
    if (error.code === 'ELOOP') {
      throw new InsetsGateInputError(
        `Symlink rejected while reading project file: ${redactText(fullPath).text}`,
        'E_SYMLINK_ESCAPE',
      );
    }
    throw new InsetsGateInputError(
      `Could not read project file "${redactText(fullPath).text}": ${error.code ?? error.message}`,
      'E_FILE_READ',
    );
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function collectProjectFiles(projectDir, { maxFileBytes = DEFAULT_MAX_FILE_BYTES, maxFiles = DEFAULT_MAX_FILES } = {}) {
  const resolvedRoot = assertNoSymlinkPath(projectDir, 'project', { mustExist: true, expectDir: true });
  const realRoot = realpathSync(resolvedRoot);

  const files = [];
  const skippedOversizedFiles = [];
  const skippedSymlinks = [];
  let truncatedByMaxFiles = false;

  const walk = (currentDir, depth = 0) => {
    if (depth > 32) return;
    let entries;
    try {
      entries = readdirSync(currentDir).sort();
    } catch (error) {
      throw new InsetsGateInputError(
        `Cannot list directory "${redactText(currentDir).text}": ${error.code ?? error.message}`,
        'E_FILE_READ',
      );
    }

    for (const entry of entries) {
      if (files.length >= maxFiles) {
        truncatedByMaxFiles = true;
        return;
      }
      const fullPath = join(currentDir, entry);
      const relPath = toPosix(relative(resolvedRoot, fullPath));

      let st;
      try {
        st = lstatSync(fullPath);
      } catch (error) {
        throw new InsetsGateInputError(
          `Cannot stat "${redactText(relPath).text}": ${error.code ?? error.message}`,
          'E_FILE_READ',
        );
      }

      if (st.isSymbolicLink()) {
        let linkReal;
        try {
          linkReal = realpathSync(fullPath);
        } catch {
          throw new InsetsGateInputError(
            `Symlink escape or broken symlink inside project rejected: ${redactText(relPath).text}`,
            'E_SYMLINK_ESCAPE',
          );
        }
        if (!isPathInsideRoot(linkReal, realRoot)) {
          throw new InsetsGateInputError(
            `Symlink escape outside project root rejected: ${redactText(relPath).text}`,
            'E_SYMLINK_ESCAPE',
          );
        }
        skippedSymlinks.push(relPath);
        continue;
      }

      if (st.isDirectory()) {
        if (IGNORED_DIRS.has(entry)) continue;
        const dirReal = realpathSync(fullPath);
        if (!isPathInsideRoot(dirReal, realRoot)) {
          throw new InsetsGateInputError(
            `Directory reparse escape outside project root rejected: ${redactText(relPath).text}`,
            'E_SYMLINK_ESCAPE',
          );
        }
        walk(fullPath, depth + 1);
        continue;
      }

      if (!st.isFile()) continue;
      const ext = extname(entry).toLowerCase();
      if (!TEXT_EXTENSIONS.has(ext)) continue;

      const readRes = readSafeProjectFile(fullPath, realRoot, maxFileBytes);
      if (readRes.skipped === 'exceeds_max_file_bytes') {
        skippedOversizedFiles.push({ path: relPath, bytes: readRes.bytes });
        continue;
      }
      if (readRes.skipped) continue;

      files.push({
        relPath,
        fullPath,
        name: entry,
        ext,
        bytes: readRes.bytes,
        text: readRes.text,
      });
    }
  };

  walk(resolvedRoot, 0);

  return {
    resolvedRoot,
    realRoot,
    files,
    skippedOversizedFiles,
    skippedSymlinks,
    truncatedByMaxFiles,
  };
}

// ============================================================================
// Comment Strippers & Source Helpers (Line-Number Preserving)
// ============================================================================

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLine(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function preserveNewlines(chunk) {
  return chunk.replace(/[^\n]/g, ' ');
}

export function stripXmlComments(src) {
  return String(src ?? '').replace(/<!--[\s\S]*?-->/g, preserveNewlines);
}

export function stripCStyleComments(src) {
  const s = String(src ?? '');
  const len = s.length;
  let out = '';
  let i = 0;
  while (i < len) {
    const ch = s[i];
    const next = s[i + 1];
    // Kotlin triple-quoted raw string
    if (ch === '"' && next === '"' && s[i + 2] === '"') {
      const end = s.indexOf('"""', i + 3);
      if (end === -1) {
        out += s.slice(i);
        break;
      }
      out += s.slice(i, end + 3);
      i = end + 3;
      continue;
    }
    // Single or double quoted string
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (s[j] === '\\') {
          j += 2;
          continue;
        }
        if (s[j] === quote) {
          j += 1;
          break;
        }
        if (s[j] === '\n' && quote === "'") break;
        j += 1;
      }
      out += s.slice(i, j);
      i = j;
      continue;
    }
    // Line comment
    if (ch === '/' && next === '/') {
      let j = i + 2;
      while (j < len && s[j] !== '\n') j += 1;
      out += ' '.repeat(j - i);
      i = j;
      continue;
    }
    // Block comment (supports Kotlin nested /* /* */ */)
    if (ch === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < len && depth > 0) {
        if (s[j] === '/' && s[j + 1] === '*') {
          depth += 1;
          j += 2;
          continue;
        }
        if (s[j] === '*' && s[j + 1] === '/') {
          depth -= 1;
          j += 2;
          continue;
        }
        j += 1;
      }
      out += preserveNewlines(s.slice(i, j));
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function stripJsonComments(src) {
  const s = String(src ?? '');
  const len = s.length;
  let out = '';
  let i = 0;
  while (i < len) {
    const ch = s[i];
    const next = s[i + 1];
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (s[j] === '\\') {
          j += 2;
          continue;
        }
        if (s[j] === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      out += s.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '/' && next === '/') {
      let j = i + 2;
      while (j < len && s[j] !== '\n') j += 1;
      out += ' '.repeat(j - i);
      i = j;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = s.indexOf('*/', i + 2);
      const stop = end === -1 ? len : end + 2;
      out += preserveNewlines(s.slice(i, stop));
      i = stop;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readBalanced(src, openIdx, openChar, closeChar) {
  if (src[openIdx] !== openChar) return null;
  const len = src.length;
  let depth = 0;
  let i = openIdx;
  while (i < len) {
    const ch = src[i];
    if (ch === '"' && src[i + 1] === '"' && src[i + 2] === '"') {
      const end = src.indexOf('"""', i + 3);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < len) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === q) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return { start: openIdx, end: i, inner: src.slice(openIdx + 1, i) };
      }
    }
    i += 1;
  }
  return null;
}

function skipWs(src, idx) {
  let i = idx;
  while (i < src.length && /\s/.test(src[i])) i += 1;
  return i;
}

// ============================================================================
// Project Classification & Metadata Extraction
// ============================================================================

function classifyProjectFiles(files) {
  const gradleFiles = [];
  const tomlFiles = [];
  const manifestFiles = [];
  const styleFiles = [];
  const layoutFiles = [];
  const kotlinJavaFiles = [];
  const pagesJsonFiles = [];
  const uniManifestFiles = [];
  const vueFiles = [];

  for (const file of files) {
    const p = file.relPath;
    const base = file.name.toLowerCase();

    if (base === 'build.gradle' || base === 'build.gradle.kts') {
      gradleFiles.push(file);
    } else if (base === 'libs.versions.toml') {
      tomlFiles.push(file);
    } else if (file.name === 'AndroidManifest.xml') {
      manifestFiles.push(file);
    } else if (/(?:^|\/)res\/values[^/]*\/[^/]+\.xml$/i.test(p)) {
      if (/styles|themes/i.test(base) || /<style\b/i.test(file.text)) {
        styleFiles.push(file);
      }
    } else if (/(?:^|\/)res\/layout[^/]*\/[^/]+\.xml$/i.test(p)) {
      layoutFiles.push(file);
    } else if (file.ext === '.kt' || file.ext === '.java') {
      kotlinJavaFiles.push(file);
    } else if (base === 'pages.json') {
      pagesJsonFiles.push(file);
    } else if (base === 'manifest.json' && /uni-app|app-plus|mp-weixin|vueVersion/i.test(file.text)) {
      uniManifestFiles.push(file);
    } else if (file.ext === '.vue' || file.ext === '.uvue') {
      vueFiles.push(file);
    }
  }

  return {
    gradleFiles,
    tomlFiles,
    manifestFiles,
    styleFiles,
    layoutFiles,
    kotlinJavaFiles,
    pagesJsonFiles,
    uniManifestFiles,
    vueFiles,
  };
}

function parseVersionCatalog(tomlFiles) {
  const versions = new Map();
  for (const file of tomlFiles) {
    let inVersions = false;
    for (const rawLine of file.text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;
      if (line.startsWith('[')) {
        inVersions = /^\[versions\]$/i.test(line);
        continue;
      }
      if (!inVersions) continue;
      const m = line.match(/^([A-Za-z0-9_-]+)\s*=\s*["']?(\d+)["']?/);
      if (m) {
        const key = m[1].replace(/-([a-z])/gi, (_, c) => c.toUpperCase());
        versions.set(m[1], Number.parseInt(m[2], 10));
        versions.set(key, Number.parseInt(m[2], 10));
      }
    }
  }
  return versions;
}

function extractAndroidProjectMetadata(classified) {
  const versionMap = parseVersionCatalog(classified.tomlFiles);
  let targetSdk = null;
  let compileSdk = null;
  let applicationId = null;
  let hasCompose = false;

  for (const file of classified.gradleFiles) {
    const clean = stripCStyleComments(file.text);

    const targetMatches = [
      ...clean.matchAll(/\btargetSdk(?:Version)?\s*(?:=|\()?\s*(\d+)\s*\)?/g),
      ...clean.matchAll(/\btargetSdk(?:Version)?\s*(?:=|\()?\s*libs\.versions\.([A-Za-z0-9_.-]+)\.get\(\)/g),
    ];
    for (const m of targetMatches) {
      const val = /^\d+$/.test(m[1]) ? Number.parseInt(m[1], 10) : (versionMap.get(m[1]) ?? null);
      if (Number.isInteger(val) && (targetSdk === null || val > targetSdk)) {
        targetSdk = val;
      }
    }

    const compileMatches = [
      ...clean.matchAll(/\bcompileSdk(?:Version)?\s*(?:=|\()?\s*(\d+)\s*\)?/g),
      ...clean.matchAll(/\bcompileSdk(?:Version)?\s*(?:=|\()?\s*libs\.versions\.([A-Za-z0-9_.-]+)\.get\(\)/g),
    ];
    for (const m of compileMatches) {
      const val = /^\d+$/.test(m[1]) ? Number.parseInt(m[1], 10) : (versionMap.get(m[1]) ?? null);
      if (Number.isInteger(val) && (compileSdk === null || val > compileSdk)) {
        compileSdk = val;
      }
    }

    if (!applicationId) {
      const appMatch = clean.match(/\bapplicationId\s*(?:=|\s)\s*["']([A-Za-z0-9_.-]+)["']/);
      const nsMatch = clean.match(/\bnamespace\s*(?:=|\s)\s*["']([A-Za-z0-9_.-]+)["']/);
      applicationId = appMatch?.[1] ?? nsMatch?.[1] ?? null;
    }

    if (/\bcompose\s*=\s*true\b|\bandroidx\.compose\b/i.test(clean)) {
      hasCompose = true;
    }
  }

  for (const file of classified.manifestFiles) {
    const clean = stripXmlComments(file.text);
    if (!applicationId) {
      const pkgMatch = clean.match(/<manifest\b[^>]*\bpackage\s*=\s*["']([A-Za-z0-9_.-]+)["']/);
      if (pkgMatch) applicationId = pkgMatch[1];
    }
    const sdkMatch = clean.match(/android:targetSdkVersion\s*=\s*["'](\d+)["']/);
    if (sdkMatch) {
      const val = Number.parseInt(sdkMatch[1], 10);
      if (targetSdk === null || val > targetSdk) targetSdk = val;
    }
  }

  for (const file of classified.kotlinJavaFiles) {
    if (file.ext === '.kt' && (/\b@Composable\b/.test(file.text) || /\bandroidx\.compose\b/.test(file.text))) {
      hasCompose = true;
      break;
    }
  }

  const hasAndroid =
    classified.gradleFiles.length > 0 ||
    classified.manifestFiles.length > 0 ||
    classified.styleFiles.length > 0 ||
    classified.layoutFiles.length > 0 ||
    classified.kotlinJavaFiles.some((f) => /\b(?:Activity|Fragment|AppCompatActivity|ComponentActivity|@Composable|WindowInsets|setContentView)\b/.test(f.text));

  const hasUniApp =
    classified.pagesJsonFiles.length > 0 ||
    classified.uniManifestFiles.length > 0;

  return {
    targetSdk,
    compileSdk,
    applicationId,
    hasAndroid,
    hasCompose,
    hasUniApp,
  };
}

// ============================================================================
// Source Indexing (Activities, Insets Handling, Layout Bindings)
// ============================================================================

const RE_MODERN_IME_INSETS =
  /\b(?:WindowInsetsCompat\.Type\.ime|WindowInsets\.Type\.ime|imePadding|WindowInsets\.ime|imeNestedScroll|WindowInsetsAnimationCompat)\b/;

const RE_WINDOW_INSETS_LISTENER =
  /\b(?:setOnApplyWindowInsetsListener|WindowInsetsCompat|doOnApplyWindowInsets|OnApplyWindowInsetsListener|applySystemBarInsets|applyWindowInsets)\b/;

const RE_EDGE_TO_EDGE_ENABLE =
  /\b(?:enableEdgeToEdge\s*\(|WindowCompat\.setDecorFitsSystemWindows\s*\([^)]*,\s*false\s*\))/;

const RE_COMPOSE_INSET_MODIFIER =
  /\b(?:windowInsetsPadding|safeDrawingPadding|safeContentPadding|safeGesturesPadding|systemBarsPadding|statusBarsPadding|navigationBarsPadding|imePadding|displayCutoutPadding|captionBarPadding|consumeWindowInsets)\b/;

function indexKotlinJavaSources(kotlinJavaFiles) {
  const indexed = [];
  for (const file of kotlinJavaFiles) {
    const stripped = stripCStyleComments(file.text);
    const lineStarts = buildLineStarts(stripped);
    const pkgMatch = stripped.match(/^\s*package\s+([A-Za-z0-9_.]+)/m);
    const pkg = pkgMatch?.[1] ?? '';
    const classes = [];
    for (const m of stripped.matchAll(/\b(?:open\s+|abstract\s+|final\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*<[^>]*>)?\s*(?:\([^)]*\))?\s*(?::|\bextends\b)?\s*([A-Za-z0-9_.,\s<>()]*)/g)) {
      const name = m[1];
      const supers = (m[2] ?? '').trim();
      const fqcn = pkg ? `${pkg}.${name}` : name;
      classes.push({
        name,
        fqcn,
        supers,
        line: offsetToLine(lineStarts, m.index),
      });
    }

    const layoutRefs = new Set();
    for (const m of stripped.matchAll(/\bR\.layout\.([A-Za-z0-9_]+)\b/g)) {
      layoutRefs.add(m[1]);
    }
    for (const m of stripped.matchAll(/\b([A-Z][A-Za-z0-9_]*)Binding\b/g)) {
      const snake = m[1].replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      layoutRefs.add(snake);
    }

    indexed.push({
      file,
      stripped,
      lineStarts,
      pkg,
      classes,
      layoutRefs,
      hasModernImeInsets: RE_MODERN_IME_INSETS.test(stripped),
      hasWindowInsetsListener: RE_WINDOW_INSETS_LISTENER.test(stripped),
      hasEdgeToEdgeEnable: RE_EDGE_TO_EDGE_ENABLE.test(stripped),
      hasComposeInsets: RE_COMPOSE_INSET_MODIFIER.test(stripped),
      isCompose: /\b@Composable\b|\bandroidx\.compose\b|\bsetContent\s*\{/.test(stripped),
    });
  }
  return indexed;
}

function parseManifestActivities(manifestFiles, applicationId) {
  const activities = [];
  for (const file of manifestFiles) {
    const stripped = stripXmlComments(file.text);
    const lineStarts = buildLineStarts(stripped);
    const pkgMatch = stripped.match(/<manifest\b[^>]*\bpackage\s*=\s*["']([^"']+)["']/);
    const manifestPkg = pkgMatch?.[1] ?? applicationId ?? '';

    const re = /<activity\b([\s\S]*?)(?:\/>|>([\s\S]*?)<\/activity>)/g;
    for (const m of stripped.matchAll(re)) {
      const openAttrs = m[1] ?? '';
      const body = m[2] ?? '';
      const line = offsetToLine(lineStarts, m.index);
      const nameMatch = openAttrs.match(/android:name\s*=\s*["']([^"']+)["']/);
      const softInputMatch = openAttrs.match(/android:windowSoftInputMode\s*=\s*["']([^"']+)["']/);
      const rawName = nameMatch?.[1] ?? '';
      let fqcn = rawName;
      if (rawName.startsWith('.') && manifestPkg) fqcn = `${manifestPkg}${rawName}`;
      else if (rawName && !rawName.includes('.') && manifestPkg) fqcn = `${manifestPkg}.${rawName}`;
      const simpleName = rawName.split('.').pop() || rawName;
      const isLauncher =
        /android\.intent\.action\.MAIN/.test(body) ||
        /android\.intent\.category\.LAUNCHER/.test(body);

      activities.push({
        file,
        line,
        rawName,
        fqcn,
        simpleName,
        softInputMode: softInputMatch?.[1] ?? null,
        isLauncher,
      });
    }
  }
  return activities;
}

function findSourceForActivity(activity, sourceIndex) {
  const candidates = sourceIndex.filter((src) =>
    src.classes.some(
      (c) =>
        (activity.fqcn && c.fqcn === activity.fqcn) ||
        (activity.simpleName && c.name === activity.simpleName),
    ),
  );
  if (candidates.length > 0) return candidates[0];
  if (activity.simpleName) {
    return sourceIndex.find((src) => basename(src.file.relPath, src.file.ext) === activity.simpleName) ?? null;
  }
  return null;
}

function hasInheritedEdgeToEdge(srcEntry, sourceIndex, visited = new Set()) {
  if (!srcEntry) return false;
  if (srcEntry.hasEdgeToEdgeEnable) return true;
  if (visited.has(srcEntry.file.relPath)) return false;
  visited.add(srcEntry.file.relPath);
  for (const cls of srcEntry.classes) {
    const superTokens = cls.supers.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
    for (const token of superTokens) {
      const parentSrc = sourceIndex.find((s) => s.classes.some((c) => c.name === token));
      if (parentSrc && hasInheritedEdgeToEdge(parentSrc, sourceIndex, visited)) {
        return true;
      }
    }
  }
  return false;
}

// ============================================================================
// Rule Suite IG1xx: Android 16 (API 36) Dead-Switch & Manifest/Theme Traps
// ============================================================================

function evaluateIG1xx({ classified, metadata, sourceIndex, activities }) {
  const findings = [];
  const targetSdk = metadata.targetSdk;

  // IG101 (HIGH): android:windowOptOutEdgeToEdgeEnforcement="true" in styles/themes
  for (const file of classified.styleFiles) {
    const stripped = stripXmlComments(file.text);
    const lineStarts = buildLineStarts(stripped);
    const itemRe = /<item\b([^>]*\bname\s*=\s*["'](?:android:)?windowOptOutEdgeToEdgeEnforcement["'][^>]*)>([\s\S]*?)<\/item>/gi;
    for (const m of stripped.matchAll(itemRe)) {
      const val = (m[2] ?? '').trim().toLowerCase();
      if (val === 'true') {
        const line = offsetToLine(lineStarts, m.index);
        const sdkNote = targetSdk !== null
          ? `targetSdk=${targetSdk}`
          : 'Android 16 (API 36)';
        findings.push({
          suite: 'IG1xx',
          code: 'IG101',
          severity: 'HIGH',
          file: file.relPath,
          line,
          target: `${file.relPath}:${line}`,
          message: `Dead-switch android:windowOptOutEdgeToEdgeEnforcement="true" detected (${sdkNote}): deprecated in API 35 and silently ignored on Android 16 (API 36), causing unpadded system-bar collisions.`,
          details: {
            attribute: 'android:windowOptOutEdgeToEdgeEnforcement',
            value: 'true',
            targetSdk,
          },
        });
      }
    }
  }

  // IG102 (MEDIUM): adjustResize without modern IME insets in AndroidManifest.xml
  const projectHasModernIme = sourceIndex.some((s) => s.hasModernImeInsets);
  for (const act of activities) {
    if (!act.softInputMode || !/\badjustResize\b/.test(act.softInputMode)) continue;
    const actSrc = findSourceForActivity(act, sourceIndex);
    const hasImeHandling = actSrc ? actSrc.hasModernImeInsets : projectHasModernIme;
    if (!hasImeHandling) {
      findings.push({
        suite: 'IG1xx',
        code: 'IG102',
        severity: 'MEDIUM',
        file: act.file.relPath,
        line: act.line,
        target: `${act.file.relPath}:${act.line}`,
        message: `Activity "${act.rawName || act.simpleName}" uses legacy android:windowSoftInputMode="${act.softInputMode}" without WindowInsetsCompat.Type.ime() or Compose imePadding() handling.`,
        details: {
          activity: act.fqcn || act.rawName,
          windowSoftInputMode: act.softInputMode,
          sourceFile: actSrc?.file.relPath ?? null,
        },
      });
    }
  }

  // IG102 (MEDIUM): deprecated SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN / SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
  const legacyUiFlagRe = /\b(SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN|SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION)\b/g;
  for (const src of sourceIndex) {
    for (const m of src.stripped.matchAll(legacyUiFlagRe)) {
      const line = offsetToLine(src.lineStarts, m.index);
      findings.push({
        suite: 'IG1xx',
        code: 'IG102',
        severity: 'MEDIUM',
        file: src.file.relPath,
        line,
        target: `${src.file.relPath}:${line}`,
        message: `Deprecated legacy flag "${m[1]}" detected; replace with enableEdgeToEdge() / WindowCompat.setDecorFitsSystemWindows(window, false) and WindowInsetsCompat.`,
        details: { flag: m[1] },
      });
    }
  }

  // IG103 (MEDIUM): android:fitsSystemWindows="false" in styles/themes or XML layouts without inset listener
  for (const file of classified.styleFiles) {
    const stripped = stripXmlComments(file.text);
    const lineStarts = buildLineStarts(stripped);
    const fswRe = /<item\b[^>]*\bname\s*=\s*["']android:fitsSystemWindows["'][^>]*>\s*false\s*<\/item>/gi;
    for (const m of stripped.matchAll(fswRe)) {
      const line = offsetToLine(lineStarts, m.index);
      findings.push({
        suite: 'IG1xx',
        code: 'IG103',
        severity: 'MEDIUM',
        file: file.relPath,
        line,
        target: `${file.relPath}:${line}`,
        message: `Theme sets android:fitsSystemWindows="false"; ensure WindowInsetsCompat / Compose inset padding is explicitly applied to prevent edge-to-edge overlap.`,
        details: { attribute: 'android:fitsSystemWindows', value: 'false' },
      });
    }
  }

  for (const file of classified.layoutFiles) {
    const stripped = stripXmlComments(file.text);
    const lineStarts = buildLineStarts(stripped);
    const layoutName = basename(file.relPath, '.xml');
    const linkedSources = sourceIndex.filter((s) => s.layoutRefs.has(layoutName));
    const hasListener = linkedSources.some((s) => s.hasWindowInsetsListener);
    if (!hasListener) {
      const fswAttrRe = /\bandroid:fitsSystemWindows\s*=\s*["']false["']/gi;
      for (const m of stripped.matchAll(fswAttrRe)) {
        const line = offsetToLine(lineStarts, m.index);
        findings.push({
          suite: 'IG1xx',
          code: 'IG103',
          severity: 'MEDIUM',
          file: file.relPath,
          line,
          target: `${file.relPath}:${line}`,
          message: `Layout "${file.relPath}" sets android:fitsSystemWindows="false" without a corresponding setOnApplyWindowInsetsListener / WindowInsetsCompat handler.`,
          details: { layout: layoutName, attribute: 'android:fitsSystemWindows', value: 'false' },
        });
      }
    }
  }

  // IG103 (MEDIUM): Launcher/Main Activity targeting API 35/36 missing enableEdgeToEdge() / WindowCompat.setDecorFitsSystemWindows(..., false)
  const appliesToEdgeToEdgeSdk = targetSdk === null || targetSdk >= 35;
  if (appliesToEdgeToEdgeSdk) {
    const launcherActivities = activities.filter((a) => a.isLauncher);
    const checkedFiles = new Set();

    for (const act of launcherActivities) {
      const actSrc = findSourceForActivity(act, sourceIndex);
      if (!actSrc) continue;
      checkedFiles.add(actSrc.file.relPath);
      if (!hasInheritedEdgeToEdge(actSrc, sourceIndex)) {
        const cls = actSrc.classes.find((c) => c.name === act.simpleName) ?? actSrc.classes[0];
        const line = cls?.line ?? 1;
        findings.push({
          suite: 'IG1xx',
          code: 'IG103',
          severity: 'MEDIUM',
          file: actSrc.file.relPath,
          line,
          target: `${actSrc.file.relPath}:${line}`,
          message: `Launcher Activity "${act.simpleName || act.rawName}" (targetSdk=${targetSdk ?? '35+'}) does not call enableEdgeToEdge() or WindowCompat.setDecorFitsSystemWindows(window, false).`,
          details: {
            activity: act.fqcn || act.rawName,
            targetSdk,
          },
        });
      }
    }

    // Fallback when no AndroidManifest launcher was found, check MainActivity.* directly
    if (launcherActivities.length === 0) {
      for (const src of sourceIndex) {
        if (checkedFiles.has(src.file.relPath)) continue;
        const mainCls = src.classes.find((c) => /MainActivity$/i.test(c.name) && /Activity\b/.test(c.supers));
        if (mainCls && !hasInheritedEdgeToEdge(src, sourceIndex)) {
          findings.push({
            suite: 'IG1xx',
            code: 'IG103',
            severity: 'MEDIUM',
            file: src.file.relPath,
            line: mainCls.line,
            target: `${src.file.relPath}:${mainCls.line}`,
            message: `Main Activity "${mainCls.name}" (targetSdk=${targetSdk ?? '35+'}) does not call enableEdgeToEdge() or WindowCompat.setDecorFitsSystemWindows(window, false).`,
            details: {
              activity: mainCls.fqcn,
              targetSdk,
            },
          });
        }
      }
    }
  }

  return findings;
}

// ============================================================================
// Rule Suite IG2xx: Native XML / Jetpack Compose / uni-app Missing Insets
// ============================================================================

const RE_TOP_BAR_TAG = /(?:^|\.)(?:MaterialToolbar|Toolbar|AppBarLayout|CollapsingToolbarLayout)$/;
const RE_BOTTOM_NAV_FAB_TAG = /(?:^|\.)(?:BottomNavigationView|NavigationBarView|FloatingActionButton|ExtendedFloatingActionButton|BottomAppBar)$/;
const RE_BOTTOM_ANCHORED_ATTR =
  /(?:\bandroid:layout_alignParentBottom\s*=\s*["']true["']|\bapp:layout_constraintBottom_toBottomOf\s*=\s*["']parent["']|\bandroid:layout_gravity\s*=\s*["'][^"']*\bbottom\b[^"']*["'])/i;
const RE_XML_INSET_HANDLED_ATTR =
  /(?:\bandroid:fitsSystemWindows\s*=\s*["']true["']|\bapp:(?:padding|margin)(?:Top|Bottom)SystemWindowInsets\s*=\s*["']true["'])/i;

function extractAndroidId(attrStr) {
  const m = attrStr.match(/\bandroid:id\s*=\s*["']@\+?id\/([A-Za-z0-9_]+)["']/);
  return m ? m[1] : null;
}

function extractXmlAttr(attrStr, attrName) {
  const m = attrStr.match(new RegExp(`\\b${escapeRegex(attrName)}\\s*=\\s*["']([^"']*)["']`));
  return m ? m[1] : null;
}

function evaluateIG201XmlLayouts({ classified, sourceIndex }) {
  const findings = [];
  const discoveredXmlControls = [];

  for (const file of classified.layoutFiles) {
    const stripped = stripXmlComments(file.text);
    const lineStarts = buildLineStarts(stripped);
    const layoutName = basename(file.relPath, '.xml');
    const linkedSources = sourceIndex.filter((s) => s.layoutRefs.has(layoutName));
    const handledInCode = linkedSources.some((s) => s.hasWindowInsetsListener);

    // Lightweight stack tracking for ancestor fitsSystemWindows="true"
    const tagStack = [];
    const tagRe = /<(\/)?([A-Za-z0-9_.$:-]+)([\s\S]*?)(\/)?>/g;
    for (const m of stripped.matchAll(tagRe)) {
      const isClosing = Boolean(m[1]);
      const tagName = m[2];
      const attrStr = m[3] ?? '';
      const selfClosing = Boolean(m[4]);

      if (tagName.startsWith('?') || tagName.startsWith('!')) continue;
      if (isClosing) {
        for (let k = tagStack.length - 1; k >= 0; k -= 1) {
          if (tagStack[k].tagName === tagName) {
            tagStack.splice(k);
            break;
          }
        }
        continue;
      }

      const selfHandled = RE_XML_INSET_HANDLED_ATTR.test(attrStr);
      const ancestorHandled = tagStack.some((entry) => entry.insetHandled);
      const insetHandled = selfHandled || ancestorHandled;

      const isTopBar = RE_TOP_BAR_TAG.test(tagName);
      const isBottomNavOrFab = RE_BOTTOM_NAV_FAB_TAG.test(tagName);
      const isBottomAnchored =
        !isTopBar &&
        /(?:^|\.)(?:Button|MaterialButton|AppCompatButton|ImageButton|LinearLayout|FrameLayout|RelativeLayout|ConstraintLayout)$/.test(tagName) &&
        RE_BOTTOM_ANCHORED_ATTR.test(attrStr);

      const androidId = extractAndroidId(attrStr);
      const textAttr = extractXmlAttr(attrStr, 'android:text');
      const contentDescAttr = extractXmlAttr(attrStr, 'android:contentDescription');

      if (isTopBar || isBottomNavOrFab || isBottomAnchored) {
        const edge = isTopBar ? 'top' : 'bottom';
        const line = offsetToLine(lineStarts, m.index);
        const shortTag = tagName.split('.').pop();
        const isButtonLike = /Button|FloatingActionButton|BottomNavigationView|NavigationBarView/i.test(shortTag);
        discoveredXmlControls.push({
          file: file.relPath,
          layoutName,
          line,
          tag: shortTag,
          androidId,
          text: textAttr && !textAttr.startsWith('@') ? textAttr : null,
          contentDesc: contentDescAttr && !contentDescAttr.startsWith('@') ? contentDescAttr : null,
          edge,
          clickable: isButtonLike,
          flagged: !insetHandled && !handledInCode,
        });

        if (!insetHandled && !handledInCode) {
          const idLabel = androidId ? ` (@+id/${androidId})` : '';
          findings.push({
            suite: 'IG2xx',
            code: 'IG201',
            severity: 'HIGH',
            file: file.relPath,
            line,
            target: `${file.relPath}:${line}`,
            message: `${edge === 'top' ? 'Top' : 'Bottom'} edge XML view <${shortTag}>${idLabel} in "${file.relPath}" lacks fitsSystemWindows="true" and has no setOnApplyWindowInsetsListener / WindowInsetsCompat handler in linked Activity/Fragment.`,
            details: {
              layout: layoutName,
              tag: shortTag,
              androidId,
              edge,
              linkedSources: linkedSources.map((s) => s.file.relPath),
            },
          });
        }
      }

      if (!selfClosing) {
        tagStack.push({ tagName, insetHandled });
      }
    }
  }

  return { findings, discoveredXmlControls };
}

function stripKotlinStrings(src) {
  const s = String(src ?? '');
  const len = s.length;
  let out = '';
  let i = 0;
  while (i < len) {
    const ch = s[i];
    if (ch === '"' && s[i + 1] === '"' && s[i + 2] === '"') {
      const end = s.indexOf('"""', i + 3);
      if (end === -1) break;
      out += '""';
      i = end + 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < len) {
        if (s[j] === '\\') { j += 2; continue; }
        if (s[j] === q) { j += 1; break; }
        j += 1;
      }
      out += q + q;
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseLambdaParamHeader(body) {
  // Look for top-level `param ->` before any nested `{` or `;`
  let depthParen = 0;
  let depthAngle = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '{' || ch === ';') return null;
    if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '<') depthAngle += 1;
    else if (ch === '>') {
      if (i > 0 && body[i - 1] === '-' && depthParen === 0 && depthAngle === 0) {
        const header = body.slice(0, i - 1).trim();
        const rest = body.slice(i + 1);
        return { header, rest };
      }
      depthAngle = Math.max(0, depthAngle - 1);
    }
  }
  return null;
}

function evaluateIG202Compose({ sourceIndex }) {
  const findings = [];
  const discoveredComposeScreens = [];

  for (const src of sourceIndex) {
    if (src.file.ext !== '.kt' || !src.isCompose) continue;
    const text = src.stripped;
    const allScaffoldRanges = [];

    // 1. Check Scaffold(...) { ... } lambdas
    const scaffoldRe = /\bScaffold\b/g;
    for (const m of text.matchAll(scaffoldRe)) {
      const before = text.slice(Math.max(0, m.index - 20), m.index);
      if (/(?:fun|class|import|\.)\s*$/.test(before)) continue;

      let cursor = skipWs(text, m.index + m[0].length);
      let argsBlock = null;
      if (text[cursor] === '(') {
        argsBlock = readBalanced(text, cursor, '(', ')');
        if (!argsBlock) continue;
        cursor = skipWs(text, argsBlock.end + 1);
      }

      let lambdaBlock = null;
      if (text[cursor] === '{') {
        lambdaBlock = readBalanced(text, cursor, '{', '}');
      } else if (argsBlock) {
        const contentParam = argsBlock.inner.match(/\bcontent\s*=\s*\{/);
        if (contentParam) {
          const openBraceIdx = text.indexOf('{', argsBlock.start + 1 + contentParam.index);
          if (openBraceIdx !== -1) {
            lambdaBlock = readBalanced(text, openBraceIdx, '{', '}');
          }
        }
      }
      if (!lambdaBlock) continue;
      allScaffoldRanges.push({ start: lambdaBlock.start, end: lambdaBlock.end });

      const line = offsetToLine(src.lineStarts, m.index);
      const parsedHeader = parseLambdaParamHeader(lambdaBlock.inner);
      let ignoredReason = null;
      let paramName = 'it';

      if (parsedHeader) {
        const rawParam = parsedHeader.header.split(':')[0].trim();
        paramName = rawParam;
        const restCode = stripKotlinStrings(parsedHeader.rest);
        if (rawParam === '_') {
          ignoredReason = 'Scaffold content lambda explicitly discards PaddingValues using "_ ->"';
        } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rawParam)) {
          const usedRe = new RegExp(`\\b${escapeRegex(rawParam)}\\b`);
          if (!usedRe.test(restCode)) {
            ignoredReason = `Scaffold content lambda declares "${rawParam}" but never applies it to child modifiers`;
          }
        }
      } else {
        const bodyCode = stripKotlinStrings(lambdaBlock.inner);
        const usesImplicitIt = /\bit\b/.test(bodyCode);
        const usesExplicitInsets = RE_COMPOSE_INSET_MODIFIER.test(bodyCode);
        if (!usesImplicitIt && !usesExplicitInsets) {
          ignoredReason = 'Scaffold content lambda ignores implicit "it" (PaddingValues) and applies no WindowInsets modifiers';
        }
      }

      const testTagMatch = lambdaBlock.inner.match(/\btestTag\s*\(\s*["']([^"']+)["']\s*\)/);
      const buttonTextMatch = lambdaBlock.inner.match(/\bText\s*\(\s*(?:text\s*=\s*)?["']([^"']+)["']/);

      if (ignoredReason) {
        discoveredComposeScreens.push({
          file: src.file.relPath,
          line,
          kind: 'scaffold',
          testTag: testTagMatch?.[1] ?? null,
          sampleText: buttonTextMatch?.[1] ?? null,
          flagged: true,
        });
        findings.push({
          suite: 'IG2xx',
          code: 'IG202',
          severity: 'HIGH',
          file: src.file.relPath,
          line,
          target: `${src.file.relPath}:${line}`,
          message: `${ignoredReason}; content will render under Android 16 system status/navigation bars.`,
          details: {
            construct: 'Scaffold',
            parameter: paramName,
            testTag: testTagMatch?.[1] ?? null,
          },
        });
      } else {
        discoveredComposeScreens.push({
          file: src.file.relPath,
          line,
          kind: 'scaffold',
          testTag: testTagMatch?.[1] ?? null,
          sampleText: buttonTextMatch?.[1] ?? null,
          flagged: false,
        });
      }
    }

    // 2. Check fullscreen Box / Column overlays missing inset modifiers
    const containerRe = /\b(Box|Column)\s*\(/g;
    for (const m of text.matchAll(containerRe)) {
      const before = text.slice(Math.max(0, m.index - 20), m.index);
      if (/(?:fun|class|import|\.)\s*$/.test(before)) continue;

      const openParen = text.indexOf('(', m.index);
      const argsBlock = readBalanced(text, openParen, '(', ')');
      if (!argsBlock) continue;
      if (!/\.fillMaxSize\s*\(/.test(argsBlock.inner)) continue;

      // Skip if nested inside a Scaffold body (already evaluated by the Scaffold check above)
      const insideScaffold = allScaffoldRanges.some(
        (r) => m.index > r.start && m.index < r.end,
      );
      if (insideScaffold) continue;

      // Also skip if arguments themselves apply inset modifiers or scaffold padding
      const argsHaveInsets =
        RE_COMPOSE_INSET_MODIFIER.test(argsBlock.inner) ||
        /\.padding\s*\(\s*(?:innerPadding|paddingValues|contentPadding|insets|it)\b/.test(argsBlock.inner);
      if (argsHaveInsets) continue;

      let cursor = skipWs(text, argsBlock.end + 1);
      let bodyInner = '';
      if (text[cursor] === '{') {
        const bodyBlock = readBalanced(text, cursor, '{', '}');
        if (bodyBlock) bodyInner = bodyBlock.inner;
      }

      // Skip if body contains a Scaffold or explicit inset modifiers
      if (/\bScaffold\b/.test(bodyInner) || RE_COMPOSE_INSET_MODIFIER.test(bodyInner)) {
        continue;
      }

      const line = offsetToLine(src.lineStarts, m.index);
      const testTagMatch = (argsBlock.inner + '\n' + bodyInner).match(/\btestTag\s*\(\s*["']([^"']+)["']\s*\)/);
      const buttonTextMatch = bodyInner.match(/\bText\s*\(\s*(?:text\s*=\s*)?["']([^"']+)["']/);

      discoveredComposeScreens.push({
        file: src.file.relPath,
        line,
        kind: m[1],
        testTag: testTagMatch?.[1] ?? null,
        sampleText: buttonTextMatch?.[1] ?? null,
        flagged: true,
      });

      findings.push({
        suite: 'IG2xx',
        code: 'IG202',
        severity: 'HIGH',
        file: src.file.relPath,
        line,
        target: `${src.file.relPath}:${line}`,
        message: `Fullscreen Compose ${m[1]}(Modifier.fillMaxSize()) in "${src.file.relPath}" has no windowInsetsPadding / safeDrawingPadding / statusBarsPadding / navigationBarsPadding / imePadding modifier.`,
        details: {
          construct: m[1],
          testTag: testTagMatch?.[1] ?? null,
        },
      });
    }
  }

  return { findings, discoveredComposeScreens };
}

const RE_UNIAPP_SAFE_AREA =
  /(?:\bstatusBarHeight\b|\bsafeAreaInsets\b|\buni\.getWindowInfo\b|\buni\.getSystemInfoSync\b|\buni\.getSystemInfo\b|(?:env|constant)\s*\(\s*safe-area-inset-(?:top|bottom)\s*\)|--status-bar-height)/;

function evaluateIG203UniApp({ classified, allFilesByRel }) {
  const findings = [];
  const discoveredUniPages = [];

  for (const pagesFile of classified.pagesJsonFiles) {
    const stripped = stripJsonComments(pagesFile.text);
    const lineStarts = buildLineStarts(stripped);
    let parsed;
    try {
      parsed = JSON.parse(stripped);
    } catch (error) {
      throw new InsetsGateInputError(
        `Malformed uni-app pages.json "${pagesFile.relPath}": ${error.message}`,
        'E_MALFORMED_JSON',
      );
    }

    const pagesBaseDir = toPosix(dirname(pagesFile.relPath));
    const globalCustom = String(parsed?.globalStyle?.navigationStyle ?? '').toLowerCase() === 'custom';
    const pageEntries = [];

    if (Array.isArray(parsed?.pages)) {
      for (const entry of parsed.pages) {
        if (entry && typeof entry.path === 'string') {
          pageEntries.push({ pagePath: entry.path, style: entry.style ?? {} });
        }
      }
    }
    if (Array.isArray(parsed?.subPackages)) {
      for (const sub of parsed.subPackages) {
        const subRoot = typeof sub?.root === 'string' ? sub.root.replace(/\/+$/, '') : '';
        if (!Array.isArray(sub?.pages)) continue;
        for (const entry of sub.pages) {
          if (entry && typeof entry.path === 'string') {
            const fullPagePath = subRoot ? `${subRoot}/${entry.path.replace(/^\/+/, '')}` : entry.path;
            pageEntries.push({ pagePath: fullPagePath, style: entry.style ?? {} });
          }
        }
      }
    }

    for (const entry of pageEntries) {
      const styleNav = entry.style?.navigationStyle;
      const isCustom = styleNav !== undefined
        ? String(styleNav).toLowerCase() === 'custom'
        : globalCustom;
      if (!isCustom) continue;

      const cleanPagePath = entry.pagePath.replace(/^\.?\//, '').replace(/\.(?:vue|uvue)$/i, '');
      const candidatePaths = [];
      for (const ext of ['.vue', '.uvue']) {
        if (pagesBaseDir && pagesBaseDir !== '.') {
          candidatePaths.push(`${pagesBaseDir}/${cleanPagePath}${ext}`);
        }
        candidatePaths.push(`${cleanPagePath}${ext}`);
        candidatePaths.push(`src/${cleanPagePath}${ext}`);
      }

      let vueFile = null;
      for (const cand of candidatePaths) {
        if (allFilesByRel.has(cand)) {
          vueFile = allFilesByRel.get(cand);
          break;
        }
      }

      const pathTokenIdx = stripped.indexOf(entry.pagePath);
      const pagesJsonLine = pathTokenIdx !== -1 ? offsetToLine(lineStarts, pathTokenIdx) : 1;

      if (!vueFile) {
        discoveredUniPages.push({
          pagePath: cleanPagePath,
          vueFile: null,
          pagesJson: pagesFile.relPath,
          line: pagesJsonLine,
          flagged: true,
        });
        findings.push({
          suite: 'IG2xx',
          code: 'IG203',
          severity: 'HIGH',
          file: pagesFile.relPath,
          line: pagesJsonLine,
          target: `${pagesFile.relPath}:${pagesJsonLine}`,
          message: `uni-app page "${cleanPagePath}" declares "navigationStyle": "custom" in "${pagesFile.relPath}", but its .vue/.uvue source file was not found to verify safe-area/status-bar inset handling.`,
          details: { pagePath: cleanPagePath, pagesJson: pagesFile.relPath, vueFile: null },
        });
        continue;
      }

      const strippedVue = stripCStyleComments(stripXmlComments(vueFile.text));
      const hasSafeAreaHandling = RE_UNIAPP_SAFE_AREA.test(strippedVue);
      const btnTextMatch = strippedVue.match(/<button\b[^>]*>([^<]+)<\/button>/i);
      const idMatch = strippedVue.match(/\bid\s*=\s*["']([A-Za-z0-9_-]+)["']/);

      discoveredUniPages.push({
        pagePath: cleanPagePath,
        vueFile: vueFile.relPath,
        pagesJson: pagesFile.relPath,
        line: pagesJsonLine,
        buttonText: btnTextMatch?.[1]?.trim() ?? null,
        elementId: idMatch?.[1] ?? null,
        flagged: !hasSafeAreaHandling,
      });

      if (!hasSafeAreaHandling) {
        findings.push({
          suite: 'IG2xx',
          code: 'IG203',
          severity: 'HIGH',
          file: vueFile.relPath,
          line: 1,
          target: `${vueFile.relPath}:1`,
          message: `uni-app custom navigation page "${cleanPagePath}" ("navigationStyle": "custom" at ${pagesFile.relPath}:${pagesJsonLine}) does not reference statusBarHeight, safeAreaInsets, uni.getWindowInfo, uni.getSystemInfoSync, or CSS env(safe-area-inset-top/bottom).`,
          details: {
            pagePath: cleanPagePath,
            pagesJson: pagesFile.relPath,
            pagesJsonLine,
            vueFile: vueFile.relPath,
          },
        });
      }
    }
  }

  return { findings, discoveredUniPages };
}

// ============================================================================
// Rule Suite IG3xx: Display Cutout Compliance & Contract v5 Seeding
// ============================================================================

function evaluateIG3xx({ classified, metadata, sourceIndex }) {
  const findings = [];
  const targetSdk = metadata.targetSdk;
  if (targetSdk !== null && targetSdk < 35) {
    return findings;
  }

  for (const file of classified.styleFiles) {
    const stripped = stripXmlComments(file.text);
    const lineStarts = buildLineStarts(stripped);
    const cutoutRe = /<item\b[^>]*\bname\s*=\s*["'](?:android:)?windowLayoutInDisplayCutoutMode["'][^>]*>([\s\S]*?)<\/item>/gi;
    for (const m of stripped.matchAll(cutoutRe)) {
      const val = (m[1] ?? '').trim().toLowerCase();
      if (val === 'never' || val === 'default') {
        const line = offsetToLine(lineStarts, m.index);
        findings.push({
          suite: 'IG3xx',
          code: 'IG301',
          severity: 'MEDIUM',
          file: file.relPath,
          line,
          target: `${file.relPath}:${line}`,
          message: `Theme sets android:windowLayoutInDisplayCutoutMode="${val}" under targetSdk=${targetSdk ?? '35+'}; Android 15/16 edge-to-edge requires "shortEdges" or "always" for non-floating windows.`,
          details: {
            attribute: 'android:windowLayoutInDisplayCutoutMode',
            value: val,
            recommended: ['shortEdges', 'always'],
            targetSdk,
          },
        });
      }
    }
  }

  const codeCutoutRe = /\b(LAYOUT_IN_DISPLAY_CUTOUT_MODE_NEVER|LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT)\b/g;
  for (const src of sourceIndex) {
    for (const m of src.stripped.matchAll(codeCutoutRe)) {
      const line = offsetToLine(src.lineStarts, m.index);
      findings.push({
        suite: 'IG3xx',
        code: 'IG301',
        severity: 'MEDIUM',
        file: src.file.relPath,
        line,
        target: `${src.file.relPath}:${line}`,
        message: `Code sets "${m[1]}" under targetSdk=${targetSdk ?? '35+'}; Android 15/16 edge-to-edge requires LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES or LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS.`,
        details: {
          constant: m[1],
          targetSdk,
        },
      });
    }
  }

  return findings;
}

function mapXmlTagToAndroidClass(shortTag) {
  const map = {
    Button: 'android.widget.Button',
    MaterialButton: 'android.widget.Button',
    AppCompatButton: 'android.widget.Button',
    ImageButton: 'android.widget.ImageButton',
    FloatingActionButton: 'android.widget.ImageButton',
    ExtendedFloatingActionButton: 'android.widget.Button',
    Toolbar: 'android.view.ViewGroup',
    MaterialToolbar: 'android.view.ViewGroup',
    AppBarLayout: 'android.widget.LinearLayout',
    BottomNavigationView: 'android.widget.FrameLayout',
    NavigationBarView: 'android.widget.FrameLayout',
  };
  return map[shortTag] ?? null;
}

export function buildTraceFreezeContractV5(scanContext) {
  const {
    projectName,
    metadata,
    allFindings,
    discoveredXmlControls,
    discoveredComposeScreens,
    discoveredUniPages,
  } = scanContext;

  const slug = String(projectName || 'android-app')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'android-app';

  const pkg = metadata.applicationId;
  const requiredNodes = [];
  const seenIds = new Set();

  const addNode = (node) => {
    let id = String(node.id || 'node').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'node';
    let suffix = 2;
    while (seenIds.has(id)) {
      id = `${id}-${suffix}`;
      suffix += 1;
    }
    seenIds.add(id);
    requiredNodes.push({ ...node, id });
  };

  // Seed flagged XML controls first, falling back to discovered controls if compliant
  const xmlList = discoveredXmlControls.some((c) => c.flagged)
    ? discoveredXmlControls.filter((c) => c.flagged)
    : discoveredXmlControls;

  for (const ctrl of xmlList) {
    const resourceId = ctrl.androidId
      ? (pkg ? `${pkg}:id/${ctrl.androidId}` : ctrl.androidId)
      : undefined;
    const className = mapXmlTagToAndroidClass(ctrl.tag);
    if (!resourceId && !ctrl.text && !ctrl.contentDesc && !className) continue;
    const node = {
      id: ctrl.androidId ? `xml-${ctrl.androidId}` : `xml-${ctrl.layoutName}-${ctrl.edge}`,
      requireEnabled: true,
      requireClickable: Boolean(ctrl.clickable),
      skipTouchTarget: !ctrl.clickable,
    };
    if (resourceId) node.resourceId = resourceId;
    if (className) node.class = className;
    if (ctrl.text) node.text = ctrl.text;
    if (ctrl.contentDesc) node.contentDesc = ctrl.contentDesc;
    addNode(node);
  }

  // Seed flagged Compose screens/CTAs
  const composeList = discoveredComposeScreens.some((c) => c.flagged)
    ? discoveredComposeScreens.filter((c) => c.flagged)
    : discoveredComposeScreens;

  for (const screen of composeList) {
    const base = basename(screen.file, '.kt');
    if (screen.testTag) {
      const node = {
        id: `compose-${screen.testTag}`,
        resourceId: pkg ? `${pkg}:id/${screen.testTag}` : screen.testTag,
        requireEnabled: true,
        requireClickable: true,
      };
      if (screen.sampleText) node.text = screen.sampleText;
      addNode(node);
    } else if (screen.sampleText) {
      addNode({
        id: `compose-${base}-${screen.kind}`,
        text: screen.sampleText,
        requireEnabled: true,
        requireClickable: false,
      });
    }
  }

  // Seed flagged uni-app custom-nav pages
  const uniList = discoveredUniPages.some((p) => p.flagged)
    ? discoveredUniPages.filter((p) => p.flagged)
    : discoveredUniPages;

  for (const page of uniList) {
    const pageSlug = page.pagePath.split('/').pop() || 'page';
    const node = {
      id: `uniapp-${pageSlug}`,
      requireEnabled: true,
      requireClickable: Boolean(page.buttonText || page.elementId),
    };
    if (page.elementId) {
      node.resourceId = pkg ? `${pkg}:id/${page.elementId}` : page.elementId;
    } else if (page.buttonText) {
      node.text = page.buttonText;
    } else {
      node.contentDesc = page.pagePath;
    }
    addNode(node);
  }

  const flaggedFiles = [...new Set(allFindings.map((f) => f.file))].slice(0, 6);
  const targetLabel = flaggedFiles.length > 0 ? flaggedFiles.join(', ') : 'baseline';
  const platform = metadata.hasUniApp && !metadata.hasAndroid ? 'uni-app' : 'android';

  const contract = {
    version: CONTRACT_V5_VERSION,
    name: `${slug}-insets-gate-v5`,
    description: `TraceFreeze Mobile v5 contract seeded by insets-gate ${INSETS_GATE_VERSION} (targetSdk=${metadata.targetSdk ?? 'unknown'}, findings=${allFindings.length}, targets=${targetLabel}). Verifies Android 16 edge-to-edge safeArea insets, IME occlusion, and 48dp touch targets.`,
    platform,
    viewport: {
      width: 1080,
      height: 2400,
    },
    densityDpi: 420,
    safeArea: {
      top: 112,
      bottom: 126,
      left: 0,
      right: 0,
    },
    imeBounds: {
      x: 0,
      y: 1620,
      width: 1080,
      height: 780,
    },
    normalization: {
      stripObfuscatedPrefixes: true,
      normalizeDynamicIndices: true,
      normalizeTimestamps: true,
    },
    ...(pkg ? { allowedPackages: [pkg] } : {}),
    accessibility: {
      requiredNodes,
      forbiddenTexts: [
        'App keeps stopping',
        "isn't responding",
      ],
      forbiddenResourceIds: [
        'android:id/aerr_wait',
      ],
      forbiddenClasses: [
        'android.app.AlertDialog',
      ],
    },
    geometry: {
      minTouchTargetDp: 48,
      maxInsetOcclusionRatio: 0,
      maxImeOcclusionRatio: 0.05,
      maxOverlayOcclusionRatio: 0.25,
      checkSiblingOverlays: true,
      checkAllInteractiveTouchTargets: true,
      checkAllInteractiveBounds: true,
    },
    logcat: {
      maxSkippedFrames: 30,
      checkJniErrors: true,
      check16KbAlignment: true,
      checkNativeCrashes: true,
      checkAnr: true,
      checkFatalExceptions: true,
      checkFrameSkips: true,
    },
  };

  // Self-check against TraceFreeze Mobile v5 validator to guarantee drop-in compatibility
  validateContractV5(contract);
  return redactValue(contract).value;
}

// ============================================================================
// Main Project Scan Orchestrator
// ============================================================================

export function scanProjectInsets(projectDir, options = {}) {
  const normalizedFailOn = String(options.failOn ?? 'low').toLowerCase();
  if (!['high', 'medium', 'low'].includes(normalizedFailOn)) {
    throw new InsetsGateInputError(
      `Invalid --fail-on value "${options.failOn}"; expected high, medium, or low.`,
      'E_USAGE',
    );
  }
  const thresholdRank = SEVERITY_RANK[normalizedFailOn.toUpperCase()];
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;

  const collected = collectProjectFiles(projectDir, { maxFileBytes, maxFiles });
  const classified = classifyProjectFiles(collected.files);
  const metadata = extractAndroidProjectMetadata(classified);

  const hasRecognizedFiles =
    metadata.hasAndroid ||
    metadata.hasUniApp ||
    classified.vueFiles.length > 0 && classified.pagesJsonFiles.length > 0;

  if (!hasRecognizedFiles) {
    if (collected.skippedOversizedFiles.length > 0) {
      throw new InsetsGateInputError(
        `Candidate project files exceeded max size limit (${maxFileBytes} bytes); no scannable Android/uni-app files remained.`,
        'E_FILE_TOO_LARGE',
      );
    }
    throw new InsetsGateInputError(
      `No Android or uni-app project files found in "${redactText(projectDir).text}".`,
      'E_NO_PROJECT_FILES',
    );
  }

  const allFilesByRel = new Map(collected.files.map((f) => [f.relPath, f]));
  const sourceIndex = indexKotlinJavaSources(classified.kotlinJavaFiles);
  const activities = parseManifestActivities(classified.manifestFiles, metadata.applicationId);

  const ig1Findings = evaluateIG1xx({ classified, metadata, sourceIndex, activities });
  const { findings: ig201Findings, discoveredXmlControls } = evaluateIG201XmlLayouts({ classified, sourceIndex });
  const { findings: ig202Findings, discoveredComposeScreens } = evaluateIG202Compose({ sourceIndex });
  const { findings: ig203Findings, discoveredUniPages } = evaluateIG203UniApp({ classified, allFilesByRel });
  const ig2Findings = [...ig201Findings, ...ig202Findings, ...ig203Findings];
  const ig3Findings = evaluateIG3xx({ classified, metadata, sourceIndex });

  const allFindings = [...ig1Findings, ...ig2Findings, ...ig3Findings];
  const failingFindings = allFindings.filter((f) => (SEVERITY_RANK[f.severity] ?? 3) >= thresholdRank);
  const advisoryFindings = allFindings.filter((f) => (SEVERITY_RANK[f.severity] ?? 3) < thresholdRank);
  const passed = failingFindings.length === 0;

  const projectName = basename(collected.resolvedRoot) || 'project';
  const contractSeed = buildTraceFreezeContractV5({
    projectName,
    metadata,
    allFindings,
    discoveredXmlControls,
    discoveredComposeScreens,
    discoveredUniPages,
  });

  const frameworks = [];
  if (metadata.hasAndroid) frameworks.push('android-xml');
  if (metadata.hasCompose) frameworks.push('jetpack-compose');
  if (metadata.hasUniApp) frameworks.push('uni-app');

  const steps = [
    {
      name: 'IG1xx Android 16 Dead-Switch & Manifest/Theme Gate',
      status: ig1Findings.length === 0 ? 'passed' : 'failed',
      summary: ig1Findings.length === 0
        ? `Checked ${classified.styleFiles.length} theme/style file(s), ${classified.manifestFiles.length} manifest(s), and ${activities.length} activity declaration(s) (targetSdk=${metadata.targetSdk ?? 'unknown'}); 0 traps found.`
        : `Detected ${ig1Findings.length} Android 16 dead-switch / manifest / activity opt-in finding(s).`,
    },
    {
      name: 'IG2xx XML / Compose / uni-app WindowInsets & safeArea Gate',
      status: ig2Findings.length === 0 ? 'passed' : 'failed',
      summary: ig2Findings.length === 0
        ? `Checked ${classified.layoutFiles.length} XML layout(s), ${sourceIndex.filter((s) => s.isCompose).length} Compose file(s), and ${classified.pagesJsonFiles.length} uni-app pages.json; 0 missing inset consumers.`
        : `Detected ${ig2Findings.length} missing WindowInsets / safeArea consumer finding(s) (XML=${ig201Findings.length}, Compose=${ig202Findings.length}, uni-app=${ig203Findings.length}).`,
    },
    {
      name: 'IG3xx Display Cutout Compliance & Contract v5 Bridge',
      status: ig3Findings.length === 0 ? 'passed' : 'failed',
      summary: ig3Findings.length === 0
        ? `Cutout mode compliant for targetSdk=${metadata.targetSdk ?? 'unknown'}; Contract v5 seed ready (${contractSeed.accessibility.requiredNodes.length} target node(s)).`
        : `Detected ${ig3Findings.length} display cutout compliance finding(s); Contract v5 seed ready (${contractSeed.accessibility.requiredNodes.length} target node(s)).`,
    },
  ];

  const severityCounts = {
    HIGH: allFindings.filter((f) => f.severity === 'HIGH').length,
    MEDIUM: allFindings.filter((f) => f.severity === 'MEDIUM').length,
    LOW: allFindings.filter((f) => f.severity === 'LOW').length,
  };

  const rawReport = {
    schemaVersion: 1,
    tool: 'insets-gate',
    version: INSETS_GATE_VERSION,
    mode: 'insets-gate v0.6.0 offline Android 16 & uni-app pre-build static scan',
    startedAt: options.startedAt ?? new Date().toISOString(),
    projectName,
    projectDir: options.displayProjectDir ?? projectDir,
    verdict: passed ? 'PASS' : 'FAIL',
    status: passed ? 'passed' : 'failed',
    exitCode: passed ? 0 : 1,
    failOn: normalizedFailOn,
    modelCalls: 0,
    llmTokensUsed: 0,
    externalNetworkCalls: 0,
    readOnly: true,
    project: {
      targetSdk: metadata.targetSdk,
      compileSdk: metadata.compileSdk,
      applicationId: metadata.applicationId,
      frameworks,
      filesScanned: collected.files.length,
      gradleFiles: classified.gradleFiles.length,
      manifestFiles: classified.manifestFiles.length,
      styleFiles: classified.styleFiles.length,
      layoutFiles: classified.layoutFiles.length,
      kotlinJavaFiles: classified.kotlinJavaFiles.length,
      pagesJsonFiles: classified.pagesJsonFiles.length,
      vueFiles: classified.vueFiles.length,
      skippedOversizedFiles: collected.skippedOversizedFiles,
      skippedSymlinks: collected.skippedSymlinks,
      truncatedByMaxFiles: collected.truncatedByMaxFiles,
    },
    severityCounts,
    findingCount: allFindings.length,
    failingFindingCount: failingFindings.length,
    advisoryFindingCount: advisoryFindings.length,
    suites: {
      ig1xx: { status: ig1Findings.length === 0 ? 'passed' : 'failed', findingCount: ig1Findings.length, findings: ig1Findings },
      ig2xx: { status: ig2Findings.length === 0 ? 'passed' : 'failed', findingCount: ig2Findings.length, findings: ig2Findings },
      ig3xx: { status: ig3Findings.length === 0 ? 'passed' : 'failed', findingCount: ig3Findings.length, findings: ig3Findings },
    },
    contractBridge: {
      contractVersion: CONTRACT_V5_VERSION,
      contractName: contractSeed.name,
      seededRequiredNodes: contractSeed.accessibility.requiredNodes.length,
      safeArea: contractSeed.safeArea,
      imeBounds: contractSeed.imeBounds,
      minTouchTargetDp: contractSeed.geometry.minTouchTargetDp,
    },
    steps,
    findings: failingFindings,
    advisoryFindings,
    allFindings,
  };

  const { value: redactedReport, count: redactionsApplied } = redactValue(rawReport);
  redactedReport.redactionsApplied = redactionsApplied;

  return {
    report: redactedReport,
    contractSeed,
  };
}

// ============================================================================
// Reporting: Markdown, Zero-Script CSP HTML w/ Inline Pure-SVG, Terminal
// ============================================================================

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
})[char]);

function renderInsetsSummarySvg(report) {
  const ig1 = Number(report?.suites?.ig1xx?.findingCount ?? 0);
  const ig2 = Number(report?.suites?.ig2xx?.findingCount ?? 0);
  const ig3 = Number(report?.suites?.ig3xx?.findingCount ?? 0);
  const high = Number(report?.severityCounts?.HIGH ?? 0);
  const med = Number(report?.severityCounts?.MEDIUM ?? 0);
  const low = Number(report?.severityCounts?.LOW ?? 0);
  const maxSuite = Math.max(1, ig1, ig2, ig3);

  const hasTopRisk = (report?.allFindings ?? []).some((f) =>
    f.code === 'IG101' || f.code === 'IG203' || f.code === 'IG301' || f.details?.edge === 'top' || f.code === 'IG202',
  );
  const hasBottomRisk = (report?.allFindings ?? []).some((f) =>
    f.code === 'IG101' || f.code === 'IG102' || f.code === 'IG103' || f.details?.edge === 'bottom' || f.code === 'IG202' || f.code === 'IG203',
  );

  const barRow = (y, label, count, color) => {
    const maxW = 220;
    const barW = count === 0 ? 6 : Math.max(18, Math.round((count / maxSuite) * maxW));
    const fill = count === 0 ? '#10b981' : color;
    return `
  <text x="200" y="${y + 15}" font-size="11.5" font-weight="600" font-family="ui-monospace,monospace" fill="#17232f">${escapeHtml(label)}</text>
  <rect x="200" y="${y + 22}" width="${maxW}" height="16" rx="4" fill="#e2ece9" />
  <rect x="200" y="${y + 22}" width="${barW}" height="16" rx="4" fill="${fill}"><title>${escapeHtml(label)}: ${count} finding(s)</title></rect>
  <text x="${200 + maxW + 10}" y="${y + 34}" font-size="11.5" font-weight="700" font-family="ui-monospace,monospace" fill="${count === 0 ? '#0a5943' : '#9d2331'}">${count}</text>`;
  };

  const topFill = hasTopRisk ? '#ef4444' : '#10b981';
  const topStroke = hasTopRisk ? '#9d2331' : '#0a5943';
  const botFill = hasBottomRisk ? '#ef4444' : '#10b981';
  const botStroke = hasBottomRisk ? '#9d2331' : '#0a5943';
  const imeFill = (report?.allFindings ?? []).some((f) => f.code === 'IG102' || f.code === 'IG202') ? '#f59e0b' : '#6366f1';

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 490 250" width="490" height="250" role="img" aria-label="Android 16 edge-to-edge risk zones and rule suite finding summary">
  <title>insets-gate v${escapeHtml(report?.version ?? INSETS_GATE_VERSION)} — Edge-to-Edge Summary (${escapeHtml(report?.verdict ?? 'PASS')})</title>
  <rect x="0" y="0" width="490" height="250" rx="10" fill="#f7faf9" stroke="#cbd7d6" stroke-width="1.5" />
  <!-- Stylized Android 16 Phone Frame -->
  <rect x="24" y="16" width="136" height="218" rx="18" fill="#ffffff" stroke="#142b3b" stroke-width="2.2" />
  <!-- Camera Cutout -->
  <circle cx="92" cy="27" r="4.5" fill="#142b3b" />
  <!-- Top Status Bar / Cutout Inset Zone -->
  <rect x="28" y="20" width="128" height="26" rx="12" fill="${topFill}" fill-opacity="0.25" stroke="${topStroke}" stroke-width="1.2" stroke-dasharray="4 2"><title>Top Status Bar &amp; Display Cutout Zone (${hasTopRisk ? 'AT RISK' : 'SAFE'})</title></rect>
  <text x="92" y="42" text-anchor="middle" font-size="8.5" font-weight="700" font-family="ui-monospace,monospace" fill="${topStroke}">TOP INSET / CUTOUT</text>
  <!-- Content Safe Area -->
  <rect x="34" y="54" width="116" height="86" rx="6" fill="#eef3f1" stroke="#94a3b8" stroke-width="1" />
  <text x="92" y="92" text-anchor="middle" font-size="9.5" font-weight="700" font-family="ui-monospace,monospace" fill="#142b3b">API ${escapeHtml(report?.project?.targetSdk ?? '36')}</text>
  <text x="92" y="108" text-anchor="middle" font-size="8.5" font-family="ui-monospace,monospace" fill="#4f5f68">${escapeHtml(report?.verdict ?? 'PASS')}</text>
  <!-- IME Zone -->
  <rect x="28" y="148" width="128" height="44" rx="4" fill="${imeFill}" fill-opacity="0.18" stroke="${imeFill}" stroke-width="1.2" stroke-dasharray="5 2"><title>IME Soft Keyboard Zone</title></rect>
  <text x="92" y="174" text-anchor="middle" font-size="8.5" font-weight="700" font-family="ui-monospace,monospace" fill="#312e81">IME BOUNDS</text>
  <!-- Bottom Gesture Nav Bar Inset Zone -->
  <rect x="28" y="196" width="128" height="32" rx="10" fill="${botFill}" fill-opacity="0.25" stroke="${botStroke}" stroke-width="1.2" stroke-dasharray="4 2"><title>Bottom Navigation Bar Inset Zone (${hasBottomRisk ? 'AT RISK' : 'SAFE'})</title></rect>
  <text x="92" y="211" text-anchor="middle" font-size="8.5" font-weight="700" font-family="ui-monospace,monospace" fill="${botStroke}">NAV BAR INSET</text>
  <rect x="68" y="220" width="48" height="3.5" rx="2" fill="#142b3b" />
  <!-- Suite Bar Chart -->
  <text x="200" y="34" font-size="13" font-weight="700" font-family="system-ui,sans-serif" fill="#142b3b">Findings by Rule Suite</text>
  ${barRow(48, 'IG1xx Manifest/Theme/Opt-Out', ig1, '#d97706')}
  ${barRow(98, 'IG2xx XML/Compose/uni-app', ig2, '#dc2626')}
  ${barRow(148, 'IG3xx Display Cutout', ig3, '#0284c7')}
  <!-- Severity Footer Pills -->
  <line x1="200" y1="200" x2="466" y2="200" stroke="#cbd7d6" stroke-width="1" />
  <text x="200" y="222" font-size="11" font-weight="700" font-family="ui-monospace,monospace" fill="#9d2331">HIGH: ${high}</text>
  <text x="286" y="222" font-size="11" font-weight="700" font-family="ui-monospace,monospace" fill="#92400e">MEDIUM: ${med}</text>
  <text x="392" y="222" font-size="11" font-weight="700" font-family="ui-monospace,monospace" fill="#475569">LOW: ${low}</text>
</svg>`;
}

export function renderInsetsMarkdownReport(report) {
  const { value: safe } = redactValue(report);
  const lines = [
    `# insets-gate v${safe.version} Report — ${safe.verdict}`,
    '',
    `- **Project:** \`${safe.projectName}\` (\`${safe.projectDir}\`)`,
    `- **Verdict:** **${safe.verdict}** (exit \`${safe.exitCode}\`, \`--fail-on ${safe.failOn}\`)`,
    `- **Android SDK:** \`targetSdk=${safe.project?.targetSdk ?? 'unknown'}\`, \`compileSdk=${safe.project?.compileSdk ?? 'unknown'}\`, \`applicationId=${safe.project?.applicationId ?? 'unknown'}\``,
    `- **Frameworks:** ${(safe.project?.frameworks ?? []).join(', ') || 'none'}`,
    `- **Files scanned:** ${safe.project?.filesScanned ?? 0}`,
    `- **OfflineGuarantee:** \`modelCalls=${safe.modelCalls}\`, \`llmTokensUsed=${safe.llmTokensUsed}\`, \`externalNetworkCalls=${safe.externalNetworkCalls}\`, \`readOnly=${safe.readOnly}\``,
    `- **Redactions applied:** ${safe.redactionsApplied ?? 0}`,
    '',
    '## Suite Summary',
    '',
    '| Suite | Status | Summary |',
    '| --- | --- | --- |',
  ];
  for (const step of safe.steps ?? []) {
    lines.push(`| ${step.name} | \`${step.status.toUpperCase()}\` | ${String(step.summary).replace(/\|/g, '\\|')} |`);
  }
  lines.push('', `## Findings (${safe.findingCount ?? 0})`, '');
  if ((safe.allFindings ?? []).length === 0) {
    lines.push('No Android 16 edge-to-edge, WindowInsets, display cutout, or uni-app safe-area violations detected.');
  } else {
    lines.push('| Code | Severity | Suite | Location | Message |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const f of safe.allFindings) {
      lines.push(`| \`${f.code}\` | \`${f.severity}\` | \`${f.suite}\` | \`${String(f.target).replace(/\|/g, '\\|')}\` | ${String(f.message).replace(/\|/g, '\\|')} |`);
    }
  }
  lines.push('', '## TraceFreeze Mobile v5 Contract Bridge', '');
  lines.push(`- **Seeded Contract:** \`${safe.contractBridge?.contractName ?? ''}\` (schema \`version: ${safe.contractBridge?.contractVersion ?? 5}\`)`);
  lines.push(`- **Target Nodes:** ${safe.contractBridge?.seededRequiredNodes ?? 0} (min touch target \`${safe.contractBridge?.minTouchTargetDp ?? 48}dp\`, safeArea \`top=${safe.contractBridge?.safeArea?.top ?? 112}px, bottom=${safe.contractBridge?.safeArea?.bottom ?? 126}px\`)`);
  lines.push('');
  return lines.join('\n');
}

export function renderInsetsHtmlReport(report) {
  const { value: safe } = redactValue(report);
  const badgeClass = safe.verdict === 'PASS' ? 'passed' : 'failed';

  const stepItems = (safe.steps ?? []).map((step) => `
    <li>
      <span class="badge ${escapeHtml(step.status)}">${escapeHtml(step.status)}</span>
      <div><strong>${escapeHtml(step.name)}</strong><p>${escapeHtml(step.summary)}</p></div>
    </li>`).join('');

  const findingRows = (safe.allFindings ?? []).map((f) => `
    <tr>
      <td><code>${escapeHtml(f.code)}</code></td>
      <td><span class="badge ${f.severity === 'HIGH' ? 'failed' : (f.severity === 'MEDIUM' ? 'warning' : 'skipped')}">${escapeHtml(f.severity)}</span></td>
      <td><code>${escapeHtml(f.suite)}</code></td>
      <td><code>${escapeHtml(f.target)}</code></td>
      <td>${escapeHtml(f.message)}</td>
    </tr>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>insets-gate v${escapeHtml(safe.version)} — ${escapeHtml(safe.verdict)}</title>
<style>
  :root{color-scheme:light;--ink:#17232f;--muted:#4f5f68;--line:#cbd7d6;--paper:#eef3f1;--navy:#142b3b;--accent:#54c4b0}
  *{box-sizing:border-box}
  body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
  header{background:var(--navy);color:#f4faf9;border-bottom:5px solid var(--accent);padding:32px max(24px,calc((100% - 1080px)/2))}
  h1,h2,p{margin:0}
  h1{font-size:clamp(24px,4vw,36px);letter-spacing:-.025em;line-height:1.12}
  header p{margin-top:10px;color:#c4ddd9;overflow-wrap:anywhere}
  main{max-width:1128px;margin:0 auto;padding:24px}
  dl{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));margin:0 0 24px;border:1px solid var(--line);background:#fff}
  dl div{padding:14px 16px}
  dl div+div{border-left:1px solid var(--line)}
  dt{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.04em}
  dd{margin:4px 0 0;font-size:20px;font-weight:700}
  section{margin-bottom:24px}
  h2{font-size:18px;margin-bottom:10px}
  ul{list-style:none;padding:0;margin:0;border:1px solid var(--line);background:#fff}
  li{display:grid;grid-template-columns:92px 1fr;gap:10px;padding:12px 14px}
  li+li{border-top:1px solid var(--line)}
  li p{color:var(--muted);overflow-wrap:anywhere}
  .badge{display:inline-block;align-self:start;justify-self:start;border:1px solid currentColor;padding:1px 8px;font-size:11px;font-weight:750;text-transform:uppercase;white-space:nowrap}
  .passed{color:#0a5943;background:#e2f6eb}
  .failed{color:#9d2331;background:#fff0ee}
  .warning{color:#92400e;background:#fef3c7}
  .skipped{color:#475569;background:#f1f5f9}
  .scroll{overflow-x:auto}
  table{border-collapse:collapse;width:100%;min-width:720px;background:#fff}
  th,td{border:1px solid var(--line);text-align:left;vertical-align:top;padding:8px 10px}
  th{background:#dce9e6;font-size:13px}
  code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.9em;overflow-wrap:anywhere}
  .panel{border:1px solid var(--line);background:#fff;padding:16px}
  .overview-grid{display:grid;grid-template-columns:524px 1fr;gap:20px;align-items:start}
  .ok{color:#0a5943;font-weight:600}
  @media(max-width:960px){.overview-grid{grid-template-columns:1fr}}
  @media(max-width:680px){main{padding:16px}dl{grid-template-columns:repeat(2,minmax(0,1fr))}dl div{border-top:1px solid var(--line)}}
</style>
</head>
<body>
<header>
  <h1>insets-gate v${escapeHtml(safe.version)} — ${escapeHtml(safe.projectName)}</h1>
  <p>${escapeHtml(safe.startedAt)} · Android 16 (API 36) &amp; uni-app Pre-Build Static Gate · targetSdk: ${escapeHtml(safe.project?.targetSdk ?? 'unknown')} · modelCalls: 0 · externalNetworkCalls: 0 · failOn: ${escapeHtml(safe.failOn)} · redactions: ${escapeHtml(safe.redactionsApplied ?? 0)}</p>
</header>
<main>
  <dl aria-label="Summary">
    <div><dt>Verdict</dt><dd><span class="badge ${badgeClass}">${escapeHtml(safe.verdict)}</span></dd></div>
    <div><dt>IG1xx Theme/Opt-Out</dt><dd>${escapeHtml(safe.suites?.ig1xx?.findingCount ?? 0)}</dd></div>
    <div><dt>IG2xx Insets/safeArea</dt><dd>${escapeHtml(safe.suites?.ig2xx?.findingCount ?? 0)}</dd></div>
    <div><dt>IG3xx Cutout</dt><dd>${escapeHtml(safe.suites?.ig3xx?.findingCount ?? 0)}</dd></div>
  </dl>

  <section>
    <h2>Edge-to-Edge Summary &amp; Rule Suites</h2>
    <div class="overview-grid">
      <div class="panel">${renderInsetsSummarySvg(safe)}</div>
      <ul>${stepItems}</ul>
    </div>
  </section>

  <section>
    <h2>Findings (${escapeHtml(safe.findingCount ?? 0)})</h2>
    ${findingRows
      ? `<div class="scroll"><table><thead><tr><th>Code</th><th>Severity</th><th>Suite</th><th>Location</th><th>Message</th></tr></thead><tbody>${findingRows}</tbody></table></div>`
      : '<div class="panel ok">No Android 16 edge-to-edge, WindowInsets, display cutout, or uni-app safeArea violations detected.</div>'}
  </section>

  <section>
    <h2>TraceFreeze Mobile v5 Contract Bridge</h2>
    <div class="panel">
      <p>Seeded Contract: <code>${escapeHtml(safe.contractBridge?.contractName ?? '')}</code> (<code>version: ${escapeHtml(safe.contractBridge?.contractVersion ?? 5)}</code>, requiredNodes: <code>${escapeHtml(safe.contractBridge?.seededRequiredNodes ?? 0)}</code>, minTouchTargetDp: <code>${escapeHtml(safe.contractBridge?.minTouchTargetDp ?? 48)}dp</code>, safeArea top/bottom: <code>${escapeHtml(safe.contractBridge?.safeArea?.top ?? 112)}px / ${escapeHtml(safe.contractBridge?.safeArea?.bottom ?? 126)}px</code>).</p>
    </div>
  </section>
</main>
</body>
</html>
`;
}

export function formatInsetsTerminalSummary(report, outputDir = null, contractPath = null) {
  const lines = [
    `[insets-gate v${report.version}] ${report.verdict} — ${report.projectName} (targetSdk=${report.project?.targetSdk ?? 'unknown'}, findings=${report.failingFindingCount}/${report.findingCount}, failOn=${report.failOn}, files=${report.project?.filesScanned ?? 0}, modelCalls=0, redactions=${report.redactionsApplied ?? 0})`,
  ];
  for (const step of report.steps) {
    lines.push(`${step.status.toUpperCase().padEnd(7)} ${step.name} - ${step.summary}`);
  }
  for (const f of report.allFindings) {
    const isAdvisory = report.advisoryFindings.some(
      (a) => a.code === f.code && a.target === f.target && a.message === f.message,
    );
    lines.push(`  - [${f.code}] [${f.severity}] ${f.target} — ${f.message}${isAdvisory ? ' (advisory)' : ''}`);
  }
  if (outputDir) {
    lines.push(`Report: ${redactText(join(outputDir, 'report.html')).text}`);
  }
  if (contractPath) {
    lines.push(`Contract v5 Seed: ${redactText(contractPath).text}`);
  }
  return lines.join('\n');
}

// ============================================================================
// CLI Entrypoint
// ============================================================================

export const INSETS_GATE_USAGE =
  'node workflow/insets-gate.mjs scan <project-dir> [--format text|json|markdown|html] [--output <new-dir>] [--emit-contract <new-json-path>] [--fail-on high|medium|low] [--max-file-bytes N] [--max-files N]';

function checkCreateOnlyTarget(rawPath, label) {
  const resolved = assertNoSymlinkPath(rawPath, label, { mustExist: false });
  let exists = false;
  try {
    lstatSync(resolved);
    exists = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (exists) {
    throw new InsetsGateInputError(
      `${label} target already exists (create-only): ${redactText(rawPath).text}`,
      'E_OUTPUT_EXISTS',
    );
  }
  return resolved;
}

export function runInsetsGateCli(argv, io = { stdout: (s) => console.log(s), stderr: (s) => console.error(s) }) {
  if (argv.includes('--version')) {
    io.stdout(`insets-gate ${INSETS_GATE_VERSION}`);
    return 0;
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    io.stdout(`Usage: ${INSETS_GATE_USAGE}`);
    return 0;
  }

  const subcommand = argv[0];
  if (subcommand !== 'scan') {
    io.stderr(`E_USAGE: Expected subcommand "scan".\nUsage: ${INSETS_GATE_USAGE}`);
    return 2;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: {
        format: { type: 'string', default: 'text' },
        output: { type: 'string' },
        'emit-contract': { type: 'string' },
        'fail-on': { type: 'string', default: 'low' },
        'max-file-bytes': { type: 'string' },
        'max-files': { type: 'string' },
        version: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    io.stderr(`E_USAGE: ${redactText(error.message).text}\nUsage: ${INSETS_GATE_USAGE}`);
    return 2;
  }

  const format = String(parsed.values.format ?? 'text').toLowerCase();
  const failOn = String(parsed.values['fail-on'] ?? 'low').toLowerCase();

  const emitUnable = (code, message) => {
    const safeMsg = redactText(message).text;
    if (format === 'json') {
      io.stderr(JSON.stringify({ verdict: 'UNABLE', exitCode: 2, code, error: safeMsg }));
    } else {
      io.stderr(`${code}: ${safeMsg}`);
    }
    return 2;
  };

  if (!['text', 'json', 'markdown', 'html'].includes(format)) {
    io.stderr(`E_USAGE: Invalid --format "${redactText(format).text}"; expected text, json, markdown, or html.`);
    return 2;
  }
  if (!['high', 'medium', 'low'].includes(failOn)) {
    return emitUnable('E_USAGE', `Invalid --fail-on "${failOn}"; expected high, medium, or low.`);
  }
  if (parsed.positionals.length !== 1) {
    return emitUnable('E_USAGE', `Expected exactly one <project-dir> argument.\nUsage: ${INSETS_GATE_USAGE}`);
  }

  let maxFileBytes = DEFAULT_MAX_FILE_BYTES;
  if (parsed.values['max-file-bytes'] !== undefined) {
    if (!/^\d+$/.test(parsed.values['max-file-bytes'])) {
      return emitUnable('E_USAGE', `--max-file-bytes must be a positive integer, got "${parsed.values['max-file-bytes']}".`);
    }
    maxFileBytes = Number.parseInt(parsed.values['max-file-bytes'], 10);
    if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) {
      return emitUnable('E_USAGE', '--max-file-bytes must be > 0.');
    }
  }

  let maxFiles = DEFAULT_MAX_FILES;
  if (parsed.values['max-files'] !== undefined) {
    if (!/^\d+$/.test(parsed.values['max-files'])) {
      return emitUnable('E_USAGE', `--max-files must be a positive integer, got "${parsed.values['max-files']}".`);
    }
    maxFiles = Number.parseInt(parsed.values['max-files'], 10);
    if (!Number.isSafeInteger(maxFiles) || maxFiles <= 0) {
      return emitUnable('E_USAGE', '--max-files must be > 0.');
    }
  }

  const projectDirArg = parsed.positionals[0];
  let outputDir = null;
  let emitContractPath = null;

  try {
    if (parsed.values.output !== undefined) {
      outputDir = checkCreateOnlyTarget(parsed.values.output, 'output');
    }
    if (parsed.values['emit-contract'] !== undefined) {
      emitContractPath = checkCreateOnlyTarget(parsed.values['emit-contract'], 'emit-contract');
    }
  } catch (error) {
    if (error instanceof InsetsGateInputError) {
      return emitUnable(error.code, error.message);
    }
    return emitUnable('E_OUTPUT_INVALID', error.message);
  }

  try {
    const { report, contractSeed } = scanProjectInsets(projectDirArg, {
      failOn,
      maxFileBytes,
      maxFiles,
      displayProjectDir: projectDirArg,
    });

    if (outputDir) {
      try {
        mkdirSync(dirname(outputDir), { recursive: true });
        mkdirSync(outputDir);
      } catch (error) {
        if (error.code === 'EEXIST') {
          return emitUnable('E_OUTPUT_EXISTS', `Output directory already exists (create-only): ${parsed.values.output}`);
        }
        throw error;
      }
      writeFileSync(join(outputDir, 'report.json'), JSON.stringify(report, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      writeFileSync(join(outputDir, 'report.md'), renderInsetsMarkdownReport(report), { encoding: 'utf8', flag: 'wx' });
      writeFileSync(join(outputDir, 'report.html'), renderInsetsHtmlReport(report), { encoding: 'utf8', flag: 'wx' });
    }

    if (emitContractPath) {
      mkdirSync(dirname(emitContractPath), { recursive: true });
      try {
        writeFileSync(emitContractPath, JSON.stringify(contractSeed, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      } catch (error) {
        if (error.code === 'EEXIST') {
          return emitUnable('E_OUTPUT_EXISTS', `Contract output file already exists (create-only): ${parsed.values['emit-contract']}`);
        }
        throw error;
      }
    }

    if (format === 'json') {
      io.stdout(JSON.stringify(report, null, 2));
    } else if (format === 'markdown') {
      io.stdout(renderInsetsMarkdownReport(report));
    } else if (format === 'html') {
      io.stdout(renderInsetsHtmlReport(report));
    } else {
      io.stdout(formatInsetsTerminalSummary(report, parsed.values.output ?? null, parsed.values['emit-contract'] ?? null));
    }
    return report.verdict === 'PASS' ? 0 : 1;
  } catch (error) {
    if (error instanceof InsetsGateInputError) {
      return emitUnable(error.code, error.message);
    }
    return emitUnable('E_INTERNAL', error?.message ?? String(error));
  }
}

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  process.exitCode = runInsetsGateCli(process.argv.slice(2));
}
