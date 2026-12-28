import { createHash } from 'node:crypto';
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
import { stripCStyleComments, stripXmlComments } from './insets-gate.mjs';
import { parseAndroidBounds } from './tracefreeze-android.mjs';
import {
  REDACTED_SECRET_PLACEHOLDER,
  USER_HOME_PLACEHOLDER,
  redactText as baseRedactText,
} from './tracefreeze-v4.mjs';

export const A11Y_PRIVACY_GATE_VERSION = '0.7.0';
export const REDACTED_PII_PLACEHOLDER = '<REDACTED_PII>';
export const DEFAULT_MAX_PROJECT_FILE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_FILES = 2000;

const MAX_XML_DEPTH = 64;
const MAX_XML_NODES = 10000;
const MAX_ENTITIES_EXPANDED = 50000;
const SEVERITY_RANK = { LOW: 1, MEDIUM: 2, HIGH: 3 };
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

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

const PROJECT_TEXT_EXTENSIONS = new Set([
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

export class A11yPrivacyGateInputError extends Error {
  constructor(message, code = 'E_INPUT') {
    super(message);
    this.name = 'A11yPrivacyGateInputError';
    this.code = code;
  }
}

// ============================================================================
// PII / Secret Detection, Luhn Validation & Comprehensive Redaction
// ============================================================================

export function isValidLuhn(rawDigits) {
  const digits = String(rawDigits ?? '').replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  let doubleIt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (doubleIt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    doubleIt = !doubleIt;
  }
  return sum % 10 === 0;
}

function fingerprintValue(raw) {
  return `sha256:${createHash('sha256').update(String(raw)).digest('hex').slice(0, 12)}`;
}

const SECRET_TOKEN_DETECTORS = [
  { type: 'jwt_token', placeholder: REDACTED_SECRET_PLACEHOLDER, regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { type: 'bearer_token', placeholder: REDACTED_SECRET_PLACEHOLDER, regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi },
  { type: 'api_secret', placeholder: REDACTED_SECRET_PLACEHOLDER, regex: /\bgithub_pat_[A-Za-z0-9_]{6,}\b/g },
  { type: 'api_secret', placeholder: REDACTED_SECRET_PLACEHOLDER, regex: /\bgh[pous]_[A-Za-z0-9_]{6,}\b/g },
  { type: 'api_secret', placeholder: REDACTED_SECRET_PLACEHOLDER, regex: /\bsk-[A-Za-z0-9_-]{6,}\b/g },
  { type: 'api_secret', placeholder: REDACTED_SECRET_PLACEHOLDER, regex: /\b(?:AKIA|ASIA)[0-9A-Z]{8,}\b/g },
  { type: 'api_secret', placeholder: REDACTED_SECRET_PLACEHOLDER, regex: /\bAIza[0-9A-Za-z_-]{8,}\b/g },
  { type: 'api_secret', placeholder: REDACTED_SECRET_PLACEHOLDER, regex: /\bxox[baprs]-[0-9A-Za-z-]{6,}\b/g },
  { type: 'api_secret', placeholder: REDACTED_SECRET_PLACEHOLDER, regex: /\bglpat-[0-9A-Za-z_-]{6,}\b/g },
];

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}\b/g;
const US_SSN_RE = /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g;
const CN_ID_RE = /\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/g;
const PAN_CANDIDATE_RE = /(?<!\d)(?:[2-6]\d{3}(?:[ -]?\d{4}){2,3}(?:[ -]?\d{1,3})?|3[47]\d{2}[ -]?\d{6}[ -]?\d{5}|3(?:0[0-5]|[68]\d)\d[ -]?\d{6}[ -]?\d{4})(?!\d)/g;
const PHONE_DETECTORS = [
  // International E.164 / grouped format e.g. +1-555-019-2834, +86 138-0013-8000, +44 20 7946 0958
  /(?<![A-Za-z0-9+])\+[1-9]\d{0,2}(?:[\s.-]?\(?\d{2,4}\)?){2,4}(?!\d)/g,
  // US/NA local formatted phone (555) 019-2834 or 555-019-2834
  /(?<!\d)(?:\(\d{3}\)\s*|\d{3}[-.\s])\d{3}[-.\s]\d{4}(?!\d)/g,
  // Mainland China 11-digit mobile number 1[3-9]x xxxx xxxx
  /(?<!\d)1[3-9]\d(?:[\s-]?\d{4}){2}(?!\d)/g,
];

function overlapsAny(start, end, intervals) {
  for (const iv of intervals) {
    if (start < iv.end && end > iv.start) return true;
  }
  return false;
}

export function detectPiiMatches(text) {
  if (typeof text !== 'string' || !text) return [];
  if (text.trim() === REDACTED_PII_PLACEHOLDER || text.trim() === REDACTED_SECRET_PLACEHOLDER) return [];

  const matches = [];
  const claimed = [];

  const addMatch = (start, end, value, type, placeholder) => {
    if (overlapsAny(start, end, claimed)) return;
    claimed.push({ start, end });
    matches.push({ start, end, value, type, placeholder, fingerprint: fingerprintValue(value) });
  };

  // 1. Secret tokens first (JWT/Bearer/ghp_/sk-/AKIA)
  for (const det of SECRET_TOKEN_DETECTORS) {
    const rx = new RegExp(det.regex.source, det.regex.flags);
    for (const m of text.matchAll(rx)) {
      addMatch(m.index, m.index + m[0].length, m[0], det.type, det.placeholder);
    }
  }

  // 2. Email addresses
  for (const m of text.matchAll(new RegExp(EMAIL_RE.source, EMAIL_RE.flags))) {
    addMatch(m.index, m.index + m[0].length, m[0], 'email', REDACTED_PII_PLACEHOLDER);
  }

  // 3. Luhn-valid Payment Card PANs (check before phone/national-id so 16-digit PAN isn't misclassified)
  for (const m of text.matchAll(new RegExp(PAN_CANDIDATE_RE.source, PAN_CANDIDATE_RE.flags))) {
    const raw = m[0].trim();
    const digits = raw.replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && isValidLuhn(digits)) {
      addMatch(m.index, m.index + raw.length, raw, 'payment_card_pan', REDACTED_PII_PLACEHOLDER);
    }
  }

  // 4. National IDs (US SSN & CN 18-digit Resident ID)
  for (const m of text.matchAll(new RegExp(CN_ID_RE.source, CN_ID_RE.flags))) {
    addMatch(m.index, m.index + m[0].length, m[0], 'national_id', REDACTED_PII_PLACEHOLDER);
  }
  for (const m of text.matchAll(new RegExp(US_SSN_RE.source, US_SSN_RE.flags))) {
    addMatch(m.index, m.index + m[0].length, m[0], 'national_id', REDACTED_PII_PLACEHOLDER);
  }

  // 5. Phone numbers
  for (const phoneRx of PHONE_DETECTORS) {
    const rx = new RegExp(phoneRx.source, phoneRx.flags);
    for (const m of text.matchAll(rx)) {
      const digits = m[0].replace(/\D/g, '');
      if (digits.length < 10 || digits.length > 15) continue;
      // Avoid matching ISO dates like 2026-12-28
      if (/^(?:19|20)\d{2}-\d{2}-\d{2}$/.test(m[0])) continue;
      addMatch(m.index, m.index + m[0].length, m[0], 'phone', REDACTED_PII_PLACEHOLDER);
    }
  }

  matches.sort((a, b) => a.start - b.start);
  return matches;
}

export function redactPrivacyText(text, extraSensitiveLiterals = null) {
  if (typeof text !== 'string' || !text) return { text: String(text ?? ''), count: 0 };
  // First apply host-path and base secret redaction from tracefreeze-v4
  const base = baseRedactText(text);
  let result = base.text;
  let count = base.count;

  // Replace any explicitly captured non-trivial unmasked secrets (e.g. AP202 passphrases) if provided
  if (extraSensitiveLiterals && extraSensitiveLiterals.size > 0) {
    const sortedLiterals = [...extraSensitiveLiterals]
      .filter((s) => typeof s === 'string' && s.length >= 6 && !/^\d{1,7}$/.test(s))
      .sort((a, b) => b.length - a.length);
    for (const lit of sortedLiterals) {
      if (result.includes(lit)) {
        const parts = result.split(lit);
        count += parts.length - 1;
        result = parts.join(REDACTED_PII_PLACEHOLDER);
      }
    }
  }

  // Replace all remaining PII & secret matches
  const matches = detectPiiMatches(result);
  if (matches.length > 0) {
    let rebuilt = '';
    let cursor = 0;
    for (const m of matches) {
      rebuilt += result.slice(cursor, m.start) + m.placeholder;
      cursor = m.end;
      count += 1;
    }
    rebuilt += result.slice(cursor);
    result = rebuilt;
  }

  return { text: result, count };
}

export function redactPrivacyValue(value, extraSensitiveLiterals = null) {
  if (typeof value === 'string') {
    const { text, count } = redactPrivacyText(value, extraSensitiveLiterals);
    return { value: text, count };
  }
  if (Array.isArray(value)) {
    let total = 0;
    const out = [];
    for (const item of value) {
      const r = redactPrivacyValue(item, extraSensitiveLiterals);
      out.push(r.value);
      total += r.count;
    }
    return { value: out, count: total };
  }
  if (isPlainObject(value)) {
    let total = 0;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      const rk = redactPrivacyText(k, extraSensitiveLiterals);
      const rv = redactPrivacyValue(v, extraSensitiveLiterals);
      out[rk.text] = rv.value;
      total += rk.count + rv.count;
    }
    return { value: out, count: total };
  }
  return { value, count: 0 };
}

// ============================================================================
// Safe Filesystem, Traversal, Symlink & Create-Only Guards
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
    throw new A11yPrivacyGateInputError(`${label} path must be a non-empty string.`, 'E_USAGE');
  }
  if (rawPath.includes('\u0000')) {
    throw new A11yPrivacyGateInputError(`${label} path contains a null byte.`, 'E_PATH_INVALID');
  }
  if (hasPathTraversalSegment(rawPath)) {
    throw new A11yPrivacyGateInputError(
      `${label} path rejects ".." traversal segments: ${redactPrivacyText(rawPath).text}`,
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
        throw new A11yPrivacyGateInputError(
          `${label} path not found: ${redactPrivacyText(rawPath).text}`,
          expectDir ? 'E_DIR_NOT_FOUND' : 'E_FILE_NOT_FOUND',
        );
      }
      throw new A11yPrivacyGateInputError(
        `Cannot stat ${label} path "${redactPrivacyText(rawPath).text}": ${error.code ?? error.message}`,
        'E_FILE_READ',
      );
    }
    if (st.isSymbolicLink()) {
      throw new A11yPrivacyGateInputError(
        `${label} rejects symlink/reparse point: ${redactPrivacyText(current).text}`,
        'E_SYMLINK_REJECTED',
      );
    }
    if (isLast && expectDir && !st.isDirectory()) {
      throw new A11yPrivacyGateInputError(
        `${label} must be a directory: ${redactPrivacyText(rawPath).text}`,
        'E_NOT_DIRECTORY',
      );
    }
    if (isLast && expectFile && !st.isFile()) {
      throw new A11yPrivacyGateInputError(
        `${label} must be a regular file: ${redactPrivacyText(rawPath).text}`,
        'E_NOT_REGULAR_FILE',
      );
    }
  }

  if (mustExist) {
    let targetStat;
    try {
      targetStat = lstatSync(resolved);
    } catch (error) {
      throw new A11yPrivacyGateInputError(
        `${label} path not found: ${redactPrivacyText(rawPath).text} (${error.code ?? error.message})`,
        expectDir ? 'E_DIR_NOT_FOUND' : 'E_FILE_NOT_FOUND',
      );
    }
    if (targetStat.isSymbolicLink()) {
      throw new A11yPrivacyGateInputError(
        `${label} rejects symlink/reparse point: ${redactPrivacyText(resolved).text}`,
        'E_SYMLINK_REJECTED',
      );
    }
    if (expectDir && !targetStat.isDirectory()) {
      throw new A11yPrivacyGateInputError(
        `${label} must be a directory: ${redactPrivacyText(rawPath).text}`,
        'E_NOT_DIRECTORY',
      );
    }
    if (expectFile && !targetStat.isFile()) {
      throw new A11yPrivacyGateInputError(
        `${label} must be a regular file: ${redactPrivacyText(rawPath).text}`,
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
          throw new A11yPrivacyGateInputError(
            `${label} rejects symlink/reparse point target mismatch: ${redactPrivacyText(rawPath).text}`,
            'E_SYMLINK_REJECTED',
          );
        }
      }
    } catch (error) {
      if (error instanceof A11yPrivacyGateInputError) throw error;
      throw new A11yPrivacyGateInputError(
        `Cannot resolve ${label} path "${redactPrivacyText(rawPath).text}": ${error.code ?? error.message}`,
        'E_FILE_READ',
      );
    }
  }

  return resolved;
}

function readSafeUtf8File(rawPath, label, maxFileBytes = DEFAULT_MAX_ARTIFACT_BYTES) {
  const resolved = assertNoSymlinkPath(rawPath, label, { mustExist: true, expectFile: true });
  let fd = null;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(resolved, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new A11yPrivacyGateInputError(`${label} must be a regular file: ${redactPrivacyText(rawPath).text}`, 'E_NOT_REGULAR_FILE');
    }
    if (stat.size > maxFileBytes) {
      throw new A11yPrivacyGateInputError(
        `${label} file exceeds max size limit (${stat.size} > ${maxFileBytes} bytes): ${redactPrivacyText(rawPath).text}`,
        'E_FILE_TOO_LARGE',
      );
    }
    const buffer = readFileSync(fd);
    if (buffer.length > maxFileBytes) {
      throw new A11yPrivacyGateInputError(
        `${label} file exceeds max size limit (${buffer.length} > ${maxFileBytes} bytes): ${redactPrivacyText(rawPath).text}`,
        'E_FILE_TOO_LARGE',
      );
    }
    try {
      return {
        resolved,
        bytes: buffer.length,
        text: new TextDecoder('utf-8', { fatal: true }).decode(buffer),
      };
    } catch {
      throw new A11yPrivacyGateInputError(`${label} file is not valid UTF-8: ${redactPrivacyText(rawPath).text}`, 'E_INVALID_UTF8');
    }
  } catch (error) {
    if (error instanceof A11yPrivacyGateInputError) throw error;
    if (error.code === 'ELOOP') {
      throw new A11yPrivacyGateInputError(`${label} rejects symlink/reparse point: ${redactPrivacyText(rawPath).text}`, 'E_SYMLINK_REJECTED');
    }
    throw new A11yPrivacyGateInputError(
      `Could not read ${label} file "${redactPrivacyText(rawPath).text}": ${error.code ?? error.message}`,
      'E_FILE_READ',
    );
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function readSafeProjectFile(fullPath, realRoot, maxFileBytes) {
  let fd = null;
  try {
    const targetReal = realpathSync(fullPath);
    if (!isPathInsideRoot(targetReal, realRoot)) {
      throw new A11yPrivacyGateInputError(
        `Symlink/reparse escape outside project root rejected: ${redactPrivacyText(fullPath).text}`,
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
    if (error instanceof A11yPrivacyGateInputError) throw error;
    if (error.code === 'ELOOP') {
      throw new A11yPrivacyGateInputError(
        `Symlink rejected while reading project file: ${redactPrivacyText(fullPath).text}`,
        'E_SYMLINK_ESCAPE',
      );
    }
    throw new A11yPrivacyGateInputError(
      `Could not read project file "${redactPrivacyText(fullPath).text}": ${error.code ?? error.message}`,
      'E_FILE_READ',
    );
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function collectProjectFiles(projectDir, { maxFileBytes = DEFAULT_MAX_PROJECT_FILE_BYTES, maxFiles = DEFAULT_MAX_FILES } = {}) {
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
      throw new A11yPrivacyGateInputError(
        `Cannot list directory "${redactPrivacyText(currentDir).text}": ${error.code ?? error.message}`,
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
        throw new A11yPrivacyGateInputError(
          `Cannot stat "${redactPrivacyText(relPath).text}": ${error.code ?? error.message}`,
          'E_FILE_READ',
        );
      }

      if (st.isSymbolicLink()) {
        let linkReal;
        try {
          linkReal = realpathSync(fullPath);
        } catch {
          throw new A11yPrivacyGateInputError(
            `Symlink escape or broken symlink inside project rejected: ${redactPrivacyText(relPath).text}`,
            'E_SYMLINK_ESCAPE',
          );
        }
        if (!isPathInsideRoot(linkReal, realRoot)) {
          throw new A11yPrivacyGateInputError(
            `Symlink escape outside project root rejected: ${redactPrivacyText(relPath).text}`,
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
          throw new A11yPrivacyGateInputError(
            `Directory reparse escape outside project root rejected: ${redactPrivacyText(relPath).text}`,
            'E_SYMLINK_ESCAPE',
          );
        }
        walk(fullPath, depth + 1);
        continue;
      }

      if (!st.isFile()) continue;
      const ext = extname(entry).toLowerCase();
      if (!PROJECT_TEXT_EXTENSIONS.has(ext)) continue;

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
    throw new A11yPrivacyGateInputError(
      `${label} target already exists (create-only): ${redactPrivacyText(rawPath).text}`,
      'E_OUTPUT_EXISTS',
    );
  }
  return resolved;
}

// ============================================================================
// Pure-JS Safe Span-Tracking uiautomator XML Parser & Layout-Preserving Scrubber
// ============================================================================

const PREDEFINED_ENTITIES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
]);

function decodeXmlEntities(raw, label = 'XML') {
  if (!raw.includes('&')) return raw;
  let expandedCount = 0;
  return raw.replace(/&([^;\s&]+);|&/g, (match, entity) => {
    expandedCount += 1;
    if (expandedCount > MAX_ENTITIES_EXPANDED) {
      throw new A11yPrivacyGateInputError(`${label} exceeds maximum entity expansion limit.`, 'E_MALFORMED_XML');
    }
    if (!entity) {
      throw new A11yPrivacyGateInputError(`${label} contains unescaped "&" character.`, 'E_MALFORMED_XML');
    }
    if (PREDEFINED_ENTITIES.has(entity)) {
      return PREDEFINED_ENTITIES.get(entity);
    }
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const hex = entity.slice(2);
      if (!/^[0-9A-Fa-f]+$/.test(hex)) {
        throw new A11yPrivacyGateInputError(`${label} contains invalid hex character reference "&${entity};".`, 'E_MALFORMED_XML');
      }
      const code = Number.parseInt(hex, 16);
      if (code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        throw new A11yPrivacyGateInputError(`${label} contains disallowed Unicode code point "&${entity};".`, 'E_MALFORMED_XML');
      }
      return String.fromCodePoint(code);
    }
    if (entity.startsWith('#')) {
      const dec = entity.slice(1);
      if (!/^[0-9]+$/.test(dec)) {
        throw new A11yPrivacyGateInputError(`${label} contains invalid numeric character reference "&${entity};".`, 'E_MALFORMED_XML');
      }
      const code = Number.parseInt(dec, 10);
      if (code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        throw new A11yPrivacyGateInputError(`${label} contains disallowed Unicode code point "&${entity};".`, 'E_MALFORMED_XML');
      }
      return String.fromCodePoint(code);
    }
    throw new A11yPrivacyGateInputError(
      `${label} rejects unknown/custom entity reference "&${entity};" (XXE/entity expansion blocked).`,
      'E_XXE_REJECTED',
    );
  });
}

function encodeXmlAttrValue(value, quote = '"') {
  let out = String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  if (quote === '"') out = out.replace(/"/g, '&quot;');
  else out = out.replace(/'/g, '&apos;');
  return out;
}

function parseBoolAttr(value) {
  if (value === undefined) return false;
  return String(value).toLowerCase() === 'true';
}

function isXmlNameChar(ch) {
  return /[A-Za-z0-9_.:-]/.test(ch);
}

function isXmlWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

export function parseSafeUiAutomatorXmlWithSpans(xmlInput, label = 'dump') {
  if (typeof xmlInput !== 'string') {
    throw new A11yPrivacyGateInputError(`${label} XML must be a string.`, 'E_MALFORMED_XML');
  }
  const hasBom = xmlInput.startsWith('\uFEFF');
  const src = hasBom ? xmlInput.slice(1) : xmlInput;
  if (!src.trim()) {
    throw new A11yPrivacyGateInputError(`${label} XML is empty.`, 'E_MALFORMED_XML');
  }

  // Anti-XXE / DTD / Billion Laughs guard
  if (/<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i.test(src)) {
    throw new A11yPrivacyGateInputError(
      `${label} XML contains forbidden DTD/DOCTYPE/ENTITY declaration (XXE blocked).`,
      'E_XXE_REJECTED',
    );
  }
  if (/<!\[CDATA\[/i.test(src)) {
    throw new A11yPrivacyGateInputError(
      `${label} XML contains unsupported CDATA section.`,
      'E_MALFORMED_XML',
    );
  }

  const len = src.length;
  let pos = 0;
  let rootSeen = false;
  let rootFinished = false;
  let rotation = 0;
  const stack = [];
  const nodes = [];

  const skipWs = () => {
    while (pos < len && isXmlWhitespace(src[pos])) pos += 1;
  };

  const readName = () => {
    const start = pos;
    while (pos < len && isXmlNameChar(src[pos])) pos += 1;
    if (pos === start) {
      throw new A11yPrivacyGateInputError(`${label} XML expected identifier at offset ${pos}.`, 'E_MALFORMED_XML');
    }
    return src.slice(start, pos);
  };

  const readAttributes = () => {
    const attrs = Object.create(null);
    const spans = Object.create(null);
    while (pos < len) {
      skipWs();
      if (pos >= len) {
        throw new A11yPrivacyGateInputError(`${label} XML unexpected EOF inside tag.`, 'E_MALFORMED_XML');
      }
      if (src[pos] === '>' || (src[pos] === '/' && src[pos + 1] === '>')) {
        break;
      }
      const attrName = readName();
      if (FORBIDDEN_KEYS.has(attrName)) {
        throw new A11yPrivacyGateInputError(`${label} XML contains forbidden attribute "${attrName}".`, 'E_MALFORMED_XML');
      }
      if (Object.hasOwn(attrs, attrName)) {
        throw new A11yPrivacyGateInputError(`${label} XML contains duplicate attribute "${attrName}".`, 'E_MALFORMED_XML');
      }
      skipWs();
      if (src[pos] !== '=') {
        throw new A11yPrivacyGateInputError(`${label} XML expected "=" after attribute "${attrName}" at offset ${pos}.`, 'E_MALFORMED_XML');
      }
      pos += 1;
      skipWs();
      const quote = src[pos];
      if (quote !== '"' && quote !== "'") {
        throw new A11yPrivacyGateInputError(`${label} XML expected quoted attribute value for "${attrName}" at offset ${pos}.`, 'E_MALFORMED_XML');
      }
      pos += 1;
      const valStart = pos;
      while (pos < len && src[pos] !== quote) {
        if (src[pos] === '<') {
          throw new A11yPrivacyGateInputError(`${label} XML contains unescaped "<" inside attribute "${attrName}".`, 'E_MALFORMED_XML');
        }
        pos += 1;
      }
      if (pos >= len) {
        throw new A11yPrivacyGateInputError(`${label} XML unterminated attribute value for "${attrName}".`, 'E_MALFORMED_XML');
      }
      const valEnd = pos;
      const rawVal = src.slice(valStart, valEnd);
      pos += 1;
      attrs[attrName] = decodeXmlEntities(rawVal, label);
      spans[attrName] = { start: valStart, end: valEnd, quote };
    }
    return { attrs, spans };
  };

  while (pos < len) {
    if (src[pos] !== '<') {
      const nextLt = src.indexOf('<', pos);
      const textChunk = nextLt === -1 ? src.slice(pos) : src.slice(pos, nextLt);
      pos = nextLt === -1 ? len : nextLt;
      if (stack.length === 0 && textChunk.trim().length > 0) {
        throw new A11yPrivacyGateInputError(`${label} XML contains unexpected text outside root element.`, 'E_MALFORMED_XML');
      }
      if (textChunk.length > 0) {
        decodeXmlEntities(textChunk, label);
      }
      continue;
    }

    if (src.startsWith('<!--', pos)) {
      const endComment = src.indexOf('-->', pos + 4);
      if (endComment === -1) {
        throw new A11yPrivacyGateInputError(`${label} XML contains unterminated comment.`, 'E_MALFORMED_XML');
      }
      pos = endComment + 3;
      continue;
    }

    if (src.startsWith('<?', pos)) {
      const endPi = src.indexOf('?>', pos + 2);
      if (endPi === -1) {
        throw new A11yPrivacyGateInputError(`${label} XML contains unterminated processing instruction.`, 'E_MALFORMED_XML');
      }
      const piBody = src.slice(pos + 2, endPi).trim();
      if (/^xml(?:\s|$)/i.test(piBody)) {
        if (rootSeen) {
          throw new A11yPrivacyGateInputError(`${label} XML declaration must appear before root element.`, 'E_MALFORMED_XML');
        }
        const encMatch = piBody.match(/encoding\s*=\s*["']([^"']+)["']/i);
        if (encMatch && encMatch[1].toLowerCase() !== 'utf-8') {
          throw new A11yPrivacyGateInputError(
            `${label} XML unsupported encoding "${encMatch[1]}"; expected UTF-8.`,
            'E_MALFORMED_XML',
          );
        }
      }
      pos = endPi + 2;
      continue;
    }

    if (src.startsWith('<!', pos)) {
      throw new A11yPrivacyGateInputError(`${label} XML contains forbidden declaration (XXE/DTD blocked).`, 'E_XXE_REJECTED');
    }

    if (src.startsWith('</', pos)) {
      pos += 2;
      const closeName = readName();
      skipWs();
      if (src[pos] !== '>') {
        throw new A11yPrivacyGateInputError(`${label} XML malformed closing tag "</${closeName}".`, 'E_MALFORMED_XML');
      }
      pos += 1;
      if (stack.length === 0) {
        throw new A11yPrivacyGateInputError(`${label} XML unexpected closing tag "</${closeName}>".`, 'E_MALFORMED_XML');
      }
      const top = stack.pop();
      if (top.tag !== closeName) {
        throw new A11yPrivacyGateInputError(
          `${label} XML mismatched closing tag: expected "</${top.tag}>", got "</${closeName}>".`,
          'E_MALFORMED_XML',
        );
      }
      if (stack.length === 0) rootFinished = true;
      continue;
    }

    if (rootFinished) {
      throw new A11yPrivacyGateInputError(`${label} XML contains trailing element after root closing tag.`, 'E_MALFORMED_XML');
    }

    pos += 1;
    const tag = readName();
    const { attrs, spans } = readAttributes();
    let selfClosing = false;
    if (src[pos] === '/' && src[pos + 1] === '>') {
      selfClosing = true;
      pos += 2;
    } else if (src[pos] === '>') {
      pos += 1;
    } else {
      throw new A11yPrivacyGateInputError(`${label} XML malformed tag "<${tag}".`, 'E_MALFORMED_XML');
    }

    const depth = stack.length;
    if (depth >= MAX_XML_DEPTH) {
      throw new A11yPrivacyGateInputError(`${label} XML exceeds maximum nesting depth (${MAX_XML_DEPTH}).`, 'E_MALFORMED_XML');
    }

    if (!rootSeen) {
      if (tag !== 'hierarchy') {
        throw new A11yPrivacyGateInputError(
          `${label} XML root element must be <hierarchy>, got <${tag}>.`,
          'E_MALFORMED_XML',
        );
      }
      rootSeen = true;
      rotation = attrs.rotation !== undefined ? Number.parseInt(attrs.rotation, 10) || 0 : 0;
      if (selfClosing) rootFinished = true;
      else stack.push({ tag: 'hierarchy', nodeIndex: -1 });
      continue;
    }

    if (tag === 'node') {
      if (nodes.length >= MAX_XML_NODES) {
        throw new A11yPrivacyGateInputError(`${label} XML exceeds maximum node limit (${MAX_XML_NODES}).`, 'E_MALFORMED_XML');
      }
      const boundsRaw = attrs.bounds ?? '';
      const bounds = boundsRaw ? parseAndroidBounds(boundsRaw) : null;
      if (boundsRaw && !bounds) {
        throw new A11yPrivacyGateInputError(
          `${label} XML node[${nodes.length}] has invalid bounds "${boundsRaw}".`,
          'E_MALFORMED_XML',
        );
      }
      const nodeIndex = nodes.length;
      nodes.push({
        nodeIndex,
        depth,
        resourceId: attrs['resource-id'] ?? '',
        className: attrs.class ?? '',
        packageName: attrs.package ?? '',
        text: attrs.text ?? '',
        contentDesc: attrs['content-desc'] ?? '',
        hint: attrs.hint ?? '',
        clickable: parseBoolAttr(attrs.clickable),
        longClickable: parseBoolAttr(attrs['long-clickable']),
        focusable: parseBoolAttr(attrs.focusable),
        enabled: attrs.enabled === undefined ? true : parseBoolAttr(attrs.enabled),
        password: parseBoolAttr(attrs.password),
        hasPasswordAttr: Object.hasOwn(attrs, 'password'),
        displayed: attrs.displayed === undefined ? true : parseBoolAttr(attrs.displayed),
        boundsRaw,
        bounds,
        attrSpans: spans,
      });

      if (!selfClosing) {
        stack.push({ tag, nodeIndex });
      }
    } else if (!selfClosing) {
      stack.push({ tag, nodeIndex: -1 });
    }
  }

  if (!rootSeen || !rootFinished || stack.length > 0) {
    throw new A11yPrivacyGateInputError(`${label} XML is truncated or has unclosed tags.`, 'E_MALFORMED_XML');
  }

  return { src, hasBom, rotation, nodes };
}

function scrubStringWithMatches(str, matches) {
  if (!matches || matches.length === 0) return str;
  let out = '';
  let cursor = 0;
  for (const m of matches) {
    out += str.slice(cursor, m.start) + REDACTED_PII_PLACEHOLDER;
    cursor = m.end;
  }
  out += str.slice(cursor);
  return out;
}

export function applyXmlScrubPatches(parsedXml, patches) {
  if (!patches || patches.length === 0) {
    return (parsedXml.hasBom ? '\uFEFF' : '') + parsedXml.src;
  }
  const sorted = [...patches].sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const patch of sorted) {
    if (patch.start < cursor) continue;
    out += parsedXml.src.slice(cursor, patch.start);
    out += encodeXmlAttrValue(patch.replacement, patch.quote);
    cursor = patch.end;
  }
  out += parsedXml.src.slice(cursor);
  return (parsedXml.hasBom ? '\uFEFF' : '') + out;
}

// ============================================================================
// Line Helpers & Static Source Rules (AP101, AP102)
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

const SENSITIVE_SCREEN_NAME_RE =
  /(?:payment|checkout|login|signin|sign[_-]?in|auth|kyc|wallet|card|password|passwd|pin|otp|billing|bank|vault|credential|transfer|secret|identity|verify)/i;

const SENSITIVE_FIELD_RE =
  /(?:^|[^A-Za-z0-9])(?:password|passwd|pwd|pin(?:code|number)?|otp(?:code)?|cvv|cvc|card(?:number|pan|no|num)?|pan|id[_-]?number|idnumber|ssn|passcode|secret(?:key|code)?|security[_-]?code)(?:$|[^A-Za-z0-9])|(?:password|passwd|pinCode|otpCode|cvv|cvc|cardNumber|cardPan|idNumber|ssn|passcode|secretCode)/i;

const RE_ANDROID_FLAG_SECURE =
  /\b(?:WindowManager\.LayoutParams\.FLAG_SECURE|LayoutParams\.FLAG_SECURE|FLAG_SECURE)\b/;

const RE_UNIAPP_SECURE_FLAG =
  /\b(?:FLAG_SECURE|setVisualEffectOnCapture)\b/;

function stripVueComments(src) {
  // Strip HTML comments across file and JS/CSS comments inside <script> / <style> blocks preserving newlines
  let out = stripXmlComments(src);
  out = out.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (_, open, body, close) => {
    return `${open}${stripCStyleComments(body)}${close}`;
  });
  out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_, open, body, close) => {
    return `${open}${stripCStyleComments(body)}${close}`;
  });
  return out;
}

function classifyProjectFiles(files) {
  const gradleFiles = [];
  const manifestFiles = [];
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
    } else if (file.name === 'AndroidManifest.xml') {
      manifestFiles.push(file);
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
    manifestFiles,
    layoutFiles,
    kotlinJavaFiles,
    pagesJsonFiles,
    uniManifestFiles,
    vueFiles,
  };
}

function evaluateAP1xxStaticProject(classified) {
  const findings = [];
  const sensitiveScreensChecked = [];
  const sensitiveInputsChecked = [];

  // Pre-index Kotlin/Java files for inheritance and Flag Secure checks
  const ktIndexed = classified.kotlinJavaFiles.map((file) => {
    const stripped = stripCStyleComments(file.text);
    const lineStarts = buildLineStarts(stripped);
    const hasFlagSecure = RE_ANDROID_FLAG_SECURE.test(stripped);
    const classes = [];
    for (const m of stripped.matchAll(/\b(?:open\s+|abstract\s+|final\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*<[^>]*>)?\s*(?:\([^)]*\))?\s*(?::|\bextends\b)?\s*([A-Za-z0-9_.,\s<>()]*)/g)) {
      classes.push({
        name: m[1],
        supers: (m[2] ?? '').trim(),
        line: offsetToLine(lineStarts, m.index),
      });
    }
    const composables = [];
    for (const m of stripped.matchAll(/@Composable\s+(?:private\s+|internal\s+|public\s+)?fun\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
      composables.push({
        name: m[1],
        line: offsetToLine(lineStarts, m.index),
      });
    }
    return { file, stripped, lineStarts, hasFlagSecure, classes, composables };
  });

  const securedClasses = new Set();
  for (const item of ktIndexed) {
    if (item.hasFlagSecure) {
      for (const cls of item.classes) securedClasses.add(cls.name);
    }
  }

  const inheritsFlagSecure = (cls) => {
    for (const baseName of securedClasses) {
      if (new RegExp(`\\b${baseName}\\b`).test(cls.supers)) return true;
    }
    return false;
  };

  const composableHostedBySecureActivity = (compName) => {
    const rx = new RegExp(`\\b${compName}\\s*\\(`);
    for (const item of ktIndexed) {
      if (!item.hasFlagSecure) continue;
      if (item.classes.some((c) => /Activity\b/i.test(c.name) || /Activity\b/.test(c.supers)) && rx.test(item.stripped)) {
        return true;
      }
    }
    return false;
  };

  // --- AP101: Sensitive Android Activities, Compose Screens & uni-app Pages missing FLAG_SECURE ---
  for (const item of ktIndexed) {
    const fileStem = basename(item.file.name, item.file.ext);
    const activityClasses = item.classes.filter((c) => /Activity$/i.test(c.name) || /\b(?:AppCompatActivity|ComponentActivity|FragmentActivity|Activity)\b/.test(c.supers));

    let flaggedFileForAp101 = false;
    for (const cls of activityClasses) {
      const isSensitive =
        SENSITIVE_SCREEN_NAME_RE.test(cls.name) ||
        SENSITIVE_SCREEN_NAME_RE.test(fileStem) ||
        SENSITIVE_FIELD_RE.test(item.stripped);
      if (!isSensitive) continue;
      sensitiveScreensChecked.push(`${item.file.relPath}:${cls.line}`);
      if (!item.hasFlagSecure && !inheritsFlagSecure(cls)) {
        flaggedFileForAp101 = true;
        findings.push({
          code: 'AP101',
          severity: 'HIGH',
          suite: 'ap1xx',
          file: item.file.relPath,
          line: cls.line,
          target: `${item.file.relPath}:${cls.line}`,
          message: `Sensitive Android Activity "${cls.name}" does not set WindowManager.LayoutParams.FLAG_SECURE; screen contents and sensitive inputs remain exposed to screen capture and non-secure accessibility scraping.`,
          details: { framework: 'android', symbol: cls.name, kind: 'activity' },
        });
      }
    }

    if (!flaggedFileForAp101 && activityClasses.length === 0 && item.composables.length > 0) {
      for (const comp of item.composables) {
        const isSensitive =
          SENSITIVE_SCREEN_NAME_RE.test(comp.name) ||
          SENSITIVE_SCREEN_NAME_RE.test(fileStem);
        if (!isSensitive) continue;
        sensitiveScreensChecked.push(`${item.file.relPath}:${comp.line}`);
        if (!item.hasFlagSecure && !composableHostedBySecureActivity(comp.name)) {
          findings.push({
            code: 'AP101',
            severity: 'HIGH',
            suite: 'ap1xx',
            file: item.file.relPath,
            line: comp.line,
            target: `${item.file.relPath}:${comp.line}`,
            message: `Sensitive Compose screen "${comp.name}" has no FLAG_SECURE guard in file or hosting Activity.`,
            details: { framework: 'jetpack-compose', symbol: comp.name, kind: 'composable' },
          });
        }
      }
    }
  }

  // uni-app / uni-app x Vue pages AP101
  for (const file of classified.vueFiles) {
    const stripped = stripVueComments(file.text);
    const isSensitivePage =
      SENSITIVE_SCREEN_NAME_RE.test(file.relPath) ||
      SENSITIVE_FIELD_RE.test(stripped);
    if (!isSensitivePage) continue;
    sensitiveScreensChecked.push(`${file.relPath}:1`);
    if (!RE_UNIAPP_SECURE_FLAG.test(stripped)) {
      findings.push({
        code: 'AP101',
        severity: 'HIGH',
        suite: 'ap1xx',
        file: file.relPath,
        line: 1,
        target: `${file.relPath}:1`,
        message: `Sensitive uni-app page "${file.relPath}" lacks native FLAG_SECURE / uni.setVisualEffectOnCapture screen protection.`,
        details: { framework: 'uni-app', symbol: file.relPath, kind: 'vue_page' },
      });
    }
  }

  // --- AP102: Sensitive Inputs Unmasked / Lacking A11y Protection / PII in contentDescription or aria-label ---

  // 1) Android XML layouts
  for (const file of classified.layoutFiles) {
    const stripped = stripXmlComments(file.text);
    const lineStarts = buildLineStarts(stripped);
    const tagRe = /<([A-Za-z0-9_.$]+)\b([\s\S]*?)(\/?>)/g;
    for (const m of stripped.matchAll(tagRe)) {
      const tag = m[1];
      const attrs = m[2] ?? '';
      const line = offsetToLine(lineStarts, m.index);
      const idMatch = attrs.match(/android:id\s*=\s*["']@\+?id\/([^"']+)["']/);
      const hintMatch = attrs.match(/android:hint\s*=\s*["']([^"']+)["']/);
      const descMatch = attrs.match(/android:contentDescription\s*=\s*["']([^"']+)["']/);
      const autofillMatch = attrs.match(/android:autofillHints\s*=\s*["']([^"']+)["']/);
      const inputTypeMatch = attrs.match(/android:inputType\s*=\s*["']([^"']+)["']/);
      const impA11yMatch = attrs.match(/android:importantForAccessibility\s*=\s*["']([^"']+)["']/);
      const legacyPwdMatch = attrs.match(/android:password\s*=\s*["']true["']/i);

      const id = idMatch?.[1] ?? '';
      const hint = hintMatch?.[1] ?? '';
      const desc = descMatch?.[1] ?? '';
      const autofill = autofillMatch?.[1] ?? '';
      const inputType = inputTypeMatch?.[1] ?? '';
      const impA11y = impA11yMatch?.[1] ?? '';

      // Check PII variable / binding / literal inside android:contentDescription
      if (desc && (/@\{[^}]*(?:password|passwd|pin|otp|cvv|cvc|card|pan|email|phone|ssn|idNumber|id_number|token|secret)[^}]*\}/i.test(desc) || detectPiiMatches(desc).length > 0)) {
        findings.push({
          code: 'AP102',
          severity: 'HIGH',
          suite: 'ap1xx',
          file: file.relPath,
          line,
          target: `${file.relPath}:${line}`,
          message: `Android XML view <${tag}>${id ? ` (@+id/${id})` : ''} embeds sensitive PII expression or literal directly in android:contentDescription.`,
          details: { framework: 'android-xml', kind: 'content_description_pii', tag, id: id || null },
        });
      }

      const isEditInput = /(?:^|\.)(?:EditText|TextInputEditText|AppCompatEditText|AutoCompleteTextView|PinEditText|OtpEditText)$/i.test(tag);
      if (!isEditInput) continue;

      const combinedMeta = `${id} ${hint} ${autofill}`;
      if (!SENSITIVE_FIELD_RE.test(combinedMeta)) continue;

      sensitiveInputsChecked.push(`${file.relPath}:${line}`);
      const hasPasswordMask =
        /\b(?:textPassword|numberPassword|textWebPassword)\b/.test(inputType) ||
        Boolean(legacyPwdMatch);
      const hasA11yHide = /^(?:no|noHideDescendants)$/i.test(impA11y);

      if (!hasPasswordMask || !hasA11yHide) {
        const missing = [];
        if (!hasPasswordMask) missing.push('password inputType (textPassword/numberPassword)');
        if (!hasA11yHide) missing.push('android:importantForAccessibility="no"');
        findings.push({
          code: 'AP102',
          severity: 'HIGH',
          suite: 'ap1xx',
          file: file.relPath,
          line,
          target: `${file.relPath}:${line}`,
          message: `Sensitive XML input <${tag}>${id ? ` (@+id/${id})` : ''} is missing ${missing.join(' and ')}.`,
          details: { framework: 'android-xml', kind: 'unmasked_input', tag, id: id || null, hasPasswordMask, hasA11yHide },
        });
      }
    }
  }

  // 2) Kotlin / Java (Jetpack Compose & View contentDescription)
  for (const item of ktIndexed) {
    const { file, stripped, lineStarts } = item;

    // 2a. Sensitive Compose TextField / OutlinedTextField / BasicTextField
    const tfRe = /\b(OutlinedTextField|TextField|BasicTextField)\s*\(/g;
    for (const m of stripped.matchAll(tfRe)) {
      const openParenIdx = m.index + m[0].length - 1;
      const callBlock = readBalanced(stripped, openParenIdx, '(', ')');
      if (!callBlock) continue;
      const inner = callBlock.inner;
      if (!SENSITIVE_FIELD_RE.test(inner)) continue;

      const line = offsetToLine(lineStarts, m.index);
      sensitiveInputsChecked.push(`${file.relPath}:${line}`);
      const hasMask = /\bPasswordVisualTransformation\b/.test(inner);
      const hasA11yProtection =
        /\binvisibleToUser\s*\(/.test(inner) ||
        /\bhideFromAccessibility\s*\(/.test(inner) ||
        /\bsemantics\s*(?:\([^)]*\))?\s*\{[\s\S]*?\bpassword\s*\(\s*\)/.test(inner);

      if (!hasMask || !hasA11yProtection) {
        const missing = [];
        if (!hasMask) missing.push('PasswordVisualTransformation');
        if (!hasA11yProtection) missing.push('semantics { password() } or invisibleToUser()');
        findings.push({
          code: 'AP102',
          severity: 'HIGH',
          suite: 'ap1xx',
          file: file.relPath,
          line,
          target: `${file.relPath}:${line}`,
          message: `Sensitive Compose ${m[1]} is missing ${missing.join(' and ')}.`,
          details: { framework: 'jetpack-compose', kind: 'unmasked_input', widget: m[1], hasMask, hasA11yProtection },
        });
      }
    }

    // 2b. Embedding sensitive PII variables directly into contentDescription
    const cdRe = /\bcontentDescription\s*=\s*([^\n;]+)/g;
    for (const m of stripped.matchAll(cdRe)) {
      const expr = m[1].trim();
      const line = offsetToLine(lineStarts, m.index);
      const hasSensitiveInterp =
        /\$\{?[^}"'\s]*(?:password|passwd|pin|otp|cvv|cvc|card|pan|email|phone|ssn|idNumber|id_number|token|secret)[^}"'\s]*\}?/i.test(expr) ||
        /(?:^|[+(,\s])(?:password|passwd|pin|otp|cvv|cvc|cardNumber|cardPan|email|customerEmail|userEmail|phone|phoneNumber|ssn|idNumber|token|secret)(?:\.[A-Za-z0-9_]+)?(?=$|[+),\s])/i.test(expr) ||
        detectPiiMatches(expr).length > 0;
      if (hasSensitiveInterp) {
        findings.push({
          code: 'AP102',
          severity: 'HIGH',
          suite: 'ap1xx',
          file: file.relPath,
          line,
          target: `${file.relPath}:${line}`,
          message: `Sensitive PII variable or literal is embedded directly into contentDescription, leaking it into the Android accessibility tree.`,
          details: { framework: 'android', kind: 'content_description_pii' },
        });
      }
    }
  }

  // 3) uni-app / uni-app x Vue templates
  for (const file of classified.vueFiles) {
    const stripped = stripVueComments(file.text);
    const lineStarts = buildLineStarts(stripped);

    // 3a. Sensitive <input> / <u-input> / <uni-easyinput>
    const inputRe = /<(input|u-input|uni-easyinput)\b([\s\S]*?)(\/?>)/gi;
    for (const m of stripped.matchAll(inputRe)) {
      const tag = m[1];
      const attrs = m[2] ?? '';
      if (!SENSITIVE_FIELD_RE.test(attrs)) continue;
      const line = offsetToLine(lineStarts, m.index);
      sensitiveInputsChecked.push(`${file.relPath}:${line}`);

      const hasMask =
        /(?:^|\s):?password(?:\s*=\s*["']true["']|\s|$)/i.test(attrs) ||
        /\btype\s*=\s*["'](?:password|safe-password)["']/i.test(attrs);
      const hasA11yHide =
        /\baria-hidden\s*=\s*["']true["']/i.test(attrs) ||
        /\bimportantForAccessibility\s*=\s*["']no["']/i.test(attrs);

      if (!hasMask || !hasA11yHide) {
        const missing = [];
        if (!hasMask) missing.push('password="true" / type="password"');
        if (!hasA11yHide) missing.push('aria-hidden="true" / importantForAccessibility="no"');
        findings.push({
          code: 'AP102',
          severity: 'HIGH',
          suite: 'ap1xx',
          file: file.relPath,
          line,
          target: `${file.relPath}:${line}`,
          message: `Sensitive uni-app <${tag}> field is missing ${missing.join(' and ')}.`,
          details: { framework: 'uni-app', kind: 'unmasked_input', tag, hasMask, hasA11yHide },
        });
      }
    }

    // 3b. Sensitive PII variables in aria-label / :aria-label
    const ariaRe = /(:?aria-label)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    for (const m of stripped.matchAll(ariaRe)) {
      const attrName = m[1];
      const expr = m[2] ?? m[3] ?? '';
      const line = offsetToLine(lineStarts, m.index);
      const isBound = attrName.startsWith(':') || /\{\{[\s\S]*?\}\}/.test(expr);
      const leaksVar =
        isBound &&
        /\b(?:password|passwd|pin|otp|cvv|cvc|cardNumber|cardPan|card|pan|email|userEmail|phone|phoneNumber|ssn|idNumber|id_number|token|secret)\b/i.test(expr);
      const leaksLiteral = detectPiiMatches(expr).length > 0;
      if (leaksVar || leaksLiteral) {
        findings.push({
          code: 'AP102',
          severity: 'HIGH',
          suite: 'ap1xx',
          file: file.relPath,
          line,
          target: `${file.relPath}:${line}`,
          message: `uni-app template embeds sensitive PII expression or literal directly into ${attrName}.`,
          details: { framework: 'uni-app', kind: 'aria_label_pii', attribute: attrName },
        });
      }
    }
  }

  return { findings, sensitiveScreensChecked, sensitiveInputsChecked };
}

// ============================================================================
// Runtime Accessibility Dump Rules (AP201, AP202) & Scrub Patch Collection
// ============================================================================

const SENSITIVE_DUMP_NODE_RE =
  /(?:^|[_:/\-\s])(?:password|passwd|pwd|pin|pin_?code|otp|otp_?code|cvv|cvc|passcode|secret|security_?code|verify_?code)(?:$|[_:/\-\s0-9])|(?:Password|Passcode|Otp|Cvv|Cvc|PinCode|Secret)/;

const MASKED_TEXT_ONLY_RE = /^[\u2022\u25CF\u25AA\u25E6\u00B7•*●▪◦·\s]+$/;

const STATIC_LABEL_ONLY_RE =
  /^(?:enter\s+)?(?:your\s+)?(?:password|passcode|pin|otp|cvv|cvc|security\s+code|verification\s+code|secret)(?:\s*:)?$/i;

function evaluateAP2xxDump(parsedXml) {
  const findings = [];
  const detectedSecrets = new Map(); // rawValue -> { type, nodeIndex, resourceId, fingerprint, normalizedDigits? }
  const scrubPatches = [];
  const leakyNodeIndices = new Set();

  for (const node of parsedXml.nodes) {
    const nodeLabel = node.resourceId || `${node.className || 'node'}[${node.nodeIndex}]`;

    // AP201: Raw PII / tokens in text or content-desc
    const attrChecks = [
      { attrName: 'text', value: node.text },
      { attrName: 'content-desc', value: node.contentDesc },
    ];

    const attrMatchesByAttr = new Map();

    for (const { attrName, value } of attrChecks) {
      if (!value) continue;
      const matches = detectPiiMatches(value);
      if (matches.length === 0) continue;
      attrMatchesByAttr.set(attrName, matches);
      leakyNodeIndices.add(node.nodeIndex);

      for (const m of matches) {
        const normDigits = m.type === 'payment_card_pan' ? m.value.replace(/\D/g, '') : null;
        if (!detectedSecrets.has(m.value)) {
          detectedSecrets.set(m.value, {
            type: m.type,
            nodeIndex: node.nodeIndex,
            resourceId: node.resourceId,
            fingerprint: m.fingerprint,
            normalizedDigits: normDigits,
          });
        }
        findings.push({
          code: 'AP201',
          severity: 'HIGH',
          suite: 'ap2xx',
          nodeIndex: node.nodeIndex,
          target: `node[${node.nodeIndex}] (${nodeLabel}) @${attrName}`,
          message: `Accessibility node "${nodeLabel}" exposes raw ${m.type} in "${attrName}" (value redacted as ${m.placeholder}, ${m.fingerprint}).`,
          details: {
            nodeIndex: node.nodeIndex,
            resourceId: node.resourceId || null,
            className: node.className || null,
            attribute: attrName,
            piiType: m.type,
            fingerprint: m.fingerprint,
            bounds: node.bounds,
          },
        });
      }
    }

    // AP202: Sensitive password/pin/otp/cvv/passcode/secret node with password="false" (or omitted) and unmasked text
    let triggeredAp202 = false;
    const sensitiveIdentifier =
      SENSITIVE_DUMP_NODE_RE.test(node.resourceId) ||
      SENSITIVE_DUMP_NODE_RE.test(node.contentDesc) ||
      SENSITIVE_DUMP_NODE_RE.test(node.hint);

    if (sensitiveIdentifier && !node.password) {
      const trimmed = node.text.trim();
      const isAlreadyRedacted =
        trimmed === REDACTED_PII_PLACEHOLDER ||
        trimmed === REDACTED_SECRET_PLACEHOLDER ||
        trimmed.includes(REDACTED_PII_PLACEHOLDER) && trimmed.replaceAll(REDACTED_PII_PLACEHOLDER, '').trim() === '';
      const isMaskedBullets = MASKED_TEXT_ONLY_RE.test(trimmed);
      const isStaticLabelWidget =
        /TextView$|Button$/i.test(node.className) &&
        !node.focusable &&
        STATIC_LABEL_ONLY_RE.test(trimmed);

      if (trimmed.length > 0 && !isAlreadyRedacted && !isMaskedBullets && !isStaticLabelWidget) {
        triggeredAp202 = true;
        leakyNodeIndices.add(node.nodeIndex);
        const fp = fingerprintValue(trimmed);
        if (!detectedSecrets.has(trimmed)) {
          detectedSecrets.set(trimmed, {
            type: 'unmasked_secret_input',
            nodeIndex: node.nodeIndex,
            resourceId: node.resourceId,
            fingerprint: fp,
            normalizedDigits: null,
          });
        }
        findings.push({
          code: 'AP202',
          severity: 'HIGH',
          suite: 'ap2xx',
          nodeIndex: node.nodeIndex,
          target: `node[${node.nodeIndex}] (${nodeLabel}) @text`,
          message: `Sensitive input node "${nodeLabel}" has password="${node.hasPasswordAttr ? 'false' : 'omitted'}" with unmasked non-empty text (redacted as ${REDACTED_PII_PLACEHOLDER}, ${fp}).`,
          details: {
            nodeIndex: node.nodeIndex,
            resourceId: node.resourceId || null,
            className: node.className || null,
            passwordFlag: false,
            hasPasswordAttr: node.hasPasswordAttr,
            piiType: 'unmasked_secret_input',
            fingerprint: fp,
            bounds: node.bounds,
          },
        });
      }
    }

    // Collect deterministic XML scrub patches for this node
    if (triggeredAp202 && node.attrSpans.text) {
      scrubPatches.push({
        start: node.attrSpans.text.start,
        end: node.attrSpans.text.end,
        quote: node.attrSpans.text.quote,
        replacement: REDACTED_PII_PLACEHOLDER,
      });
    } else if (attrMatchesByAttr.has('text') && node.attrSpans.text) {
      scrubPatches.push({
        start: node.attrSpans.text.start,
        end: node.attrSpans.text.end,
        quote: node.attrSpans.text.quote,
        replacement: scrubStringWithMatches(node.text, attrMatchesByAttr.get('text')),
      });
    }

    if (attrMatchesByAttr.has('content-desc') && node.attrSpans['content-desc']) {
      scrubPatches.push({
        start: node.attrSpans['content-desc'].start,
        end: node.attrSpans['content-desc'].end,
        quote: node.attrSpans['content-desc'].quote,
        replacement: scrubStringWithMatches(node.contentDesc, attrMatchesByAttr.get('content-desc')),
      });
    }
  }

  return {
    findings,
    detectedSecrets,
    scrubPatches,
    leakyNodeIndices,
  };
}

// ============================================================================
// MCP-VCR Trace Parser & AP301 PII Exfiltration Cross-Check
// ============================================================================

function parseTraceRecords(rawText, label = 'trace') {
  const clean = rawText.replace(/^\uFEFF/, '').trim();
  if (!clean) {
    throw new A11yPrivacyGateInputError(`${label} file is empty.`, 'E_MALFORMED_TRACE');
  }

  const records = [];

  // Try whole-file JSON (array or cassette object) first if it starts with [ or single JSON object
  let parsedAsSingleJson = false;
  if (clean.startsWith('[') || (clean.startsWith('{') && !clean.includes('\n'))) {
    try {
      const parsed = JSON.parse(clean);
      parsedAsSingleJson = true;
      if (Array.isArray(parsed)) {
        parsed.forEach((item, idx) => records.push({ record: item, line: idx + 1 }));
      } else if (isPlainObject(parsed)) {
        if (Array.isArray(parsed.frames)) {
          parsed.frames.forEach((item, idx) => records.push({ record: item, line: idx + 1 }));
        } else if (Array.isArray(parsed.interactions)) {
          parsed.interactions.forEach((item, idx) => records.push({ record: item, line: idx + 1 }));
        } else {
          records.push({ record: parsed, line: 1 });
        }
      } else {
        throw new A11yPrivacyGateInputError(`${label} must contain JSON objects.`, 'E_MALFORMED_TRACE');
      }
    } catch (error) {
      if (error instanceof A11yPrivacyGateInputError) throw error;
      parsedAsSingleJson = false;
    }
  }

  if (!parsedAsSingleJson) {
    const lines = clean.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch (error) {
        throw new A11yPrivacyGateInputError(
          `${label} malformed JSONL at line ${i + 1}: ${error.message}`,
          'E_MALFORMED_TRACE',
        );
      }
      if (!isPlainObject(obj)) {
        throw new A11yPrivacyGateInputError(`${label} entry at line ${i + 1} must be a JSON object.`, 'E_MALFORMED_TRACE');
      }
      records.push({ record: obj, line: i + 1 });
    }
  }

  return records;
}

function collectStringsFromPayload(value, pathPrefix = '', out = []) {
  if (typeof value === 'string') {
    if (value.length > 0) out.push({ path: pathPrefix || 'value', text: value });
    return out;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectStringsFromPayload(value[i], `${pathPrefix}[${i}]`, out);
    }
    return out;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      const next = pathPrefix ? `${pathPrefix}.${k}` : k;
      collectStringsFromPayload(v, next, out);
    }
  }
  return out;
}

function extractTraceChannels(record) {
  const toolName =
    record?.request?.params?.name ??
    record?.params?.name ??
    record?.tool ??
    record?.name ??
    record?.method ??
    'mcp-frame';

  const channels = [];
  // Outbound tool arguments / prompts / requests
  if (record?.request?.params?.arguments !== undefined) {
    channels.push({ channel: 'request.arguments', payload: record.request.params.arguments });
  } else if (record?.params?.arguments !== undefined) {
    channels.push({ channel: 'request.arguments', payload: record.params.arguments });
  } else if (record?.arguments !== undefined) {
    channels.push({ channel: 'request.arguments', payload: record.arguments });
  }

  if (record?.request?.params?.messages !== undefined) {
    channels.push({ channel: 'request.prompt', payload: record.request.params.messages });
  }
  if (record?.prompt !== undefined) {
    channels.push({ channel: 'request.prompt', payload: record.prompt });
  }
  if (record?.messages !== undefined) {
    channels.push({ channel: 'request.prompt', payload: record.messages });
  }

  // Tool responses
  if (record?.response !== undefined) {
    channels.push({ channel: 'response', payload: record.response });
  } else if (record?.result !== undefined) {
    channels.push({ channel: 'response', payload: record.result });
  }

  // Fallback for generic non-meta JSON-RPC frames with params
  if (channels.length === 0 && record?.type !== 'meta' && record?.method !== 'initialize') {
    if (record?.request?.params !== undefined) {
      channels.push({ channel: 'request.params', payload: record.request.params });
    } else if (record?.params !== undefined) {
      channels.push({ channel: 'request.params', payload: record.params });
    }
  }

  return { toolName: String(toolName), channels };
}

function evaluateAP301Trace(records, detectedSecretsFromDump) {
  const findings = [];
  const leakedDumpNodeIndices = new Set();
  const seenKeys = new Set();
  let framesInspected = 0;

  for (const { record, line } of records) {
    if (record?.type === 'meta' || record?.method === 'initialize') continue;
    framesInspected += 1;
    const { toolName, channels } = extractTraceChannels(record);

    for (const { channel, payload } of channels) {
      const strings = collectStringsFromPayload(payload, '');
      for (const { path: fieldPath, text } of strings) {
        const matchedFingerprintsHere = new Set();
        const matchedPanDigitsHere = new Set();

        // 1. Direct verbatim (and digit-normalized PAN) cross-check against --dump secrets
        if (detectedSecretsFromDump && detectedSecretsFromDump.size > 0) {
          const textDigits = text.replace(/\D/g, '');
          for (const [rawSecret, meta] of detectedSecretsFromDump.entries()) {
            const verbatimMatch = rawSecret.length >= 3 && text.includes(rawSecret);
            const panDigitsMatch =
              !verbatimMatch &&
              meta.normalizedDigits &&
              meta.normalizedDigits.length >= 13 &&
              textDigits.includes(meta.normalizedDigits);
            if (!verbatimMatch && !panDigitsMatch) continue;

            matchedFingerprintsHere.add(meta.fingerprint);
            if (meta.normalizedDigits) matchedPanDigitsHere.add(meta.normalizedDigits);
            if (typeof meta.nodeIndex === 'number') leakedDumpNodeIndices.add(meta.nodeIndex);
            const dedupKey = `${line}|${toolName}|${channel}|${fieldPath}|${meta.fingerprint}`;
            if (seenKeys.has(dedupKey)) continue;
            seenKeys.add(dedupKey);

            findings.push({
              code: 'AP301',
              severity: 'HIGH',
              suite: 'ap3xx',
              traceLine: line,
              target: `trace:${line} ${toolName} (${channel}.${fieldPath})`,
              message: `Raw ${meta.type} detected in accessibility dump (node[${meta.nodeIndex}]${meta.resourceId ? ` ${meta.resourceId}` : ''}) leaked verbatim into MCP ${channel} for tool "${toolName}" (${meta.fingerprint}).`,
              details: {
                traceLine: line,
                tool: toolName,
                channel,
                fieldPath,
                piiType: meta.type,
                fingerprint: meta.fingerprint,
                correlatedWithDump: true,
                dumpNodeIndex: meta.nodeIndex,
                dumpResourceId: meta.resourceId || null,
              },
            });
          }
        }

        // 2. Also detect any raw PII/secret token in trace not already matched from dump
        const traceMatches = detectPiiMatches(text);
        for (const m of traceMatches) {
          if (matchedFingerprintsHere.has(m.fingerprint)) continue;
          if (m.type === 'payment_card_pan' && matchedPanDigitsHere.has(m.value.replace(/\D/g, ''))) continue;
          const dedupKey = `${line}|${toolName}|${channel}|${fieldPath}|${m.fingerprint}`;
          if (seenKeys.has(dedupKey)) continue;
          seenKeys.add(dedupKey);

          findings.push({
            code: 'AP301',
            severity: 'HIGH',
            suite: 'ap3xx',
            traceLine: line,
            target: `trace:${line} ${toolName} (${channel}.${fieldPath})`,
            message: `Raw ${m.type} leaked into MCP ${channel} for tool "${toolName}" (redacted as ${m.placeholder}, ${m.fingerprint}).`,
            details: {
              traceLine: line,
              tool: toolName,
              channel,
              fieldPath,
              piiType: m.type,
              fingerprint: m.fingerprint,
              correlatedWithDump: false,
              dumpNodeIndex: null,
              dumpResourceId: null,
            },
          });
        }
      }
    }
  }

  return { findings, leakedDumpNodeIndices, framesInspected };
}

// ============================================================================
// Main Orchestrator
// ============================================================================

export function verifyA11yPrivacy(options = {}) {
  const normalizedFailOn = String(options.failOn ?? 'low').toLowerCase();
  if (!['high', 'medium', 'low'].includes(normalizedFailOn)) {
    throw new A11yPrivacyGateInputError(
      `Invalid --fail-on value "${options.failOn}"; expected high, medium, or low.`,
      'E_USAGE',
    );
  }
  const thresholdRank = SEVERITY_RANK[normalizedFailOn.toUpperCase()];

  const hasProject = Boolean(options.projectDir);
  const hasDump = Boolean(options.dumpPath);
  const hasTrace = Boolean(options.tracePath);

  if (!hasProject && !hasDump && !hasTrace) {
    throw new A11yPrivacyGateInputError(
      'At least one of --project <dir>, --dump <uiautomator.xml>, or --trace <mcp-vcr.jsonl> is required.',
      'E_USAGE',
    );
  }

  const maxProjectBytes = options.maxFileBytes ?? DEFAULT_MAX_PROJECT_FILE_BYTES;
  const maxArtifactBytes = options.maxFileBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;

  let projectSummary = null;
  let ap1Findings = [];
  let sensitiveScreensChecked = 0;
  let sensitiveInputsChecked = 0;

  if (hasProject) {
    const collected = collectProjectFiles(options.projectDir, {
      maxFileBytes: maxProjectBytes,
      maxFiles,
    });
    const classified = classifyProjectFiles(collected.files);
    const hasRecognized =
      classified.gradleFiles.length > 0 ||
      classified.manifestFiles.length > 0 ||
      classified.layoutFiles.length > 0 ||
      classified.kotlinJavaFiles.length > 0 ||
      classified.pagesJsonFiles.length > 0 ||
      classified.uniManifestFiles.length > 0 ||
      classified.vueFiles.length > 0;

    if (!hasRecognized) {
      if (collected.skippedOversizedFiles.length > 0) {
        throw new A11yPrivacyGateInputError(
          `Candidate project files exceeded max size limit (${maxProjectBytes} bytes); no scannable Android/uni-app files remained.`,
          'E_FILE_TOO_LARGE',
        );
      }
      throw new A11yPrivacyGateInputError(
        `No Android or uni-app source files found in "${redactPrivacyText(options.projectDir).text}".`,
        'E_NO_PROJECT_FILES',
      );
    }

    const ap1Res = evaluateAP1xxStaticProject(classified);
    ap1Findings = ap1Res.findings;
    sensitiveScreensChecked = ap1Res.sensitiveScreensChecked.length;
    sensitiveInputsChecked = ap1Res.sensitiveInputsChecked.length;

    const frameworks = [];
    if (classified.kotlinJavaFiles.length > 0 || classified.layoutFiles.length > 0 || classified.manifestFiles.length > 0) {
      frameworks.push('android');
    }
    if (classified.kotlinJavaFiles.some((f) => /@Composable|androidx\.compose/.test(f.text))) {
      frameworks.push('jetpack-compose');
    }
    if (classified.vueFiles.length > 0 || classified.pagesJsonFiles.length > 0) {
      frameworks.push('uni-app');
    }

    projectSummary = {
      name: basename(collected.resolvedRoot) || 'project',
      dir: options.displayProjectDir ?? options.projectDir,
      frameworks,
      filesScanned: collected.files.length,
      sensitiveScreensChecked,
      sensitiveInputsChecked,
      skippedOversizedFiles: collected.skippedOversizedFiles,
      skippedSymlinks: collected.skippedSymlinks,
      truncatedByMaxFiles: collected.truncatedByMaxFiles,
    };
  }

  let parsedDump = null;
  let dumpSummary = null;
  let ap2Findings = [];
  let detectedSecrets = new Map();
  let scrubbedDumpXml = null;
  let leakyNodeIndices = new Set();
  let dumpNodesGeometry = [];
  let viewport = { width: 1080, height: 2400 };

  if (hasDump) {
    const dumpFile = readSafeUtf8File(options.dumpPath, 'dump', maxArtifactBytes);
    parsedDump = parseSafeUiAutomatorXmlWithSpans(dumpFile.text, 'dump');
    const ap2Res = evaluateAP2xxDump(parsedDump);
    ap2Findings = ap2Res.findings;
    detectedSecrets = ap2Res.detectedSecrets;
    leakyNodeIndices = ap2Res.leakyNodeIndices;
    scrubbedDumpXml = applyXmlScrubPatches(parsedDump, ap2Res.scrubPatches);

    let maxX = 0;
    let maxY = 0;
    for (const n of parsedDump.nodes) {
      if (n.bounds && n.bounds.valid) {
        if (n.bounds.x2 > maxX) maxX = n.bounds.x2;
        if (n.bounds.y2 > maxY) maxY = n.bounds.y2;
      }
    }
    if (maxX > 0 && maxY > 0) {
      viewport = { width: maxX, height: maxY };
    }

    dumpSummary = {
      path: options.displayDumpPath ?? options.dumpPath,
      bytes: dumpFile.bytes,
      rotation: parsedDump.rotation,
      nodeCount: parsedDump.nodes.length,
      leakyNodeCount: leakyNodeIndices.size,
      scrubbedPatchesCount: ap2Res.scrubPatches.length,
      viewport,
    };
  }

  let traceSummary = null;
  let ap3Findings = [];
  let leakedDumpNodeIndices = new Set();

  if (hasTrace) {
    const traceFile = readSafeUtf8File(options.tracePath, 'trace', maxArtifactBytes);
    const traceRecords = parseTraceRecords(traceFile.text, 'trace');
    const ap3Res = evaluateAP301Trace(traceRecords, detectedSecrets);
    ap3Findings = ap3Res.findings;
    leakedDumpNodeIndices = ap3Res.leakedDumpNodeIndices;
    traceSummary = {
      path: options.displayTracePath ?? options.tracePath,
      bytes: traceFile.bytes,
      totalRecords: traceRecords.length,
      framesInspected: ap3Res.framesInspected,
      correlatedDumpLeaks: ap3Findings.filter((f) => f.details?.correlatedWithDump).length,
    };
  }

  // Build safe geometry list for SVG heatmap (NEVER include raw text/content-desc!)
  if (parsedDump) {
    const ap2ByNode = new Map();
    for (const f of ap2Findings) {
      const list = ap2ByNode.get(f.nodeIndex) ?? [];
      list.push(f.code);
      ap2ByNode.set(f.nodeIndex, list);
    }
    dumpNodesGeometry = parsedDump.nodes
      .filter((n) => n.bounds && n.bounds.valid)
      .map((n) => {
        const codes = [...new Set(ap2ByNode.get(n.nodeIndex) ?? [])];
        const leakedToTrace = leakedDumpNodeIndices.has(n.nodeIndex);
        if (leakedToTrace) codes.push('AP301');
        return {
          nodeIndex: n.nodeIndex,
          resourceId: n.resourceId || null,
          className: n.className || null,
          bounds: n.bounds,
          status: leakedToTrace ? 'exfiltrated' : (codes.length > 0 ? 'leaky' : 'safe'),
          codes,
        };
      });
  }

  const allFindings = [...ap1Findings, ...ap2Findings, ...ap3Findings];
  const failingFindings = allFindings.filter((f) => (SEVERITY_RANK[f.severity] ?? 3) >= thresholdRank);
  const advisoryFindings = allFindings.filter((f) => (SEVERITY_RANK[f.severity] ?? 3) < thresholdRank);
  const passed = failingFindings.length === 0;

  const extraSensitiveLiterals = new Set(detectedSecrets.keys());

  const steps = [
    {
      name: 'AP1xx Static Source FLAG_SECURE & Sensitive Input Gate',
      status: !hasProject ? 'skipped' : (ap1Findings.length === 0 ? 'passed' : 'failed'),
      summary: !hasProject
        ? 'Skipped (--project not provided).'
        : (ap1Findings.length === 0
          ? `Scanned ${projectSummary.filesScanned} file(s), ${sensitiveScreensChecked} sensitive screen(s), and ${sensitiveInputsChecked} sensitive input(s); 0 static privacy gaps.`
          : `Detected ${ap1Findings.length} static privacy finding(s) across Android/Compose/uni-app sources.`),
    },
    {
      name: 'AP2xx Accessibility Tree PII & Unmasked Input Gate',
      status: !hasDump ? 'skipped' : (ap2Findings.length === 0 ? 'passed' : 'failed'),
      summary: !hasDump
        ? 'Skipped (--dump not provided).'
        : (ap2Findings.length === 0
          ? `Inspected ${dumpSummary.nodeCount} uiautomator node(s); 0 raw PII values or unmasked secret inputs.`
          : `Detected ${ap2Findings.length} accessibility tree leak(s) across ${dumpSummary.leakyNodeCount} node(s).`),
    },
    {
      name: 'AP3xx MCP-VCR Trace PII Exfiltration Cross-Check',
      status: !hasTrace ? 'skipped' : (ap3Findings.length === 0 ? 'passed' : 'failed'),
      summary: !hasTrace
        ? 'Skipped (--trace not provided).'
        : (ap3Findings.length === 0
          ? `Inspected ${traceSummary.framesInspected} MCP frame(s); 0 PII/secret leaks detected in outbound arguments, prompts, or responses.`
          : `Detected ${ap3Findings.length} MCP trace PII exfiltration leak(s) (${traceSummary.correlatedDumpLeaks} correlated verbatim with accessibility dump).`),
    },
  ];

  const severityCounts = {
    HIGH: allFindings.filter((f) => f.severity === 'HIGH').length,
    MEDIUM: allFindings.filter((f) => f.severity === 'MEDIUM').length,
    LOW: allFindings.filter((f) => f.severity === 'LOW').length,
  };

  const targetName =
    projectSummary?.name ??
    (hasDump ? basename(options.displayDumpPath ?? options.dumpPath) : basename(options.displayTracePath ?? options.tracePath));

  const rawReport = {
    schemaVersion: 1,
    tool: 'a11y-privacy-gate',
    version: A11Y_PRIVACY_GATE_VERSION,
    mode: `a11y-privacy-gate v${A11Y_PRIVACY_GATE_VERSION} offline Android & uni-app accessibility PII & leak gate`,
    startedAt: options.startedAt ?? new Date().toISOString(),
    targetName,
    verdict: passed ? 'PASS' : 'FAIL',
    status: passed ? 'passed' : 'failed',
    exitCode: passed ? 0 : 1,
    failOn: normalizedFailOn,
    modelCalls: 0,
    llmTokensUsed: 0,
    externalNetworkCalls: 0,
    readOnly: true,
    inputs: {
      project: projectSummary,
      dump: dumpSummary,
      trace: traceSummary,
    },
    viewport,
    severityCounts,
    findingCount: allFindings.length,
    failingFindingCount: failingFindings.length,
    advisoryFindingCount: advisoryFindings.length,
    suites: {
      ap1xx: {
        status: !hasProject ? 'skipped' : (ap1Findings.length === 0 ? 'passed' : 'failed'),
        findingCount: ap1Findings.length,
        findings: ap1Findings,
      },
      ap2xx: {
        status: !hasDump ? 'skipped' : (ap2Findings.length === 0 ? 'passed' : 'failed'),
        findingCount: ap2Findings.length,
        findings: ap2Findings,
      },
      ap3xx: {
        status: !hasTrace ? 'skipped' : (ap3Findings.length === 0 ? 'passed' : 'failed'),
        findingCount: ap3Findings.length,
        findings: ap3Findings,
      },
    },
    geometryHeatmap: dumpNodesGeometry,
    steps,
    findings: failingFindings,
    advisoryFindings,
    allFindings,
  };

  const { value: redactedReport, count: redactionsApplied } = redactPrivacyValue(rawReport, extraSensitiveLiterals);
  // Count also includes redactions applied proactively during AP201/AP202/AP301 message generation
  redactedReport.redactionsApplied = redactionsApplied + ap2Findings.length + ap3Findings.length;

  return {
    report: redactedReport,
    scrubbedDumpXml,
    extraSensitiveLiterals,
  };
}

// ============================================================================
// Reporting: Markdown, Zero-Script CSP HTML + Inline Pure-SVG Heatmap, Terminal
// ============================================================================

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
})[char]);

function renderPrivacyHeatmapSvg(report) {
  const vpW = Math.max(1, Number(report?.viewport?.width ?? 1080));
  const vpH = Math.max(1, Number(report?.viewport?.height ?? 2400));

  const frameX = 24;
  const frameY = 18;
  const frameW = 144;
  const frameH = 264;
  const pad = 6;
  const innerX = frameX + pad;
  const innerY = frameY + pad;
  const innerW = frameW - pad * 2;
  const innerH = frameH - pad * 2;

  const scaleX = innerW / vpW;
  const scaleY = innerH / vpH;

  const nodes = Array.isArray(report?.geometryHeatmap) ? report.geometryHeatmap : [];
  const safeRects = [];
  const leakyRects = [];

  for (const n of nodes) {
    if (!n.bounds || !n.bounds.valid) continue;
    // Skip full-viewport root containers from cluttering foreground heatmap
    const coversAll = n.bounds.width >= vpW * 0.98 && n.bounds.height >= vpH * 0.98;
    if (coversAll && n.status === 'safe') continue;

    const x = +(innerX + Math.max(0, n.bounds.x1) * scaleX).toFixed(1);
    const y = +(innerY + Math.max(0, n.bounds.y1) * scaleY).toFixed(1);
    const w = +Math.max(4, Math.min(innerW, n.bounds.width * scaleX)).toFixed(1);
    const h = +Math.max(4, Math.min(innerH, n.bounds.height * scaleY)).toFixed(1);
    const label = n.resourceId || `node[${n.nodeIndex}]`;

    if (n.status === 'exfiltrated') {
      leakyRects.push(
        `  <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3" fill="#dc2626" fill-opacity="0.38" stroke="#991b1b" stroke-width="1.6"><title>EXFILTRATED [${escapeHtml(n.codes.join(', '))}] ${escapeHtml(label)}</title></rect>`,
      );
    } else if (n.status === 'leaky') {
      leakyRects.push(
        `  <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3" fill="#f59e0b" fill-opacity="0.35" stroke="#b45309" stroke-width="1.4"><title>LEAKY [${escapeHtml(n.codes.join(', '))}] ${escapeHtml(label)}</title></rect>`,
      );
    } else {
      safeRects.push(
        `  <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3" fill="#10b981" fill-opacity="0.16" stroke="#059669" stroke-width="0.9"><title>SAFE ${escapeHtml(label)}</title></rect>`,
      );
    }
  }

  const ap1 = Number(report?.suites?.ap1xx?.findingCount ?? 0);
  const ap2 = Number(report?.suites?.ap2xx?.findingCount ?? 0);
  const ap3 = Number(report?.suites?.ap3xx?.findingCount ?? 0);
  const maxSuite = Math.max(1, ap1, ap2, ap3);

  const barRow = (y, label, count, status, color) => {
    const maxW = 215;
    const barW = status === 'skipped' ? 4 : (count === 0 ? 6 : Math.max(18, Math.round((count / maxSuite) * maxW)));
    const fill = status === 'skipped' ? '#94a3b8' : (count === 0 ? '#10b981' : color);
    const countLabel = status === 'skipped' ? 'SKIP' : String(count);
    const countColor = status === 'skipped' ? '#64748b' : (count === 0 ? '#0a5943' : '#9d2331');
    return `
  <text x="196" y="${y + 14}" font-size="11.5" font-weight="600" font-family="ui-monospace,monospace" fill="#17232f">${escapeHtml(label)}</text>
  <rect x="196" y="${y + 20}" width="${maxW}" height="15" rx="4" fill="#e2ece9" />
  <rect x="196" y="${y + 20}" width="${barW}" height="15" rx="4" fill="${fill}"><title>${escapeHtml(label)}: ${escapeHtml(countLabel)}</title></rect>
  <text x="${196 + maxW + 10}" y="${y + 32}" font-size="11" font-weight="700" font-family="ui-monospace,monospace" fill="${countColor}">${escapeHtml(countLabel)}</text>`;
  };

  const emptyViewportNotice = nodes.length === 0
    ? `  <text x="${frameX + frameW / 2}" y="${frameY + frameH / 2 - 4}" text-anchor="middle" font-size="9" font-weight="700" font-family="ui-monospace,monospace" fill="#4f5f68">STATIC SCAN</text>\n  <text x="${frameX + frameW / 2}" y="${frameY + frameH / 2 + 12}" text-anchor="middle" font-size="8.5" font-family="ui-monospace,monospace" fill="#64748b">NO XML DUMP</text>`
    : '';

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 490 300" width="490" height="300" role="img" aria-label="Screen geometry PII privacy heatmap and rule suite finding summary">
  <title>a11y-privacy-gate v${escapeHtml(report?.version ?? A11Y_PRIVACY_GATE_VERSION)} — Screen Privacy Heatmap (${escapeHtml(report?.verdict ?? 'PASS')})</title>
  <rect x="0" y="0" width="490" height="300" rx="10" fill="#f7faf9" stroke="#cbd7d6" stroke-width="1.5" />
  <!-- Phone Screen Geometry Frame -->
  <rect x="${frameX}" y="${frameY}" width="${frameW}" height="${frameH}" rx="16" fill="#ffffff" stroke="#142b3b" stroke-width="2.2" />
  <rect x="${innerX}" y="${innerY}" width="${innerW}" height="${innerH}" rx="10" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1" />
${safeRects.join('\n')}
${leakyRects.join('\n')}
${emptyViewportNotice}
  <!-- Rule Suite Breakdown -->
  <text x="196" y="34" font-size="13" font-weight="700" font-family="system-ui,sans-serif" fill="#142b3b">Privacy Findings by Rule Suite</text>
  ${barRow(48, 'AP1xx FLAG_SECURE / Static', ap1, report?.suites?.ap1xx?.status, '#d97706')}
  ${barRow(96, 'AP2xx A11y Tree PII / Mask', ap2, report?.suites?.ap2xx?.status, '#dc2626')}
  ${barRow(144, 'AP3xx MCP Trace Exfiltration', ap3, report?.suites?.ap3xx?.status, '#991b1b')}
  <!-- Heatmap Legend -->
  <line x1="196" y1="196" x2="466" y2="196" stroke="#cbd7d6" stroke-width="1" />
  <text x="196" y="214" font-size="11" font-weight="700" font-family="system-ui,sans-serif" fill="#142b3b">Screen Geometry Heatmap Legend</text>
  <rect x="196" y="224" width="14" height="12" rx="2" fill="#dc2626" fill-opacity="0.38" stroke="#991b1b" stroke-width="1.4" />
  <text x="216" y="234" font-size="10.5" font-family="ui-monospace,monospace" fill="#17232f">Exfiltrated to MCP Trace (AP2xx + AP301)</text>
  <rect x="196" y="244" width="14" height="12" rx="2" fill="#f59e0b" fill-opacity="0.35" stroke="#b45309" stroke-width="1.4" />
  <text x="216" y="254" font-size="10.5" font-family="ui-monospace,monospace" fill="#17232f">Exposed PII / Unmasked Node (AP201/AP202)</text>
  <rect x="196" y="264" width="14" height="12" rx="2" fill="#10b981" fill-opacity="0.18" stroke="#059669" stroke-width="1" />
  <text x="216" y="274" font-size="10.5" font-family="ui-monospace,monospace" fill="#17232f">Safe / Redacted UI Region</text>
</svg>`;
}

export function renderPrivacyMarkdownReport(report) {
  const { value: safe } = redactPrivacyValue(report);
  const lines = [
    `# a11y-privacy-gate v${safe.version} Report — ${safe.verdict}`,
    '',
    `- **Target:** \`${safe.targetName}\``,
    `- **Verdict:** **${safe.verdict}** (exit \`${safe.exitCode}\`, \`--fail-on ${safe.failOn}\`)`,
    `- **Inputs:** project=\`${safe.inputs?.project?.dir ?? 'none'}\`, dump=\`${safe.inputs?.dump?.path ?? 'none'}\`, trace=\`${safe.inputs?.trace?.path ?? 'none'}\``,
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
    lines.push('No accessibility PII leaks, missing FLAG_SECURE guards, unmasked sensitive inputs, or MCP trace exfiltrations detected.');
  } else {
    lines.push('| Code | Severity | Suite | Target | Message |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const f of safe.allFindings) {
      lines.push(`| \`${f.code}\` | \`${f.severity}\` | \`${f.suite}\` | \`${String(f.target).replace(/\|/g, '\\|')}\` | ${String(f.message).replace(/\|/g, '\\|')} |`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

export function renderPrivacyHtmlReport(report) {
  const { value: safe } = redactPrivacyValue(report);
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
<title>a11y-privacy-gate v${escapeHtml(safe.version)} — ${escapeHtml(safe.verdict)}</title>
<style>
  :root{color-scheme:light;--ink:#17232f;--muted:#4f5f68;--line:#cbd7d6;--paper:#eef3f1;--navy:#142b3b;--accent:#e11d48}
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
  <h1>a11y-privacy-gate v${escapeHtml(safe.version)} — ${escapeHtml(safe.targetName)}</h1>
  <p>${escapeHtml(safe.startedAt)} · Android &amp; uni-app Accessibility Tree PII Privacy &amp; Leak Gate · modelCalls: 0 · externalNetworkCalls: 0 · failOn: ${escapeHtml(safe.failOn)} · redactions: ${escapeHtml(safe.redactionsApplied ?? 0)}</p>
</header>
<main>
  <dl aria-label="Summary">
    <div><dt>Verdict</dt><dd><span class="badge ${badgeClass}">${escapeHtml(safe.verdict)}</span></dd></div>
    <div><dt>AP1xx Static</dt><dd>${escapeHtml(safe.suites?.ap1xx?.findingCount ?? 0)}</dd></div>
    <div><dt>AP2xx A11y Tree</dt><dd>${escapeHtml(safe.suites?.ap2xx?.findingCount ?? 0)}</dd></div>
    <div><dt>AP3xx MCP Trace</dt><dd>${escapeHtml(safe.suites?.ap3xx?.findingCount ?? 0)}</dd></div>
  </dl>

  <section>
    <h2>Screen Geometry Privacy Heatmap &amp; Rule Suites</h2>
    <div class="overview-grid">
      <div class="panel">${renderPrivacyHeatmapSvg(safe)}</div>
      <ul>${stepItems}</ul>
    </div>
  </section>

  <section>
    <h2>Findings (${escapeHtml(safe.findingCount ?? 0)})</h2>
    ${findingRows
      ? `<div class="scroll"><table><thead><tr><th>Code</th><th>Severity</th><th>Suite</th><th>Target</th><th>Message</th></tr></thead><tbody>${findingRows}</tbody></table></div>`
      : '<div class="panel ok">No accessibility tree PII leaks, missing FLAG_SECURE guards, unmasked sensitive inputs, or MCP trace exfiltrations detected.</div>'}
  </section>

  <section>
    <h2>Verified Inputs (Redacted)</h2>
    <div class="panel">
      <p>Project: <code>${escapeHtml(safe.inputs?.project?.dir ?? 'none')}</code> · Dump: <code>${escapeHtml(safe.inputs?.dump?.path ?? 'none')}</code> · Trace: <code>${escapeHtml(safe.inputs?.trace?.path ?? 'none')}</code></p>
    </div>
  </section>
</main>
</body>
</html>
`;
}

export function formatPrivacyTerminalSummary(report, outputDir = null, scrubDumpPath = null) {
  const { value: safe } = redactPrivacyValue(report);
  const lines = [
    `[a11y-privacy-gate v${safe.version}] ${safe.verdict} — ${safe.targetName} (findings=${safe.failingFindingCount}/${safe.findingCount}, failOn=${safe.failOn}, modelCalls=0, redactions=${safe.redactionsApplied ?? 0})`,
  ];
  for (const step of safe.steps) {
    lines.push(`${step.status.toUpperCase().padEnd(7)} ${step.name} - ${step.summary}`);
  }
  for (const f of safe.allFindings) {
    const isAdvisory = safe.advisoryFindings.some(
      (a) => a.code === f.code && a.target === f.target && a.message === f.message,
    );
    lines.push(`  - [${f.code}] [${f.severity}] ${f.target} — ${f.message}${isAdvisory ? ' (advisory)' : ''}`);
  }
  if (outputDir) {
    lines.push(`Report: ${redactPrivacyText(join(outputDir, 'report.html')).text}`);
  }
  if (scrubDumpPath) {
    lines.push(`Scrubbed Dump: ${redactPrivacyText(scrubDumpPath).text}`);
  }
  return lines.join('\n');
}

// ============================================================================
// CLI Entrypoint
// ============================================================================

export const A11Y_PRIVACY_GATE_USAGE =
  'node workflow/a11y-privacy-gate.mjs verify [--project <dir>] [--dump <uiautomator.xml>] [--trace <mcp-vcr.jsonl>] [--output <new-dir>] [--scrub-dump <new.xml>] [--format text|json|markdown|html] [--fail-on high|medium|low] [--max-file-bytes N] [--max-files N]';

export function runA11yPrivacyGateCli(argv, io = { stdout: (s) => console.log(s), stderr: (s) => console.error(s) }) {
  if (argv.includes('--version')) {
    io.stdout(`a11y-privacy-gate ${A11Y_PRIVACY_GATE_VERSION}`);
    return 0;
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    io.stdout(`Usage: ${A11Y_PRIVACY_GATE_USAGE}`);
    return 0;
  }

  const subcommand = argv[0];
  if (subcommand !== 'verify') {
    io.stderr(`E_USAGE: Expected subcommand "verify".\nUsage: ${A11Y_PRIVACY_GATE_USAGE}`);
    return 2;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: false,
      options: {
        project: { type: 'string' },
        dump: { type: 'string' },
        trace: { type: 'string' },
        output: { type: 'string' },
        'scrub-dump': { type: 'string' },
        format: { type: 'string', default: 'text' },
        'fail-on': { type: 'string', default: 'low' },
        'max-file-bytes': { type: 'string' },
        'max-files': { type: 'string' },
        version: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    io.stderr(`E_USAGE: ${redactPrivacyText(error.message).text}\nUsage: ${A11Y_PRIVACY_GATE_USAGE}`);
    return 2;
  }

  const format = String(parsed.values.format ?? 'text').toLowerCase();
  const failOn = String(parsed.values['fail-on'] ?? 'low').toLowerCase();

  const emitUnable = (code, message) => {
    const safeMsg = redactPrivacyText(message).text;
    if (format === 'json') {
      io.stderr(JSON.stringify({ verdict: 'UNABLE', exitCode: 2, code, error: safeMsg }));
    } else {
      io.stderr(`${code}: ${safeMsg}`);
    }
    return 2;
  };

  if (!['text', 'json', 'markdown', 'html'].includes(format)) {
    io.stderr(`E_USAGE: Invalid --format "${redactPrivacyText(format).text}"; expected text, json, markdown, or html.`);
    return 2;
  }
  if (!['high', 'medium', 'low'].includes(failOn)) {
    return emitUnable('E_USAGE', `Invalid --fail-on "${failOn}"; expected high, medium, or low.`);
  }
  if (!parsed.values.project && !parsed.values.dump && !parsed.values.trace) {
    return emitUnable('E_USAGE', `Provide at least one of --project, --dump, or --trace.\nUsage: ${A11Y_PRIVACY_GATE_USAGE}`);
  }
  if (parsed.values['scrub-dump'] !== undefined && !parsed.values.dump) {
    return emitUnable('E_USAGE', '--scrub-dump requires --dump <uiautomator.xml>.');
  }

  let maxFileBytes;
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

  let outputDir = null;
  let scrubDumpTarget = null;
  try {
    if (parsed.values.output !== undefined) {
      outputDir = checkCreateOnlyTarget(parsed.values.output, 'output');
    }
    if (parsed.values['scrub-dump'] !== undefined) {
      scrubDumpTarget = checkCreateOnlyTarget(parsed.values['scrub-dump'], 'scrub-dump');
    }
  } catch (error) {
    if (error instanceof A11yPrivacyGateInputError) {
      return emitUnable(error.code, error.message);
    }
    return emitUnable('E_OUTPUT_INVALID', error.message);
  }

  try {
    const { report, scrubbedDumpXml } = verifyA11yPrivacy({
      projectDir: parsed.values.project,
      displayProjectDir: parsed.values.project,
      dumpPath: parsed.values.dump,
      displayDumpPath: parsed.values.dump,
      tracePath: parsed.values.trace,
      displayTracePath: parsed.values.trace,
      failOn,
      maxFileBytes,
      maxFiles,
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
      writeFileSync(join(outputDir, 'report.md'), renderPrivacyMarkdownReport(report), { encoding: 'utf8', flag: 'wx' });
      writeFileSync(join(outputDir, 'report.html'), renderPrivacyHtmlReport(report), { encoding: 'utf8', flag: 'wx' });
    }

    if (scrubDumpTarget && scrubbedDumpXml !== null) {
      mkdirSync(dirname(scrubDumpTarget), { recursive: true });
      try {
        writeFileSync(scrubDumpTarget, scrubbedDumpXml, { encoding: 'utf8', flag: 'wx' });
      } catch (error) {
        if (error.code === 'EEXIST') {
          return emitUnable('E_OUTPUT_EXISTS', `Scrubbed dump file already exists (create-only): ${parsed.values['scrub-dump']}`);
        }
        throw error;
      }
    }

    if (format === 'json') {
      io.stdout(JSON.stringify(report, null, 2));
    } else if (format === 'markdown') {
      io.stdout(renderPrivacyMarkdownReport(report));
    } else if (format === 'html') {
      io.stdout(renderPrivacyHtmlReport(report));
    } else {
      io.stdout(formatPrivacyTerminalSummary(report, parsed.values.output ?? null, parsed.values['scrub-dump'] ?? null));
    }
    return report.verdict === 'PASS' ? 0 : 1;
  } catch (error) {
    if (error instanceof A11yPrivacyGateInputError) {
      return emitUnable(error.code, error.message);
    }
    return emitUnable('E_INTERNAL', error?.message ?? String(error));
  }
}

export { USER_HOME_PLACEHOLDER, REDACTED_SECRET_PLACEHOLDER };

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  process.exitCode = runA11yPrivacyGateCli(process.argv.slice(2));
}
