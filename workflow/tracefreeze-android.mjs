import { constants as fsConstants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, parse as parsePath, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  checkMcpTraceContract,
  computeBoxIntersection,
  parseMcpTrace,
  redactText,
  redactValue,
} from './tracefreeze-v4.mjs';

export const TRACEFREEZE_ANDROID_VERSION = '0.5.0';
export const CONTRACT_V5_VERSION = 5;
export const DEFAULT_DENSITY_DPI = 420;
export const DEFAULT_MIN_TOUCH_DP = 48;
export const DEFAULT_MAX_SKIPPED_FRAMES = 30;
export const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_OVERLAY_OCCLUSION_RATIO = 0.25;
export const DEFAULT_MAX_INSET_OCCLUSION_RATIO = 0;
export const DEFAULT_MAX_IME_OCCLUSION_RATIO = 0.05;
const MAX_XML_DEPTH = 64;
const MAX_XML_NODES = 10000;
const MAX_ENTITIES_EXPANDED = 50000;
const MAX_FINDINGS_PER_LOG_RULE = 20;

const SEVERITY_RANK = { LOW: 1, MEDIUM: 2, HIGH: 3 };
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export class TraceFreezeAndroidInputError extends Error {
  constructor(message, code = 'E_INPUT') {
    super(message);
    this.name = 'TraceFreezeAndroidInputError';
    this.code = code;
  }
}

function roundMetric(value, decimals = 4) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function assertSafeKeys(obj, label, allowedKeys = null) {
  if (!isPlainObject(obj)) {
    throw new TraceFreezeAndroidInputError(`${label} must be a JSON object.`, 'E_SCHEMA');
  }
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new TraceFreezeAndroidInputError(`${label} contains forbidden key "${key}".`, 'E_SCHEMA');
    }
    if (allowedKeys && !allowedKeys.has(key)) {
      throw new TraceFreezeAndroidInputError(`${label} contains unsupported field "${key}".`, 'E_SCHEMA');
    }
  }
}

function hasPathTraversalSegment(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  const parts = rawPath.split(/[\\/]+/);
  return parts.some((part) => part === '..');
}

function assertNoSymlinkPath(rawPath, label, { mustExist = true, expectFile = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new TraceFreezeAndroidInputError(`${label} path must be a non-empty string.`, 'E_USAGE');
  }
  if (rawPath.includes('\u0000')) {
    throw new TraceFreezeAndroidInputError(`${label} path contains a null byte.`, 'E_PATH_INVALID');
  }
  if (hasPathTraversalSegment(rawPath)) {
    throw new TraceFreezeAndroidInputError(
      `${label} path rejects ".." traversal segments: ${redactText(rawPath).text}`,
      'E_PATH_TRAVERSAL',
    );
  }

  const resolved = resolve(rawPath);
  // Check relative segments walked from cwd, or target + parent segments for absolute paths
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
        throw new TraceFreezeAndroidInputError(
          `${label} file not found: ${redactText(rawPath).text}`,
          'E_FILE_NOT_FOUND',
        );
      }
      throw new TraceFreezeAndroidInputError(
        `Cannot stat ${label} path "${redactText(rawPath).text}": ${error.code ?? error.message}`,
        'E_FILE_READ',
      );
    }
    if (st.isSymbolicLink()) {
      throw new TraceFreezeAndroidInputError(
        `${label} rejects symlink/reparse point: ${redactText(current).text}`,
        'E_SYMLINK_REJECTED',
      );
    }
    if (isLast && expectFile && !st.isFile()) {
      throw new TraceFreezeAndroidInputError(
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
      throw new TraceFreezeAndroidInputError(
        `${label} file not found: ${redactText(rawPath).text} (${error.code ?? error.message})`,
        'E_FILE_NOT_FOUND',
      );
    }
    if (targetStat.isSymbolicLink()) {
      throw new TraceFreezeAndroidInputError(
        `${label} rejects symlink/reparse point: ${redactText(resolved).text}`,
        'E_SYMLINK_REJECTED',
      );
    }
    if (expectFile && !targetStat.isFile()) {
      throw new TraceFreezeAndroidInputError(
        `${label} must be a regular file: ${redactText(rawPath).text}`,
        'E_NOT_REGULAR_FILE',
      );
    }
    // Additional defense: verify realpath of file equals realpath(dirname) + basename
    try {
      const parentReal = realpathSync(dirname(resolved));
      const targetReal = realpathSync(resolved);
      const expected = join(parentReal, resolved.slice(dirname(resolved).length).replace(/^[\\/]+/, ''));
      if (process.platform === 'win32'
        ? targetReal.toLowerCase() !== expected.toLowerCase()
        : targetReal !== expected) {
        throw new TraceFreezeAndroidInputError(
          `${label} rejects symlink/reparse point target mismatch: ${redactText(rawPath).text}`,
          'E_SYMLINK_REJECTED',
        );
      }
    } catch (error) {
      if (error instanceof TraceFreezeAndroidInputError) throw error;
      // Ignore realpath failure only if lstat already validated target; otherwise rethrow
      throw new TraceFreezeAndroidInputError(
        `Cannot resolve ${label} path "${redactText(rawPath).text}": ${error.code ?? error.message}`,
        'E_FILE_READ',
      );
    }
  }

  return resolved;
}

export function readSafeUtf8File(rawPath, label, maxFileBytes = DEFAULT_MAX_FILE_BYTES) {
  const resolved = assertNoSymlinkPath(rawPath, label, { mustExist: true, expectFile: true });
  let fd = null;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(resolved, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new TraceFreezeAndroidInputError(`${label} must be a regular file: ${redactText(rawPath).text}`, 'E_NOT_REGULAR_FILE');
    }
    if (stat.size > maxFileBytes) {
      throw new TraceFreezeAndroidInputError(
        `${label} file exceeds max size limit (${stat.size} > ${maxFileBytes} bytes): ${redactText(rawPath).text}`,
        'E_FILE_TOO_LARGE',
      );
    }
    const buffer = readFileSync(fd);
    if (buffer.length > maxFileBytes) {
      throw new TraceFreezeAndroidInputError(
        `${label} file exceeds max size limit (${buffer.length} > ${maxFileBytes} bytes): ${redactText(rawPath).text}`,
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
      throw new TraceFreezeAndroidInputError(`${label} file is not valid UTF-8: ${redactText(rawPath).text}`, 'E_INVALID_UTF8');
    }
  } catch (error) {
    if (error instanceof TraceFreezeAndroidInputError) throw error;
    if (error.code === 'ELOOP') {
      throw new TraceFreezeAndroidInputError(`${label} rejects symlink/reparse point: ${redactText(rawPath).text}`, 'E_SYMLINK_REJECTED');
    }
    throw new TraceFreezeAndroidInputError(
      `Could not read ${label} file "${redactText(rawPath).text}": ${error.code ?? error.message}`,
      'E_FILE_READ',
    );
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function parseJsonSafe(rawPath, label, maxFileBytes) {
  const { text, resolved } = readSafeUtf8File(rawPath, label, maxFileBytes);
  try {
    return { data: JSON.parse(text.replace(/^\uFEFF/, '')), resolved };
  } catch (error) {
    throw new TraceFreezeAndroidInputError(
      `${label} file "${redactText(rawPath).text}" is malformed JSON: ${error.message}`,
      'E_MALFORMED_JSON',
    );
  }
}

// ============================================================================
// Pure-JS Safe Android uiautomator XML Parser (Zero External Dependencies)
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
      throw new TraceFreezeAndroidInputError(`${label} exceeds maximum entity expansion limit.`, 'E_MALFORMED_XML');
    }
    if (!entity) {
      throw new TraceFreezeAndroidInputError(`${label} contains unescaped "&" character.`, 'E_MALFORMED_XML');
    }
    if (PREDEFINED_ENTITIES.has(entity)) {
      return PREDEFINED_ENTITIES.get(entity);
    }
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const hex = entity.slice(2);
      if (!/^[0-9A-Fa-f]+$/.test(hex)) {
        throw new TraceFreezeAndroidInputError(`${label} contains invalid hex character reference "&${entity};".`, 'E_MALFORMED_XML');
      }
      const code = Number.parseInt(hex, 16);
      if (code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        throw new TraceFreezeAndroidInputError(`${label} contains disallowed Unicode code point "&${entity};".`, 'E_MALFORMED_XML');
      }
      return String.fromCodePoint(code);
    }
    if (entity.startsWith('#')) {
      const dec = entity.slice(1);
      if (!/^[0-9]+$/.test(dec)) {
        throw new TraceFreezeAndroidInputError(`${label} contains invalid numeric character reference "&${entity};".`, 'E_MALFORMED_XML');
      }
      const code = Number.parseInt(dec, 10);
      if (code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        throw new TraceFreezeAndroidInputError(`${label} contains disallowed Unicode code point "&${entity};".`, 'E_MALFORMED_XML');
      }
      return String.fromCodePoint(code);
    }
    throw new TraceFreezeAndroidInputError(
      `${label} rejects unknown/custom entity reference "&${entity};" (XXE/entity expansion blocked).`,
      'E_XXE_REJECTED',
    );
  });
}

function parseBoolAttr(value) {
  if (value === undefined) return false;
  return String(value).toLowerCase() === 'true';
}

export function parseAndroidBounds(boundsStr) {
  if (typeof boundsStr !== 'string') return null;
  const match = boundsStr.trim().match(/^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/);
  if (!match) return null;
  const x1 = Number.parseInt(match[1], 10);
  const y1 = Number.parseInt(match[2], 10);
  const x2 = Number.parseInt(match[3], 10);
  const y2 = Number.parseInt(match[4], 10);
  if (![x1, y1, x2, y2].every(Number.isSafeInteger)) return null;
  return {
    x1,
    y1,
    x2,
    y2,
    x: x1,
    y: y1,
    width: x2 - x1,
    height: y2 - y1,
    valid: x2 > x1 && y2 > y1,
    collapsed: x2 <= x1 || y2 <= y1,
  };
}

function isNameChar(ch) {
  return /[A-Za-z0-9_.:-]/.test(ch);
}

function isWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

export function parseUiAutomatorXml(xmlInput, label = 'dump') {
  if (typeof xmlInput !== 'string') {
    throw new TraceFreezeAndroidInputError(`${label} XML must be a string.`, 'E_MALFORMED_XML');
  }
  const src = xmlInput.replace(/^\uFEFF/, '');
  if (!src.trim()) {
    throw new TraceFreezeAndroidInputError(`${label} XML is empty.`, 'E_MALFORMED_XML');
  }

  // Strictly reject DOCTYPE / ENTITY / DTD declarations before parsing (anti-XXE / Billion Laughs)
  if (/<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i.test(src)) {
    throw new TraceFreezeAndroidInputError(
      `${label} XML contains forbidden DTD/DOCTYPE/ENTITY declaration (XXE blocked).`,
      'E_XXE_REJECTED',
    );
  }
  if (/<!\[CDATA\[/i.test(src)) {
    throw new TraceFreezeAndroidInputError(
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
    while (pos < len && isWhitespace(src[pos])) pos += 1;
  };

  const readName = () => {
    const start = pos;
    while (pos < len && isNameChar(src[pos])) pos += 1;
    if (pos === start) {
      throw new TraceFreezeAndroidInputError(`${label} XML expected identifier at offset ${pos}.`, 'E_MALFORMED_XML');
    }
    return src.slice(start, pos);
  };

  const readAttributes = () => {
    const attrs = Object.create(null);
    while (pos < len) {
      skipWs();
      if (pos >= len) {
        throw new TraceFreezeAndroidInputError(`${label} XML unexpected EOF inside tag.`, 'E_MALFORMED_XML');
      }
      if (src[pos] === '>' || (src[pos] === '/' && src[pos + 1] === '>')) {
        break;
      }
      const attrName = readName();
      if (FORBIDDEN_KEYS.has(attrName)) {
        throw new TraceFreezeAndroidInputError(`${label} XML contains forbidden attribute "${attrName}".`, 'E_MALFORMED_XML');
      }
      if (Object.hasOwn(attrs, attrName)) {
        throw new TraceFreezeAndroidInputError(`${label} XML contains duplicate attribute "${attrName}".`, 'E_MALFORMED_XML');
      }
      skipWs();
      if (src[pos] !== '=') {
        throw new TraceFreezeAndroidInputError(`${label} XML expected "=" after attribute "${attrName}" at offset ${pos}.`, 'E_MALFORMED_XML');
      }
      pos += 1;
      skipWs();
      const quote = src[pos];
      if (quote !== '"' && quote !== "'") {
        throw new TraceFreezeAndroidInputError(`${label} XML expected quoted attribute value for "${attrName}" at offset ${pos}.`, 'E_MALFORMED_XML');
      }
      pos += 1;
      const valStart = pos;
      while (pos < len && src[pos] !== quote) {
        if (src[pos] === '<') {
          throw new TraceFreezeAndroidInputError(`${label} XML contains unescaped "<" inside attribute "${attrName}".`, 'E_MALFORMED_XML');
        }
        pos += 1;
      }
      if (pos >= len) {
        throw new TraceFreezeAndroidInputError(`${label} XML unterminated attribute value for "${attrName}".`, 'E_MALFORMED_XML');
      }
      const rawVal = src.slice(valStart, pos);
      pos += 1;
      attrs[attrName] = decodeXmlEntities(rawVal, label);
    }
    return attrs;
  };

  while (pos < len) {
    if (src[pos] !== '<') {
      const nextLt = src.indexOf('<', pos);
      const textChunk = nextLt === -1 ? src.slice(pos) : src.slice(pos, nextLt);
      pos = nextLt === -1 ? len : nextLt;
      if (stack.length === 0 && textChunk.trim().length > 0) {
        throw new TraceFreezeAndroidInputError(`${label} XML contains unexpected text outside root element.`, 'E_MALFORMED_XML');
      }
      if (textChunk.length > 0) {
        decodeXmlEntities(textChunk, label);
      }
      continue;
    }

    // Comment <!-- ... -->
    if (src.startsWith('<!--', pos)) {
      const endComment = src.indexOf('-->', pos + 4);
      if (endComment === -1) {
        throw new TraceFreezeAndroidInputError(`${label} XML contains unterminated comment.`, 'E_MALFORMED_XML');
      }
      pos = endComment + 3;
      continue;
    }

    // Processing instruction <?xml ...?>
    if (src.startsWith('<?', pos)) {
      const endPi = src.indexOf('?>', pos + 2);
      if (endPi === -1) {
        throw new TraceFreezeAndroidInputError(`${label} XML contains unterminated processing instruction.`, 'E_MALFORMED_XML');
      }
      const piBody = src.slice(pos + 2, endPi).trim();
      if (/^xml(?:\s|$)/i.test(piBody)) {
        if (rootSeen) {
          throw new TraceFreezeAndroidInputError(`${label} XML declaration must appear before root element.`, 'E_MALFORMED_XML');
        }
        const encMatch = piBody.match(/encoding\s*=\s*["']([^"']+)["']/i);
        if (encMatch && encMatch[1].toLowerCase() !== 'utf-8') {
          throw new TraceFreezeAndroidInputError(
            `${label} XML unsupported encoding "${encMatch[1]}"; expected UTF-8.`,
            'E_MALFORMED_XML',
          );
        }
      }
      pos = endPi + 2;
      continue;
    }

    // Any remaining <! declaration is rejected
    if (src.startsWith('<!', pos)) {
      throw new TraceFreezeAndroidInputError(`${label} XML contains forbidden declaration (XXE/DTD blocked).`, 'E_XXE_REJECTED');
    }

    // Closing tag </name>
    if (src.startsWith('</', pos)) {
      pos += 2;
      const closeName = readName();
      skipWs();
      if (src[pos] !== '>') {
        throw new TraceFreezeAndroidInputError(`${label} XML malformed closing tag "</${closeName}".`, 'E_MALFORMED_XML');
      }
      pos += 1;
      if (stack.length === 0) {
        throw new TraceFreezeAndroidInputError(`${label} XML unexpected closing tag "</${closeName}>".`, 'E_MALFORMED_XML');
      }
      const top = stack.pop();
      if (top.tag !== closeName) {
        throw new TraceFreezeAndroidInputError(
          `${label} XML mismatched closing tag: expected "</${top.tag}>", got "</${closeName}>".`,
          'E_MALFORMED_XML',
        );
      }
      if (stack.length === 0) rootFinished = true;
      continue;
    }

    // Opening or self-closing tag
    if (rootFinished) {
      throw new TraceFreezeAndroidInputError(`${label} XML contains trailing element after root closing tag.`, 'E_MALFORMED_XML');
    }
    pos += 1;
    const tag = readName();
    const attrs = readAttributes();
    let selfClosing = false;
    if (src[pos] === '/' && src[pos + 1] === '>') {
      selfClosing = true;
      pos += 2;
    } else if (src[pos] === '>') {
      pos += 1;
    } else {
      throw new TraceFreezeAndroidInputError(`${label} XML malformed tag "<${tag}".`, 'E_MALFORMED_XML');
    }

    const depth = stack.length;
    if (depth >= MAX_XML_DEPTH) {
      throw new TraceFreezeAndroidInputError(`${label} XML exceeds maximum nesting depth (${MAX_XML_DEPTH}).`, 'E_MALFORMED_XML');
    }

    if (!rootSeen) {
      if (tag !== 'hierarchy') {
        throw new TraceFreezeAndroidInputError(
          `${label} XML root element must be <hierarchy>, got <${tag}>.`,
          'E_MALFORMED_XML',
        );
      }
      rootSeen = true;
      rotation = attrs.rotation !== undefined ? Number.parseInt(attrs.rotation, 10) || 0 : 0;
      if (selfClosing) rootFinished = true;
      else stack.push({ tag: 'hierarchy', nodeIndex: -1, ancestors: [] });
      continue;
    }

    if (tag === 'node') {
      if (nodes.length >= MAX_XML_NODES) {
        throw new TraceFreezeAndroidInputError(`${label} XML exceeds maximum node limit (${MAX_XML_NODES}).`, 'E_MALFORMED_XML');
      }
      const parentEntry = stack[stack.length - 1];
      const parentIndex = parentEntry && parentEntry.tag === 'node' ? parentEntry.nodeIndex : -1;
      const ancestorIndices = parentEntry && parentEntry.tag === 'node'
        ? [...parentEntry.ancestors, parentEntry.nodeIndex]
        : [];
      const boundsRaw = attrs.bounds ?? '';
      const bounds = boundsRaw ? parseAndroidBounds(boundsRaw) : null;
      if (boundsRaw && !bounds) {
        throw new TraceFreezeAndroidInputError(
          `${label} XML node[${nodes.length}] has invalid bounds "${boundsRaw}".`,
          'E_MALFORMED_XML',
        );
      }
      const nodeIndex = nodes.length;
      const drawingOrderRaw = attrs['drawing-order'];
      const drawingOrder = drawingOrderRaw !== undefined && /^-?\d+$/.test(drawingOrderRaw)
        ? Number.parseInt(drawingOrderRaw, 10)
        : null;
      const childIndexRaw = attrs.index;
      const childIndex = childIndexRaw !== undefined && /^\d+$/.test(childIndexRaw)
        ? Number.parseInt(childIndexRaw, 10)
        : null;
      const displayed = attrs.displayed === undefined ? true : parseBoolAttr(attrs.displayed);

      nodes.push({
        nodeIndex,
        parentIndex,
        ancestors: ancestorIndices,
        depth,
        childIndex,
        drawingOrder,
        zOrder: nodeIndex,
        resourceId: attrs['resource-id'] ?? '',
        className: attrs.class ?? '',
        packageName: attrs.package ?? '',
        text: attrs.text ?? '',
        contentDesc: attrs['content-desc'] ?? '',
        clickable: parseBoolAttr(attrs.clickable),
        longClickable: parseBoolAttr(attrs['long-clickable']),
        focusable: parseBoolAttr(attrs.focusable),
        enabled: attrs.enabled === undefined ? true : parseBoolAttr(attrs.enabled),
        checkable: parseBoolAttr(attrs.checkable),
        checked: parseBoolAttr(attrs.checked),
        focused: parseBoolAttr(attrs.focused),
        selected: parseBoolAttr(attrs.selected),
        scrollable: parseBoolAttr(attrs.scrollable),
        password: parseBoolAttr(attrs.password),
        displayed,
        boundsRaw,
        bounds,
      });

      if (!selfClosing) {
        stack.push({ tag, nodeIndex, ancestors: ancestorIndices });
      }
    } else if (!selfClosing) {
      stack.push({ tag, nodeIndex: -1, ancestors: [] });
    }
  }

  if (!rootSeen || !rootFinished || stack.length > 0) {
    throw new TraceFreezeAndroidInputError(`${label} XML is truncated or has unclosed tags.`, 'E_MALFORMED_XML');
  }

  return { rotation, nodes };
}

// ============================================================================
// Normalization & Contract v5 Validation
// ============================================================================

const DEFAULT_OBFUSCATED_PREFIXES = [
  /^__uni_[A-Za-z0-9_]+__/,
  /^uni_[A-Za-z0-9]{4,}_/,
  /^obf_[0-9a-f]{4,}_/i,
];

function compileSafeRegex(pattern, flags, label) {
  if (typeof pattern !== 'string' || !pattern || pattern.length > 200) {
    throw new TraceFreezeAndroidInputError(`${label} regex pattern must be a non-empty string (<= 200 chars).`, 'E_SCHEMA');
  }
  // Reject obvious catastrophic nested quantifiers
  if (/\([^)]*[+*][^)]*\)[+*]/.test(pattern)) {
    throw new TraceFreezeAndroidInputError(`${label} rejects nested quantifier regex "${pattern}".`, 'E_SCHEMA');
  }
  try {
    return new RegExp(pattern, flags);
  } catch (error) {
    throw new TraceFreezeAndroidInputError(`${label} has invalid regex "${pattern}": ${error.message}`, 'E_SCHEMA');
  }
}

export function normalizeSemanticValue(raw, normConfig = {}) {
  let value = String(raw ?? '').trim();
  if (!value) return '';

  if (normConfig.stripObfuscatedPrefixes) {
    const prefixes = Array.isArray(normConfig.obfuscatedPrefixes)
      ? normConfig.obfuscatedPrefixes
      : [];
    for (const prefix of prefixes) {
      if (prefix && value.startsWith(prefix)) {
        value = value.slice(prefix.length);
      }
    }
    for (const rx of DEFAULT_OBFUSCATED_PREFIXES) {
      value = value.replace(rx, '');
    }
  }

  if (normConfig.normalizeTimestamps) {
    value = value
      .replace(/\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<TIMESTAMP>')
      .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '<DATE>')
      .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?\b/gi, '<TIME>')
      .replace(/\b\d+\s+(?:sec(?:ond)?|min(?:ute)?|hr|hour|day)s?\s+ago\b/gi, '<REL_TIME>');
  }

  if (normConfig.normalizeDynamicIndices) {
    value = value
      .replace(/\[\d+\]/g, '[<IDX>]')
      .replace(/(item|row|cell|tab|card|btn)[-_]\d+(?=$|[^0-9])/gi, '$1_<IDX>')
      .replace(/#\d+(?=$|[^0-9])/g, '#<IDX>');
  }

  if (Array.isArray(normConfig.patterns)) {
    for (const rule of normConfig.patterns) {
      value = value.replace(rule.regex, rule.replacement);
    }
  }

  return value.trim();
}

function validateRect(rect, label, { allowZero = false } = {}) {
  if (typeof rect === 'string') {
    const parsed = parseAndroidBounds(rect);
    if (!parsed) throw new TraceFreezeAndroidInputError(`${label} bounds string is invalid: "${rect}".`, 'E_SCHEMA');
    return { x: parsed.x, y: parsed.y, width: parsed.width, height: parsed.height, x1: parsed.x1, y1: parsed.y1, x2: parsed.x2, y2: parsed.y2 };
  }
  if (!isPlainObject(rect)) {
    throw new TraceFreezeAndroidInputError(`${label} must be an object or "[x1,y1][x2,y2]" string.`, 'E_SCHEMA');
  }
  if (rect.left !== undefined || rect.right !== undefined || rect.top !== undefined || rect.bottom !== undefined) {
    for (const k of ['left', 'top', 'right', 'bottom']) {
      if (typeof rect[k] !== 'number' || !Number.isFinite(rect[k])) {
        throw new TraceFreezeAndroidInputError(`${label}.${k} must be a finite number.`, 'E_SCHEMA');
      }
    }
    const w = rect.right - rect.left;
    const h = rect.bottom - rect.top;
    if ((!allowZero && (w <= 0 || h <= 0)) || w < 0 || h < 0) {
      throw new TraceFreezeAndroidInputError(`${label} rectangle dimensions must be positive.`, 'E_SCHEMA');
    }
    return { x: rect.left, y: rect.top, width: w, height: h, x1: rect.left, y1: rect.top, x2: rect.right, y2: rect.bottom };
  }
  for (const k of ['x', 'y', 'width', 'height']) {
    if (typeof rect[k] !== 'number' || !Number.isFinite(rect[k])) {
      throw new TraceFreezeAndroidInputError(`${label}.${k} must be a finite number.`, 'E_SCHEMA');
    }
  }
  if ((!allowZero && (rect.width <= 0 || rect.height <= 0)) || rect.width < 0 || rect.height < 0) {
    throw new TraceFreezeAndroidInputError(`${label} width and height must be positive.`, 'E_SCHEMA');
  }
  return {
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    x1: rect.x,
    y1: rect.y,
    x2: rect.x + rect.width,
    y2: rect.y + rect.height,
  };
}

function validateStringArray(val, label) {
  if (val === undefined) return [];
  if (!Array.isArray(val) || !val.every((v) => typeof v === 'string' && v.trim().length > 0)) {
    throw new TraceFreezeAndroidInputError(`${label} must be an array of non-empty strings.`, 'E_SCHEMA');
  }
  return val.map((v) => v.trim());
}

function validateFiniteNumber(val, fallback, label, { min = -Infinity, max = Infinity, strictMin = false } = {}) {
  if (val === undefined) return fallback;
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new TraceFreezeAndroidInputError(`${label} must be a finite number.`, 'E_SCHEMA');
  }
  if (strictMin ? val <= min : val < min) {
    throw new TraceFreezeAndroidInputError(`${label} must be ${strictMin ? '>' : '>='} ${min}.`, 'E_SCHEMA');
  }
  if (val > max) {
    throw new TraceFreezeAndroidInputError(`${label} must be <= ${max}.`, 'E_SCHEMA');
  }
  return val;
}

const CONTRACT_V5_KEYS = new Set([
  'version', 'name', 'description', 'platform', 'viewport', 'densityDpi', 'density',
  'safeArea', 'imeBounds', 'normalization', 'accessibility', 'semantics', 'geometry',
  'overlays', 'logcat', 'mcpTrace', 'requiredNodes', 'forbidden', 'allowedPackages',
]);

export function validateContractV5(raw) {
  assertSafeKeys(raw, 'Contract', CONTRACT_V5_KEYS);
  if (raw.version !== CONTRACT_V5_VERSION) {
    throw new TraceFreezeAndroidInputError(
      `Unsupported TraceFreeze Mobile contract version: expected ${CONTRACT_V5_VERSION}, got ${JSON.stringify(raw.version)}.`,
      'E_CONTRACT_VERSION',
    );
  }
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'tracefreeze-mobile-v5';
  const description = typeof raw.description === 'string' ? raw.description.trim() : '';
  const platform = typeof raw.platform === 'string' && raw.platform.trim() ? raw.platform.trim() : 'android';

  if (!isPlainObject(raw.viewport)) {
    throw new TraceFreezeAndroidInputError('contract.viewport is required ({ width, height }).', 'E_SCHEMA');
  }
  assertSafeKeys(raw.viewport, 'contract.viewport', new Set(['width', 'height']));
  const viewport = {
    width: validateFiniteNumber(raw.viewport.width, undefined, 'contract.viewport.width', { min: 0, strictMin: true }),
    height: validateFiniteNumber(raw.viewport.height, undefined, 'contract.viewport.height', { min: 0, strictMin: true }),
  };

  let densityDpi = DEFAULT_DENSITY_DPI;
  let density = DEFAULT_DENSITY_DPI / 160;
  if (raw.densityDpi !== undefined) {
    densityDpi = validateFiniteNumber(raw.densityDpi, DEFAULT_DENSITY_DPI, 'contract.densityDpi', { min: 0, strictMin: true });
    density = densityDpi / 160;
  }
  if (raw.density !== undefined) {
    density = validateFiniteNumber(raw.density, density, 'contract.density', { min: 0, strictMin: true });
    if (raw.densityDpi === undefined) densityDpi = Math.round(density * 160);
  }

  const rawSafe = raw.safeArea ?? {};
  assertSafeKeys(rawSafe, 'contract.safeArea', new Set(['top', 'bottom', 'left', 'right']));
  const safeArea = {
    top: validateFiniteNumber(rawSafe.top, 0, 'contract.safeArea.top', { min: 0, max: viewport.height }),
    bottom: validateFiniteNumber(rawSafe.bottom, 0, 'contract.safeArea.bottom', { min: 0, max: viewport.height }),
    left: validateFiniteNumber(rawSafe.left, 0, 'contract.safeArea.left', { min: 0, max: viewport.width }),
    right: validateFiniteNumber(rawSafe.right, 0, 'contract.safeArea.right', { min: 0, max: viewport.width }),
  };

  const imeBounds = raw.imeBounds !== undefined && raw.imeBounds !== null
    ? validateRect(raw.imeBounds, 'contract.imeBounds')
    : null;

  const rawNorm = raw.normalization ?? {};
  assertSafeKeys(rawNorm, 'contract.normalization', new Set([
    'stripObfuscatedPrefixes', 'obfuscatedPrefixes', 'normalizeDynamicIndices', 'normalizeTimestamps', 'patterns',
  ]));
  const rawPatterns = rawNorm.patterns ?? [];
  if (!Array.isArray(rawPatterns)) {
    throw new TraceFreezeAndroidInputError('contract.normalization.patterns must be an array.', 'E_SCHEMA');
  }
  const patterns = rawPatterns.map((p, idx) => {
    assertSafeKeys(p, `contract.normalization.patterns[${idx}]`, new Set(['pattern', 'flags', 'replacement']));
    const flags = typeof p.flags === 'string' && /^[gimsuy]*$/.test(p.flags) ? p.flags : 'g';
    return {
      regex: compileSafeRegex(p.pattern, flags.includes('g') ? flags : `${flags}g`, `contract.normalization.patterns[${idx}]`),
      replacement: typeof p.replacement === 'string' ? p.replacement : '',
    };
  });
  const normalization = {
    stripObfuscatedPrefixes: rawNorm.stripObfuscatedPrefixes ?? false,
    obfuscatedPrefixes: validateStringArray(rawNorm.obfuscatedPrefixes, 'contract.normalization.obfuscatedPrefixes'),
    normalizeDynamicIndices: rawNorm.normalizeDynamicIndices ?? false,
    normalizeTimestamps: rawNorm.normalizeTimestamps ?? false,
    patterns,
  };

  const semSource = raw.accessibility ?? raw.semantics ?? {};
  assertSafeKeys(semSource, 'contract.accessibility', new Set([
    'requiredNodes', 'forbiddenTexts', 'forbiddenResourceIds', 'forbiddenClasses', 'allowedPackages', 'requireAccessibleLabel',
  ]));
  const rawRequired = raw.requiredNodes ?? semSource.requiredNodes ?? [];
  if (!Array.isArray(rawRequired)) {
    throw new TraceFreezeAndroidInputError('requiredNodes must be an array.', 'E_SCHEMA');
  }
  const requiredNodes = rawRequired.map((entry, idx) => {
    const lbl = `requiredNodes[${idx}]`;
    assertSafeKeys(entry, lbl, new Set([
      'id', 'resourceId', 'class', 'package', 'text', 'contentDesc',
      'clickable', 'enabled', 'checkable', 'checked', 'focused', 'scrollable',
      'displayed', 'requireEnabled', 'requireClickable', 'requireAccessibleLabel',
      'unique', 'skipGeometry', 'skipTouchTarget', 'matchBy',
    ]));
    if (!entry.resourceId && !entry.contentDesc && !entry.text && !entry.class && !entry.id) {
      throw new TraceFreezeAndroidInputError(`${lbl} must specify at least one selector (resourceId, contentDesc, text, or class).`, 'E_SCHEMA');
    }
    return {
      id: entry.id ?? entry.resourceId ?? entry.contentDesc ?? entry.text ?? `node-${idx}`,
      resourceId: entry.resourceId,
      className: entry.class,
      packageName: entry.package,
      text: entry.text,
      contentDesc: entry.contentDesc,
      clickable: entry.clickable,
      enabled: entry.enabled,
      checkable: entry.checkable,
      checked: entry.checked,
      focused: entry.focused,
      scrollable: entry.scrollable,
      displayed: entry.displayed ?? true,
      requireEnabled: entry.requireEnabled ?? (entry.enabled !== undefined ? entry.enabled : true),
      requireClickable: entry.requireClickable ?? (entry.clickable === true),
      requireAccessibleLabel: entry.requireAccessibleLabel ?? semSource.requireAccessibleLabel ?? false,
      unique: entry.unique ?? false,
      skipGeometry: entry.skipGeometry ?? false,
      skipTouchTarget: entry.skipTouchTarget ?? false,
    };
  });

  const forbiddenSource = raw.forbidden ?? {};
  assertSafeKeys(forbiddenSource, 'contract.forbidden', new Set(['texts', 'resourceIds', 'classes']));
  const accessibility = {
    requiredNodes,
    forbiddenTexts: [
      ...validateStringArray(semSource.forbiddenTexts, 'contract.accessibility.forbiddenTexts'),
      ...validateStringArray(forbiddenSource.texts, 'contract.forbidden.texts'),
    ],
    forbiddenResourceIds: [
      ...validateStringArray(semSource.forbiddenResourceIds, 'contract.accessibility.forbiddenResourceIds'),
      ...validateStringArray(forbiddenSource.resourceIds, 'contract.forbidden.resourceIds'),
    ],
    forbiddenClasses: [
      ...validateStringArray(semSource.forbiddenClasses, 'contract.accessibility.forbiddenClasses'),
      ...validateStringArray(forbiddenSource.classes, 'contract.forbidden.classes'),
    ],
    allowedPackages: [
      ...validateStringArray(semSource.allowedPackages, 'contract.accessibility.allowedPackages'),
      ...validateStringArray(raw.allowedPackages, 'contract.allowedPackages'),
    ],
    requireAccessibleLabel: Boolean(semSource.requireAccessibleLabel),
  };

  const rawGeom = raw.geometry ?? {};
  assertSafeKeys(rawGeom, 'contract.geometry', new Set([
    'minTouchTargetDp', 'maxInsetOcclusionRatio', 'maxImeOcclusionRatio',
    'maxOverlayOcclusionRatio', 'checkSiblingOverlays', 'overlayResourceIds', 'overlayClasses',
    'checkAllInteractiveTouchTargets', 'checkAllInteractiveBounds',
  ]));
  const geometry = {
    minTouchTargetDp: validateFiniteNumber(rawGeom.minTouchTargetDp, DEFAULT_MIN_TOUCH_DP, 'contract.geometry.minTouchTargetDp', { min: 1 }),
    maxInsetOcclusionRatio: validateFiniteNumber(rawGeom.maxInsetOcclusionRatio, DEFAULT_MAX_INSET_OCCLUSION_RATIO, 'contract.geometry.maxInsetOcclusionRatio', { min: 0, max: 1 }),
    maxImeOcclusionRatio: validateFiniteNumber(rawGeom.maxImeOcclusionRatio, DEFAULT_MAX_IME_OCCLUSION_RATIO, 'contract.geometry.maxImeOcclusionRatio', { min: 0, max: 1 }),
    maxOverlayOcclusionRatio: validateFiniteNumber(rawGeom.maxOverlayOcclusionRatio, DEFAULT_MAX_OVERLAY_OCCLUSION_RATIO, 'contract.geometry.maxOverlayOcclusionRatio', { min: 0, max: 1 }),
    checkSiblingOverlays: rawGeom.checkSiblingOverlays ?? true,
    overlayResourceIds: validateStringArray(rawGeom.overlayResourceIds, 'contract.geometry.overlayResourceIds'),
    overlayClasses: validateStringArray(rawGeom.overlayClasses, 'contract.geometry.overlayClasses'),
    checkAllInteractiveTouchTargets: rawGeom.checkAllInteractiveTouchTargets ?? true,
    checkAllInteractiveBounds: rawGeom.checkAllInteractiveBounds ?? true,
  };

  const rawOverlays = raw.overlays ?? [];
  if (!Array.isArray(rawOverlays)) {
    throw new TraceFreezeAndroidInputError('contract.overlays must be an array.', 'E_SCHEMA');
  }
  const overlays = rawOverlays.map((ov, idx) => {
    const lbl = `contract.overlays[${idx}]`;
    assertSafeKeys(ov, lbl, new Set(['id', 'name', 'bounds', 'x', 'y', 'width', 'height', 'left', 'top', 'right', 'bottom', 'zIndex', 'kind']));
    const rect = ov.bounds !== undefined ? validateRect(ov.bounds, `${lbl}.bounds`) : validateRect(ov, lbl);
    return {
      id: typeof ov.id === 'string' && ov.id.trim() ? ov.id.trim() : `overlay-${idx}`,
      name: typeof ov.name === 'string' ? ov.name.trim() : (ov.id ?? `overlay-${idx}`),
      kind: typeof ov.kind === 'string' ? ov.kind.trim() : 'overlay',
      rect,
      zIndex: validateFiniteNumber(ov.zIndex, 10000, `${lbl}.zIndex`),
    };
  });

  const rawLog = raw.logcat ?? {};
  assertSafeKeys(rawLog, 'contract.logcat', new Set([
    'maxSkippedFrames', 'checkJniErrors', 'check16KbAlignment', 'checkNativeCrashes',
    'checkAnr', 'checkFatalExceptions', 'checkFrameSkips', 'warnPatterns',
  ]));
  const rawWarn = rawLog.warnPatterns ?? [];
  if (!Array.isArray(rawWarn)) {
    throw new TraceFreezeAndroidInputError('contract.logcat.warnPatterns must be an array.', 'E_SCHEMA');
  }
  const warnPatterns = rawWarn.map((item, idx) => {
    if (typeof item === 'string') {
      return { id: `warn-${idx}`, pattern: item, regex: compileSafeRegex(item, 'i', `contract.logcat.warnPatterns[${idx}]`) };
    }
    assertSafeKeys(item, `contract.logcat.warnPatterns[${idx}]`, new Set(['id', 'pattern']));
    return {
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `warn-${idx}`,
      pattern: item.pattern,
      regex: compileSafeRegex(item.pattern, 'i', `contract.logcat.warnPatterns[${idx}]`),
    };
  });
  const logcat = {
    maxSkippedFrames: validateFiniteNumber(rawLog.maxSkippedFrames, DEFAULT_MAX_SKIPPED_FRAMES, 'contract.logcat.maxSkippedFrames', { min: 0 }),
    checkJniErrors: rawLog.checkJniErrors ?? true,
    check16KbAlignment: rawLog.check16KbAlignment ?? true,
    checkNativeCrashes: rawLog.checkNativeCrashes ?? true,
    checkAnr: rawLog.checkAnr ?? true,
    checkFatalExceptions: rawLog.checkFatalExceptions ?? true,
    checkFrameSkips: rawLog.checkFrameSkips ?? true,
    warnPatterns,
  };

  let mcpTrace = null;
  if (raw.mcpTrace !== undefined && raw.mcpTrace !== null) {
    assertSafeKeys(raw.mcpTrace, 'contract.mcpTrace', new Set([
      'requiredTools', 'orderedSequence', 'before', 'forbiddenTools', 'allowErrorResponses',
    ]));
    const rawBefore = raw.mcpTrace.before ?? [];
    if (!Array.isArray(rawBefore)) {
      throw new TraceFreezeAndroidInputError('contract.mcpTrace.before must be an array.', 'E_SCHEMA');
    }
    const before = rawBefore.map((rule, idx) => {
      if (Array.isArray(rule) && rule.length === 2 && rule.every((v) => typeof v === 'string' && v.trim())) {
        return { before: rule[0].trim(), after: rule[1].trim() };
      }
      if (isPlainObject(rule) && typeof rule.before === 'string' && rule.before.trim() &&
          typeof rule.after === 'string' && rule.after.trim()) {
        assertSafeKeys(rule, `contract.mcpTrace.before[${idx}]`, new Set(['before', 'after']));
        return { before: rule.before.trim(), after: rule.after.trim() };
      }
      throw new TraceFreezeAndroidInputError(
        `contract.mcpTrace.before[${idx}] must be { before, after } or [before, after].`,
        'E_SCHEMA',
      );
    });
    mcpTrace = {
      requiredTools: validateStringArray(raw.mcpTrace.requiredTools, 'contract.mcpTrace.requiredTools'),
      orderedSequence: validateStringArray(raw.mcpTrace.orderedSequence, 'contract.mcpTrace.orderedSequence'),
      before,
      forbiddenTools: validateStringArray(raw.mcpTrace.forbiddenTools, 'contract.mcpTrace.forbiddenTools'),
      allowErrorResponses: raw.mcpTrace.allowErrorResponses ?? false,
    };
  }

  return {
    version: CONTRACT_V5_VERSION,
    name,
    description,
    platform,
    viewport,
    densityDpi,
    density,
    safeArea,
    imeBounds,
    normalization,
    accessibility,
    geometry,
    overlays,
    logcat,
    mcpTrace,
  };
}

// ============================================================================
// Rule Suite TF-AND-1xx: Accessibility Semantic Verification
// ============================================================================

function formatNodeTarget(node) {
  if (node.resourceId) return node.resourceId;
  if (node.contentDesc) return `${node.className || 'node'}("${node.contentDesc}")`;
  if (node.text) return `${node.className || 'node'}("${node.text}")`;
  return `${node.className || 'node'}#${node.nodeIndex}`;
}

function normalizeResourceId(id, normConfig) {
  if (!id) return '';
  if (!normConfig.stripObfuscatedPrefixes && !normConfig.normalizeDynamicIndices && !(normConfig.patterns?.length)) {
    return id.trim();
  }
  const colonIdx = id.indexOf(':id/');
  if (colonIdx !== -1 && normConfig.stripObfuscatedPrefixes) {
    const pkgPart = id.slice(0, colonIdx);
    const localPart = id.slice(colonIdx + 4);
    return `${normalizeSemanticValue(pkgPart, normConfig)}:id/${normalizeSemanticValue(localPart, normConfig)}`;
  }
  return normalizeSemanticValue(id, normConfig);
}

function matchResourceId(actual, expected, normConfig) {
  if (!actual) return false;
  if (actual === expected) return true;
  const normActual = normalizeResourceId(actual, normConfig);
  const normExpected = normalizeResourceId(expected, normConfig);
  if (normActual === normExpected) return true;
  // Allow short suffix matching when expected omits package prefix, e.g., "btn_submit" matches "com.example:id/btn_submit"
  if (!expected.includes(':id/') && normActual.endsWith(`:id/${normExpected}`)) return true;
  return false;
}

export function evaluateAndroidSemantics(parsedXml, contract) {
  const { nodes } = parsedXml;
  const { accessibility, normalization } = contract;
  const findings = [];
  const matchedNodeIndices = new Set();
  const nodeChecks = [];

  for (const req of accessibility.requiredNodes) {
    let candidates = nodes;
    if (req.resourceId) {
      candidates = candidates.filter((n) => matchResourceId(n.resourceId, req.resourceId, normalization));
    } else if (req.contentDesc !== undefined) {
      const targetDesc = normalizeSemanticValue(req.contentDesc, normalization);
      candidates = candidates.filter((n) => normalizeSemanticValue(n.contentDesc, normalization) === targetDesc);
    } else if (req.text !== undefined) {
      const targetText = normalizeSemanticValue(req.text, normalization);
      candidates = candidates.filter((n) => normalizeSemanticValue(n.text, normalization) === targetText);
    } else if (req.className) {
      candidates = candidates.filter((n) => n.className === req.className);
    }

    if (candidates.length === 0) {
      findings.push({
        gate: 'xml',
        code: 'TF-AND-101',
        severity: 'HIGH',
        target: req.id,
        message: `Required Android UI node "${req.id}" was not found in uiautomator XML dump.`,
        details: {
          resourceId: req.resourceId ?? null,
          expectedText: req.text ?? null,
          expectedContentDesc: req.contentDesc ?? null,
          expectedClass: req.className ?? null,
        },
      });
      nodeChecks.push({ id: req.id, status: 'failed', matchedNodeIndex: null, findingCodes: ['TF-AND-101'] });
      continue;
    }

    if (req.unique && candidates.length > 1) {
      findings.push({
        gate: 'xml',
        code: 'TF-AND-108',
        severity: 'MEDIUM',
        target: req.id,
        message: `Required node "${req.id}" matched ${candidates.length} XML nodes, expected a unique match.`,
        details: { matchCount: candidates.length, nodeIndices: candidates.map((n) => n.nodeIndex) },
      });
    }

    // Prefer displayed match if multiple exist
    const node = candidates.find((n) => n.displayed) ?? candidates[0];
    matchedNodeIndices.add(node.nodeIndex);
    const localFindings = [];
    const targetLabel = formatNodeTarget(node);

    if (req.displayed && !node.displayed) {
      localFindings.push({
        gate: 'xml',
        code: 'TF-AND-102',
        severity: 'HIGH',
        target: targetLabel,
        message: `Required node "${targetLabel}" is not displayed (displayed="false").`,
        details: { nodeIndex: node.nodeIndex, displayed: node.displayed },
      });
    }

    if (req.requireEnabled && !node.enabled) {
      localFindings.push({
        gate: 'xml',
        code: 'TF-AND-103',
        severity: 'HIGH',
        target: targetLabel,
        message: `Required interactive node "${targetLabel}" is disabled (enabled="false").`,
        details: { nodeIndex: node.nodeIndex, enabled: node.enabled },
      });
    }

    if (req.requireClickable && !node.clickable) {
      localFindings.push({
        gate: 'xml',
        code: 'TF-AND-104',
        severity: 'HIGH',
        target: targetLabel,
        message: `Required interactive node "${targetLabel}" is not clickable (clickable="false").`,
        details: { nodeIndex: node.nodeIndex, clickable: node.clickable },
      });
    }

    if (req.text !== undefined) {
      const actualText = normalizeSemanticValue(node.text, normalization);
      const expectedText = normalizeSemanticValue(req.text, normalization);
      if (actualText !== expectedText) {
        localFindings.push({
          gate: 'xml',
          code: 'TF-AND-105',
          severity: 'HIGH',
          target: targetLabel,
          message: `Node "${targetLabel}" text mismatch: expected "${expectedText}", got "${actualText}".`,
          details: { field: 'text', expected: expectedText, actual: actualText, rawActual: node.text },
        });
      }
    }

    if (req.contentDesc !== undefined) {
      const actualDesc = normalizeSemanticValue(node.contentDesc, normalization);
      const expectedDesc = normalizeSemanticValue(req.contentDesc, normalization);
      if (actualDesc !== expectedDesc) {
        localFindings.push({
          gate: 'xml',
          code: 'TF-AND-105',
          severity: 'HIGH',
          target: targetLabel,
          message: `Node "${targetLabel}" content-desc mismatch: expected "${expectedDesc}", got "${actualDesc}".`,
          details: { field: 'content-desc', expected: expectedDesc, actual: actualDesc, rawActual: node.contentDesc },
        });
      }
    }

    if (req.requireAccessibleLabel && !node.text.trim() && !node.contentDesc.trim()) {
      localFindings.push({
        gate: 'xml',
        code: 'TF-AND-105',
        severity: 'HIGH',
        target: targetLabel,
        message: `Interactive node "${targetLabel}" is missing both text and content-desc accessibility labels.`,
        details: { field: 'accessibleLabel', text: node.text, contentDesc: node.contentDesc },
      });
    }

    if (req.className && node.className !== req.className) {
      localFindings.push({
        gate: 'xml',
        code: 'TF-AND-106',
        severity: 'MEDIUM',
        target: targetLabel,
        message: `Node "${targetLabel}" class mismatch: expected "${req.className}", got "${node.className}".`,
        details: { field: 'class', expected: req.className, actual: node.className },
      });
    }

    if (req.packageName && node.packageName !== req.packageName) {
      localFindings.push({
        gate: 'xml',
        code: 'TF-AND-106',
        severity: 'MEDIUM',
        target: targetLabel,
        message: `Node "${targetLabel}" package mismatch: expected "${req.packageName}", got "${node.packageName}".`,
        details: { field: 'package', expected: req.packageName, actual: node.packageName },
      });
    }

    for (const boolField of ['checkable', 'checked', 'focused', 'scrollable']) {
      if (req[boolField] !== undefined && Boolean(node[boolField]) !== Boolean(req[boolField])) {
        localFindings.push({
          gate: 'xml',
          code: 'TF-AND-106',
          severity: 'MEDIUM',
          target: targetLabel,
          message: `Node "${targetLabel}" attribute ${boolField} mismatch: expected ${req[boolField]}, got ${node[boolField]}.`,
          details: { field: boolField, expected: Boolean(req[boolField]), actual: Boolean(node[boolField]) },
        });
      }
    }

    findings.push(...localFindings);
    nodeChecks.push({
      id: req.id,
      target: targetLabel,
      status: localFindings.length === 0 ? 'passed' : 'failed',
      matchedNodeIndex: node.nodeIndex,
      findingCodes: localFindings.map((f) => f.code),
    });
  }

  // Forbidden error banners / dialogs / texts
  const forbiddenTextsLower = accessibility.forbiddenTexts.map((t) => ({ raw: t, lower: t.toLowerCase() }));
  const forbiddenIds = accessibility.forbiddenResourceIds;
  const forbiddenClasses = new Set(accessibility.forbiddenClasses);
  const allowedPackages = new Set(accessibility.allowedPackages);

  for (const node of nodes) {
    if (!node.displayed) continue;
    const targetLabel = formatNodeTarget(node);

    if (forbiddenClasses.has(node.className)) {
      findings.push({
        gate: 'xml',
        code: 'TF-AND-107',
        severity: 'HIGH',
        target: targetLabel,
        message: `Forbidden dialog/class "${node.className}" is displayed in UI hierarchy.`,
        details: { nodeIndex: node.nodeIndex, className: node.className, text: node.text },
      });
    }

    for (const badId of forbiddenIds) {
      if (matchResourceId(node.resourceId, badId, normalization)) {
        findings.push({
          gate: 'xml',
          code: 'TF-AND-107',
          severity: 'HIGH',
          target: targetLabel,
          message: `Forbidden error/dialog resource-id "${node.resourceId}" is displayed.`,
          details: { nodeIndex: node.nodeIndex, resourceId: node.resourceId, text: node.text },
        });
        break;
      }
    }

    const haystack = `${node.text}\n${node.contentDesc}`.toLowerCase();
    for (const entry of forbiddenTextsLower) {
      if (entry.lower && haystack.includes(entry.lower)) {
        findings.push({
          gate: 'xml',
          code: 'TF-AND-107',
          severity: 'HIGH',
          target: targetLabel,
          message: `Forbidden error/dialog text "${entry.raw}" detected in node "${targetLabel}".`,
          details: { nodeIndex: node.nodeIndex, matchedText: entry.raw, text: node.text, contentDesc: node.contentDesc },
        });
      }
    }

    if (allowedPackages.size > 0 && node.packageName && !allowedPackages.has(node.packageName)) {
      findings.push({
        gate: 'xml',
        code: 'TF-AND-108',
        severity: 'MEDIUM',
        target: targetLabel,
        message: `Node "${targetLabel}" belongs to unexpected package "${node.packageName}" (allowed: ${[...allowedPackages].join(', ')}).`,
        details: { nodeIndex: node.nodeIndex, packageName: node.packageName, allowedPackages: [...allowedPackages] },
      });
    }
  }

  return {
    status: findings.length === 0 ? 'passed' : 'failed',
    totalNodes: nodes.length,
    requiredCount: accessibility.requiredNodes.length,
    matchedCount: nodeChecks.filter((c) => c.matchedNodeIndex !== null).length,
    findingCount: findings.length,
    nodeChecks,
    matchedNodeIndices: [...matchedNodeIndices],
    findings,
  };
}

// ============================================================================
// Rule Suite TF-AND-2xx: Edge-to-Edge Insets, IME Occlusion & 48dp Geometry
// ============================================================================

function buildSafeAreaRects(viewport, safeArea) {
  const rects = [];
  if (safeArea.top > 0) {
    rects.push({ id: 'status-bar-inset', kind: 'safe-area', edge: 'top', x: 0, y: 0, width: viewport.width, height: safeArea.top });
  }
  if (safeArea.bottom > 0) {
    rects.push({ id: 'nav-bar-inset', kind: 'safe-area', edge: 'bottom', x: 0, y: viewport.height - safeArea.bottom, width: viewport.width, height: safeArea.bottom });
  }
  if (safeArea.left > 0) {
    rects.push({ id: 'left-cutout-inset', kind: 'safe-area', edge: 'left', x: 0, y: 0, width: safeArea.left, height: viewport.height });
  }
  if (safeArea.right > 0) {
    rects.push({ id: 'right-cutout-inset', kind: 'safe-area', edge: 'right', x: viewport.width - safeArea.right, y: 0, width: safeArea.right, height: viewport.height });
  }
  return rects;
}

function isLikelyOverlayNode(node, viewport, geomConfig, normalization) {
  if (!node.displayed || !node.bounds || node.bounds.collapsed) return false;
  if (geomConfig.overlayClasses.includes(node.className)) return true;
  for (const ovId of geomConfig.overlayResourceIds) {
    if (matchResourceId(node.resourceId, ovId, normalization)) return true;
  }
  const idLower = `${node.resourceId} ${node.className}`.toLowerCase();
  if (/(?:overlay|toast|snackbar|banner|dialog|bottom_sheet|sheet|popup|modal|floating|nav_bar|navigation_bar|status_bar)/.test(idLower)) {
    return true;
  }
  // Ignore plain full-screen layout wrappers that carry no text/interactivity
  const coversWholeScreen = node.bounds.x <= 0 && node.bounds.y <= 0 &&
    node.bounds.x2 >= viewport.width && node.bounds.y2 >= viewport.height;
  if (coversWholeScreen && !node.clickable && !node.text && !node.contentDesc) return false;
  return node.clickable || node.focusable || Boolean(node.text.trim()) || Boolean(node.contentDesc.trim());
}

export function evaluateAndroidGeometry(parsedXml, contract, requiredMatchedIndices = []) {
  const { nodes } = parsedXml;
  const { viewport, density, densityDpi, safeArea, imeBounds, geometry, overlays, normalization } = contract;
  const requiredSet = new Set(requiredMatchedIndices);
  const safeAreaRects = buildSafeAreaRects(viewport, safeArea);
  const findings = [];
  const controls = [];
  const visualOverlaps = [];
  const minTouchPx = geometry.minTouchTargetDp * density;

  // Determine nodes under test: all required matched nodes plus all displayed interactive nodes
  const targetNodes = nodes.filter((node) => {
    if (!node.displayed) return false;
    if (requiredSet.has(node.nodeIndex)) return true;
    return node.clickable && (geometry.checkAllInteractiveBounds || geometry.checkAllInteractiveTouchTargets);
  });

  for (const node of targetNodes) {
    const label = formatNodeTarget(node);
    const isRequired = requiredSet.has(node.nodeIndex);
    const box = node.bounds;
    const nodeFindings = [];

    if (!box || box.collapsed) {
      nodeFindings.push({
        gate: 'geometry',
        code: 'TF-AND-201',
        severity: 'HIGH',
        target: label,
        message: !box
          ? `Node "${label}" is missing bounds geometry.`
          : `Node "${label}" has collapsed/inverted bounds ${node.boundsRaw} (${box.width}×${box.height}px).`,
        details: { boundsRaw: node.boundsRaw, bbox: box },
      });
      findings.push(...nodeFindings);
      controls.push({
        target: label,
        nodeIndex: node.nodeIndex,
        bbox: box,
        widthDp: box ? roundMetric(Math.max(0, box.width) / density, 2) : 0,
        heightDp: box ? roundMetric(Math.max(0, box.height) / density, 2) : 0,
        maxOcclusionRatio: 0,
        maxIou: 0,
        status: 'failed',
        findingCodes: ['TF-AND-201'],
      });
      continue;
    }

    const widthDp = roundMetric(box.width / density, 2);
    const heightDp = roundMetric(box.height / density, 2);

    // TF-AND-202: Viewport out-of-bounds
    if (isRequired || geometry.checkAllInteractiveBounds) {
      const overflowLeft = box.x1 < 0 ? -box.x1 : 0;
      const overflowTop = box.y1 < 0 ? -box.y1 : 0;
      const overflowRight = box.x2 > viewport.width ? box.x2 - viewport.width : 0;
      const overflowBottom = box.y2 > viewport.height ? box.y2 - viewport.height : 0;
      if (overflowLeft > 0 || overflowTop > 0 || overflowRight > 0 || overflowBottom > 0) {
        nodeFindings.push({
          gate: 'geometry',
          code: 'TF-AND-202',
          severity: 'HIGH',
          target: label,
          message: `Node "${label}" extends outside ${viewport.width}×${viewport.height} viewport (bounds ${node.boundsRaw}).`,
          details: {
            bbox: box,
            viewport,
            overflow: { left: overflowLeft, top: overflowTop, right: overflowRight, bottom: overflowBottom },
          },
        });
      }
    }

    let maxOcclusionRatio = 0;
    let maxIou = 0;
    let worstOccluder = null;

    // TF-AND-203: Edge-to-Edge safeArea inset occlusion (status bar / bottom nav / cutouts)
    for (const inset of safeAreaRects) {
      const metrics = computeBoxIntersection(box, inset);
      if (metrics.intersectionArea <= 0) continue;
      if (metrics.rawTargetCoverageRatio > maxOcclusionRatio) {
        maxOcclusionRatio = metrics.rawTargetCoverageRatio;
        maxIou = metrics.rawIou;
        worstOccluder = inset.id;
      }
      const exceeds = geometry.maxInsetOcclusionRatio === 0
        ? metrics.intersectionArea > 0
        : metrics.rawTargetCoverageRatio >= geometry.maxInsetOcclusionRatio;
      if (exceeds) {
        const pct = (metrics.rawTargetCoverageRatio * 100).toFixed(1);
        const iouPct = (metrics.rawIou * 100).toFixed(1);
        visualOverlaps.push({
          target: label,
          occluderId: inset.id,
          kind: 'safe-area',
          x: Math.max(box.x1, inset.x),
          y: Math.max(box.y1, inset.y),
          width: metrics.intersectionWidth,
          height: metrics.intersectionHeight,
        });
        nodeFindings.push({
          gate: 'geometry',
          code: 'TF-AND-203',
          severity: 'HIGH',
          target: label,
          message: `Edge-to-edge "${inset.id}" occludes "${label}" by ${pct}% (IoU=${iouPct}%, ${metrics.intersectionArea}px² of ${metrics.targetArea}px²).`,
          details: {
            occluderId: inset.id,
            occluderKind: 'safe-area',
            edge: inset.edge,
            targetBounds: node.boundsRaw,
            insetRect: inset,
            intersectionArea: metrics.intersectionArea,
            targetArea: metrics.targetArea,
            blockerArea: metrics.blockerArea,
            unionArea: metrics.unionArea,
            targetCoverageRatio: roundMetric(metrics.rawTargetCoverageRatio, 4),
            iou: roundMetric(metrics.rawIou, 4),
          },
        });
      }
    }

    // TF-AND-204: Soft keyboard (IME) occlusion
    if (imeBounds) {
      const metrics = computeBoxIntersection(box, imeBounds);
      if (metrics.intersectionArea > 0) {
        if (metrics.rawTargetCoverageRatio > maxOcclusionRatio) {
          maxOcclusionRatio = metrics.rawTargetCoverageRatio;
          maxIou = metrics.rawIou;
          worstOccluder = 'ime-keyboard';
        }
        const exceeds = geometry.maxImeOcclusionRatio === 0
          ? metrics.intersectionArea > 0
          : metrics.rawTargetCoverageRatio >= geometry.maxImeOcclusionRatio;
        if (exceeds) {
          const pct = (metrics.rawTargetCoverageRatio * 100).toFixed(1);
          const iouPct = (metrics.rawIou * 100).toFixed(1);
          visualOverlaps.push({
            target: label,
            occluderId: 'ime-keyboard',
            kind: 'ime',
            x: Math.max(box.x1, imeBounds.x),
            y: Math.max(box.y1, imeBounds.y),
            width: metrics.intersectionWidth,
            height: metrics.intersectionHeight,
          });
          nodeFindings.push({
            gate: 'geometry',
            code: 'TF-AND-204',
            severity: 'HIGH',
            target: label,
            message: `Soft keyboard (IME) occludes "${label}" by ${pct}% (IoU=${iouPct}%, ${metrics.intersectionArea}px² of ${metrics.targetArea}px²).`,
            details: {
              occluderId: 'ime-keyboard',
              occluderKind: 'ime',
              targetBounds: node.boundsRaw,
              imeBounds,
              intersectionArea: metrics.intersectionArea,
              targetArea: metrics.targetArea,
              blockerArea: metrics.blockerArea,
              unionArea: metrics.unionArea,
              targetCoverageRatio: roundMetric(metrics.rawTargetCoverageRatio, 4),
              iou: roundMetric(metrics.rawIou, 4),
            },
          });
        }
      }
    }

    // TF-AND-205: Contract explicit overlays
    for (const ov of overlays) {
      const metrics = computeBoxIntersection(box, ov.rect);
      if (metrics.intersectionArea <= 0) continue;
      if (metrics.rawTargetCoverageRatio > maxOcclusionRatio) {
        maxOcclusionRatio = metrics.rawTargetCoverageRatio;
        maxIou = metrics.rawIou;
        worstOccluder = ov.id;
      }
      if (metrics.rawTargetCoverageRatio >= geometry.maxOverlayOcclusionRatio) {
        const pct = (metrics.rawTargetCoverageRatio * 100).toFixed(1);
        const iouPct = (metrics.rawIou * 100).toFixed(1);
        visualOverlaps.push({
          target: label,
          occluderId: ov.id,
          kind: 'overlay',
          x: Math.max(box.x1, ov.rect.x),
          y: Math.max(box.y1, ov.rect.y),
          width: metrics.intersectionWidth,
          height: metrics.intersectionHeight,
        });
        nodeFindings.push({
          gate: 'geometry',
          code: 'TF-AND-205',
          severity: 'HIGH',
          target: label,
          message: `Overlay "${ov.id}" occludes "${label}" by ${pct}% (IoU=${iouPct}%, limit=${(geometry.maxOverlayOcclusionRatio * 100).toFixed(1)}%).`,
          details: {
            occluderId: ov.id,
            occluderKind: ov.kind,
            targetBounds: node.boundsRaw,
            overlayRect: ov.rect,
            intersectionArea: metrics.intersectionArea,
            targetArea: metrics.targetArea,
            blockerArea: metrics.blockerArea,
            unionArea: metrics.unionArea,
            targetCoverageRatio: roundMetric(metrics.rawTargetCoverageRatio, 4),
            iou: roundMetric(metrics.rawIou, 4),
            maxOverlayOcclusionRatio: geometry.maxOverlayOcclusionRatio,
          },
        });
      }
    }

    // TF-AND-205: Higher-order sibling overlay nodes in uiautomator XML
    if (geometry.checkSiblingOverlays) {
      const targetAncestors = new Set(node.ancestors);
      for (const other of nodes) {
        if (other.nodeIndex <= node.nodeIndex) continue;
        if (targetAncestors.has(other.nodeIndex) || other.ancestors.includes(node.nodeIndex)) continue;
        // Respect explicit drawingOrder when sibling share same parent
        if (other.parentIndex === node.parentIndex &&
            other.drawingOrder !== null && node.drawingOrder !== null &&
            other.drawingOrder <= node.drawingOrder) {
          continue;
        }
        if (!isLikelyOverlayNode(other, viewport, geometry, normalization)) continue;
        const metrics = computeBoxIntersection(box, other.bounds);
        if (metrics.intersectionArea <= 0) continue;
        const otherLabel = formatNodeTarget(other);
        if (metrics.rawTargetCoverageRatio > maxOcclusionRatio) {
          maxOcclusionRatio = metrics.rawTargetCoverageRatio;
          maxIou = metrics.rawIou;
          worstOccluder = otherLabel;
        }
        if (metrics.rawTargetCoverageRatio >= geometry.maxOverlayOcclusionRatio) {
          const pct = (metrics.rawTargetCoverageRatio * 100).toFixed(1);
          const iouPct = (metrics.rawIou * 100).toFixed(1);
          visualOverlaps.push({
            target: label,
            occluderId: otherLabel,
            kind: 'sibling-overlay',
            x: Math.max(box.x1, other.bounds.x1),
            y: Math.max(box.y1, other.bounds.y1),
            width: metrics.intersectionWidth,
            height: metrics.intersectionHeight,
          });
          nodeFindings.push({
            gate: 'geometry',
            code: 'TF-AND-205',
            severity: 'HIGH',
            target: label,
            message: `Higher-order node "${otherLabel}" (z=${other.zOrder}) occludes "${label}" (z=${node.zOrder}) by ${pct}% (IoU=${iouPct}%, limit=${(geometry.maxOverlayOcclusionRatio * 100).toFixed(1)}%).`,
            details: {
              occluderId: otherLabel,
              occluderKind: 'sibling-overlay',
              occluderNodeIndex: other.nodeIndex,
              targetBounds: node.boundsRaw,
              occluderBounds: other.boundsRaw,
              intersectionArea: metrics.intersectionArea,
              targetArea: metrics.targetArea,
              blockerArea: metrics.blockerArea,
              unionArea: metrics.unionArea,
              targetCoverageRatio: roundMetric(metrics.rawTargetCoverageRatio, 4),
              iou: roundMetric(metrics.rawIou, 4),
              maxOverlayOcclusionRatio: geometry.maxOverlayOcclusionRatio,
            },
          });
        }
      }
    }

    // TF-AND-206: 48dp minimum interactive touch target
    if (node.clickable && (isRequired || geometry.checkAllInteractiveTouchTargets)) {
      // Allow sub-pixel tolerance (1e-6) so exact 126px at 420dpi = 48.0dp passes cleanly
      if (box.width + 1e-6 < minTouchPx || box.height + 1e-6 < minTouchPx) {
        nodeFindings.push({
          gate: 'geometry',
          code: 'TF-AND-206',
          severity: 'MEDIUM',
          target: label,
          message: `Interactive target "${label}" is ${widthDp}×${heightDp}dp (${box.width}×${box.height}px @ ${densityDpi}dpi), below Android ${geometry.minTouchTargetDp}dp minimum (${roundMetric(minTouchPx, 1)}px).`,
          details: {
            boundsRaw: node.boundsRaw,
            widthPx: box.width,
            heightPx: box.height,
            widthDp,
            heightDp,
            minTouchTargetDp: geometry.minTouchTargetDp,
            minTouchPx: roundMetric(minTouchPx, 2),
            densityDpi,
            density: roundMetric(density, 4),
          },
        });
      }
    }

    findings.push(...nodeFindings);
    const hasHigh = nodeFindings.some((f) => f.severity === 'HIGH');
    const hasMed = nodeFindings.some((f) => f.severity === 'MEDIUM');
    controls.push({
      target: label,
      nodeIndex: node.nodeIndex,
      bbox: box,
      widthDp,
      heightDp,
      maxOcclusionRatio: roundMetric(maxOcclusionRatio, 4),
      maxIou: roundMetric(maxIou, 4),
      worstOccluder,
      status: hasHigh ? 'failed' : (hasMed ? 'warning' : 'passed'),
      findingCodes: nodeFindings.map((f) => f.code),
    });
  }

  return {
    status: findings.length === 0 ? 'passed' : 'failed',
    viewport,
    densityDpi,
    density: roundMetric(density, 4),
    minTouchTargetDp: geometry.minTouchTargetDp,
    minTouchPx: roundMetric(minTouchPx, 2),
    safeArea,
    safeAreaRects,
    imeBounds,
    overlays,
    controlsChecked: controls.length,
    visualOverlaps,
    findingCount: findings.length,
    controls,
    findings,
  };
}

// ============================================================================
// Rule Suite TF-AND-3xx: Logcat JNI / 16KB / Tombstone / ANR / Jank Gate
// ============================================================================

const RE_JNI_ERROR = /\b(?:dlopen failed|UnsatisfiedLinkError)\b/i;
const RE_16KB_FAULT = /(?:\b(?:16\s*KB|16384)\b.*\b(?:align\w*|page\s*size|load\s*segment|elf|not\s+aligned|mismatch|failed|error|incompatible)\b|\b(?:LOAD\s+segment|ELF)\b.*\b(?:16\s*KB|16384|align\w*|page\s*size)\b|\bunaligned\s+ELF\b|\bpage\s+size\s+(?:16384|16\s*KB)\b.*\b(?:fail|error|mismatch|unsupported|not\s+aligned)\b)/i;
const RE_16KB_OK = /\b(?:16\s*KB|16384|ELF)\b.*\b(?:aligned\s*(?::\s*)?(?:ok|pass(?:ed)?|true|yes)|check\s+pass(?:ed)?|supported|ready)\b/i;
const RE_NATIVE_CRASH = /(?:\bFatal signal\b|\b(?:SIGSEGV|SIGABRT|SIGBUS|SIGFPE|SIGILL)\b|\bbacktrace:\s*(?:#00|$))/i;
const RE_ANR = /\bANR in\s+(\S+)/;
const RE_FATAL_EXCEPTION = /\bFATAL EXCEPTION\b/;
const RE_SKIPPED_FRAMES = /\bSkipped\s+(\d+)\s+frames!\s*/;

export function evaluateAndroidLogcat(logcatText, logConfig = {}) {
  const cfg = {
    maxSkippedFrames: DEFAULT_MAX_SKIPPED_FRAMES,
    checkJniErrors: true,
    check16KbAlignment: true,
    checkNativeCrashes: true,
    checkAnr: true,
    checkFatalExceptions: true,
    checkFrameSkips: true,
    warnPatterns: [],
    ...logConfig,
  };

  const lines = String(logcatText ?? '').split(/\r?\n/);
  const findings = [];
  const counts = new Map();
  let maxSkippedObserved = 0;

  const pushRule = (code, severity, lineNo, message, details = {}) => {
    const seen = counts.get(code) ?? 0;
    if (seen >= MAX_FINDINGS_PER_LOG_RULE) return;
    counts.set(code, seen + 1);
    findings.push({
      gate: 'logcat',
      code,
      severity,
      target: `logcat:${lineNo}`,
      message,
      details: { lineNumber: lineNo, ...details },
    });
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const lineNo = i + 1;
    const snippet = line.trim().slice(0, 260);

    if (cfg.checkJniErrors && RE_JNI_ERROR.test(line)) {
      pushRule('TF-AND-301', 'HIGH', lineNo, `Native JNI / linker fault at logcat line ${lineNo}: ${snippet}`, { line: snippet });
    }

    if (cfg.check16KbAlignment && RE_16KB_FAULT.test(line) && (!RE_16KB_OK.test(line) || /dlopen failed|not\s+16\s*KB|unaligned|error|fail|mismatch/i.test(line))) {
      pushRule('TF-AND-302', 'HIGH', lineNo, `16 KB / ELF LOAD segment alignment fault at logcat line ${lineNo}: ${snippet}`, { line: snippet });
    }

    if (cfg.checkNativeCrashes && RE_NATIVE_CRASH.test(line)) {
      pushRule('TF-AND-303', 'HIGH', lineNo, `Native crash / tombstone indicator at logcat line ${lineNo}: ${snippet}`, { line: snippet });
    }

    if (cfg.checkAnr) {
      const anrMatch = line.match(RE_ANR);
      if (anrMatch) {
        pushRule('TF-AND-304', 'HIGH', lineNo, `ANR detected for "${anrMatch[1]}" at logcat line ${lineNo}: ${snippet}`, { process: anrMatch[1], line: snippet });
      }
    }

    if (cfg.checkFatalExceptions && RE_FATAL_EXCEPTION.test(line)) {
      pushRule('TF-AND-305', 'HIGH', lineNo, `Uncaught fatal exception at logcat line ${lineNo}: ${snippet}`, { line: snippet });
    }

    if (cfg.checkFrameSkips) {
      const skipMatch = line.match(RE_SKIPPED_FRAMES);
      if (skipMatch) {
        const skipped = Number.parseInt(skipMatch[1], 10);
        if (skipped > maxSkippedObserved) maxSkippedObserved = skipped;
        if (skipped > cfg.maxSkippedFrames) {
          pushRule(
            'TF-AND-306',
            'MEDIUM',
            lineNo,
            `Main-thread jank: skipped ${skipped} frames (threshold ${cfg.maxSkippedFrames}) at logcat line ${lineNo}.`,
            { skippedFrames: skipped, maxSkippedFrames: cfg.maxSkippedFrames, line: snippet },
          );
        }
      }
    }

    for (const wp of cfg.warnPatterns) {
      if (wp.regex.test(line)) {
        pushRule('TF-AND-307', 'LOW', lineNo, `Logcat warning pattern "${wp.id}" matched at line ${lineNo}: ${snippet}`, { patternId: wp.id, line: snippet });
      }
    }
  }

  return {
    status: findings.length === 0 ? 'passed' : 'failed',
    linesScanned: lines.length,
    maxSkippedFramesThreshold: cfg.maxSkippedFrames,
    maxSkippedFramesObserved: maxSkippedObserved,
    findingCount: findings.length,
    findings,
  };
}

// ============================================================================
// Verification Orchestrator
// ============================================================================

export function verifyAndroidContract({
  contract,
  dumpXml,
  logcatText,
  traceCalls = null,
  traceFormat = null,
  failOn = 'low',
  metadata = {},
}) {
  const normalizedFailOn = String(failOn ?? 'low').toLowerCase();
  if (!['high', 'medium', 'low'].includes(normalizedFailOn)) {
    throw new TraceFreezeAndroidInputError(`Invalid --fail-on value "${failOn}"; expected high, medium, or low.`, 'E_USAGE');
  }
  const thresholdRank = SEVERITY_RANK[normalizedFailOn.toUpperCase()];

  const validatedContract = validateContractV5(contract);
  const parsedXml = parseUiAutomatorXml(dumpXml, 'dump');
  const xmlResult = evaluateAndroidSemantics(parsedXml, validatedContract);
  const geometryResult = evaluateAndroidGeometry(parsedXml, validatedContract, xmlResult.matchedNodeIndices);
  const logcatResult = evaluateAndroidLogcat(logcatText, validatedContract.logcat);

  let mcpResult = {
    status: 'skipped',
    totalCalls: 0,
    observedSequence: [],
    findingCount: 0,
    findings: [],
  };
  if (validatedContract.mcpTrace) {
    mcpResult = checkMcpTraceContract(traceCalls ?? [], validatedContract.mcpTrace);
  } else if (traceCalls && traceCalls.length > 0) {
    mcpResult = {
      status: 'passed',
      totalCalls: traceCalls.length,
      observedSequence: traceCalls.map((c) => c.tool),
      findingCount: 0,
      findings: [],
    };
  }

  const allFindings = [
    ...xmlResult.findings,
    ...geometryResult.findings,
    ...logcatResult.findings,
    ...mcpResult.findings,
  ];
  const failingFindings = allFindings.filter((f) => (SEVERITY_RANK[f.severity] ?? 3) >= thresholdRank);
  const advisoryFindings = allFindings.filter((f) => (SEVERITY_RANK[f.severity] ?? 3) < thresholdRank);
  const passed = failingFindings.length === 0;

  const steps = [
    {
      name: 'TF-AND-1xx Accessibility XML Semantic Gate',
      status: xmlResult.status,
      summary: xmlResult.status === 'passed'
        ? `Matched ${xmlResult.matchedCount}/${xmlResult.requiredCount} required nodes across ${xmlResult.totalNodes} XML nodes with 0 semantic regressions.`
        : `Detected ${xmlResult.findingCount} accessibility/semantic finding(s) across ${xmlResult.totalNodes} XML nodes.`,
    },
    {
      name: 'TF-AND-2xx Edge-to-Edge, IME & 48dp Geometry Gate',
      status: geometryResult.status,
      summary: geometryResult.status === 'passed'
        ? `Verified ${geometryResult.controlsChecked} interactive controls inside ${geometryResult.viewport.width}×${geometryResult.viewport.height} @ ${geometryResult.densityDpi}dpi (min ${geometryResult.minTouchTargetDp}dp).`
        : `Detected ${geometryResult.findingCount} geometry/occlusion/touch-target finding(s) across ${geometryResult.controlsChecked} controls.`,
    },
    {
      name: 'TF-AND-3xx JNI / 16KB / ANR Logcat Gate',
      status: logcatResult.status,
      summary: logcatResult.status === 'passed'
        ? `Scanned ${logcatResult.linesScanned} logcat line(s); 0 linker/16KB/crash/ANR/jank faults (max skipped ${logcatResult.maxSkippedFramesObserved}/${logcatResult.maxSkippedFramesThreshold}).`
        : `Detected ${logcatResult.findingCount} logcat fault(s) across ${logcatResult.linesScanned} line(s).`,
    },
    {
      name: 'MCP-VCR Tool-Call Trace Alignment',
      status: mcpResult.status,
      summary: mcpResult.status === 'skipped'
        ? 'No MCP trace rules configured in contract.'
        : (mcpResult.status === 'passed'
          ? `Verified ${mcpResult.totalCalls} MCP tool call(s) (${traceFormat ?? 'trace'}) with 0 violations.`
          : `Detected ${mcpResult.findingCount} MCP trace violation(s) across ${mcpResult.totalCalls} call(s).`),
    },
  ];

  // Remove internal index helper from report payload
  const { matchedNodeIndices: _ignored, ...publicXml } = xmlResult;

  const rawReport = {
    schemaVersion: 5,
    contractVersion: CONTRACT_V5_VERSION,
    tool: 'TraceFreeze Mobile',
    version: TRACEFREEZE_ANDROID_VERSION,
    contractName: validatedContract.name,
    description: validatedContract.description,
    platform: validatedContract.platform,
    mode: 'TraceFreeze Mobile v5 offline verify',
    startedAt: metadata.startedAt ?? new Date().toISOString(),
    verdict: passed ? 'PASS' : 'FAIL',
    status: passed ? 'passed' : 'failed',
    exitCode: passed ? 0 : 1,
    failOn: normalizedFailOn,
    modelCalls: 0,
    llmTokensUsed: 0,
    externalNetworkCalls: 0,
    android: 'offline uiautomator XML + logcat verification (no live device executed)',
    inputs: {
      contract: metadata.contractPath ?? '<inline>',
      dump: metadata.dumpPath ?? '<inline>',
      logcat: metadata.logcatPath ?? '<inline>',
      trace: metadata.tracePath ?? (traceFormat ? `<${traceFormat}>` : 'none'),
      traceFormat: traceFormat ?? 'none',
    },
    findingCount: allFindings.length,
    failingFindingCount: failingFindings.length,
    advisoryFindingCount: advisoryFindings.length,
    gates: {
      xml: publicXml,
      geometry: geometryResult,
      logcat: logcatResult,
      mcp: mcpResult,
    },
    steps,
    findings: failingFindings,
    advisoryFindings,
    allFindings,
  };

  const { value: redactedReport, count: redactionsApplied } = redactValue(rawReport);
  redactedReport.redactionsApplied = redactionsApplied;
  return redactedReport;
}

// ============================================================================
// Reporting: Markdown, Zero-Script CSP-Hardened HTML w/ Inline SVG, Terminal
// ============================================================================

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
})[char]);

function renderGeometrySvg(geom) {
  const vpW = Math.max(1, Number(geom?.viewport?.width ?? 1080));
  const vpH = Math.max(1, Number(geom?.viewport?.height ?? 2400));
  const svgW = 300;
  const scale = svgW / vpW;
  const svgH = Math.round(vpH * scale);
  const pad = 16;

  const rects = [];
  // Viewport background
  rects.push(`<rect x="0" y="0" width="${svgW}" height="${svgH}" rx="12" fill="#f7faf9" stroke="#142b3b" stroke-width="2" />`);

  // Safe area insets
  for (const inset of geom?.safeAreaRects ?? []) {
    const x = roundMetric(inset.x * scale, 1);
    const y = roundMetric(inset.y * scale, 1);
    const w = roundMetric(inset.width * scale, 1);
    const h = roundMetric(inset.height * scale, 1);
    rects.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#f59e0b" fill-opacity="0.24" stroke="#b45309" stroke-width="1" stroke-dasharray="4 2"><title>${escapeHtml(inset.id)}</title></rect>`);
    if (h >= 12 && w >= 60) {
      rects.push(`<text x="${roundMetric(x + w / 2, 1)}" y="${roundMetric(y + h / 2 + 4, 1)}" text-anchor="middle" font-size="9" font-family="ui-monospace,monospace" fill="#78350f">${escapeHtml(inset.edge === 'top' ? 'STATUS BAR' : (inset.edge === 'bottom' ? 'NAV BAR' : 'INSET'))}</text>`);
    }
  }

  // IME soft keyboard
  if (geom?.imeBounds) {
    const ime = geom.imeBounds;
    const x = roundMetric(ime.x * scale, 1);
    const y = roundMetric(ime.y * scale, 1);
    const w = roundMetric(ime.width * scale, 1);
    const h = roundMetric(ime.height * scale, 1);
    rects.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#6366f1" fill-opacity="0.16" stroke="#4338ca" stroke-width="1.5" stroke-dasharray="6 3"><title>IME Soft Keyboard (${escapeHtml(ime.x)},${escapeHtml(ime.y)} ${escapeHtml(ime.width)}x${escapeHtml(ime.height)})</title></rect>`);
    if (h >= 24) {
      rects.push(`<text x="${roundMetric(x + w / 2, 1)}" y="${roundMetric(y + 20, 1)}" text-anchor="middle" font-size="10" font-weight="700" font-family="ui-monospace,monospace" fill="#312e81">IME KEYBOARD</text>`);
    }
  }

  // Contract overlays
  for (const ov of geom?.overlays ?? []) {
    const x = roundMetric(ov.rect.x * scale, 1);
    const y = roundMetric(ov.rect.y * scale, 1);
    const w = roundMetric(ov.rect.width * scale, 1);
    const h = roundMetric(ov.rect.height * scale, 1);
    rects.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#0284c7" fill-opacity="0.18" stroke="#0369a1" stroke-width="1.2"><title>Overlay: ${escapeHtml(ov.id)}</title></rect>`);
  }

  // Control bounding boxes
  for (const ctrl of geom?.controls ?? []) {
    if (!ctrl.bbox || ctrl.bbox.collapsed) continue;
    const x = roundMetric(ctrl.bbox.x * scale, 1);
    const y = roundMetric(ctrl.bbox.y * scale, 1);
    const w = roundMetric(ctrl.bbox.width * scale, 1);
    const h = roundMetric(ctrl.bbox.height * scale, 1);
    const stroke = ctrl.status === 'failed' ? '#9d2331' : (ctrl.status === 'warning' ? '#b45309' : '#0a5943');
    const fill = ctrl.status === 'failed' ? '#ef4444' : (ctrl.status === 'warning' ? '#f59e0b' : '#10b981');
    const shortName = String(ctrl.target ?? '').split(':id/').pop().slice(0, 22);
    rects.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}" fill-opacity="0.22" stroke="${stroke}" stroke-width="1.8"><title>${escapeHtml(ctrl.target)} (${escapeHtml(ctrl.widthDp)}x${escapeHtml(ctrl.heightDp)}dp, status=${escapeHtml(ctrl.status)})</title></rect>`);
    if (w >= 48 && h >= 14) {
      rects.push(`<text x="${roundMetric(x + 4, 1)}" y="${roundMetric(y + Math.min(h - 3, 12), 1)}" font-size="8.5" font-family="ui-monospace,monospace" fill="#17232f">${escapeHtml(shortName)}</text>`);
    }
  }

  // Exact intersection overlap highlights
  for (const ov of geom?.visualOverlaps ?? []) {
    const x = roundMetric(ov.x * scale, 1);
    const y = roundMetric(ov.y * scale, 1);
    const w = Math.max(1, roundMetric(ov.width * scale, 1));
    const h = Math.max(1, roundMetric(ov.height * scale, 1));
    rects.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#dc2626" fill-opacity="0.45" stroke="#7f1d1d" stroke-width="1.2"><title>Overlap: ${escapeHtml(ov.target)} covered by ${escapeHtml(ov.occluderId)}</title></rect>`);
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-pad} ${-pad} ${svgW + pad * 2} ${svgH + pad * 2}" width="${svgW + pad * 2}" height="${svgH + pad * 2}" role="img" aria-label="Android viewport geometry overlay diagram (${escapeHtml(vpW)}x${escapeHtml(vpH)})">
  <title>TraceFreeze Mobile geometry overlay (${escapeHtml(vpW)}x${escapeHtml(vpH)})</title>
  ${rects.join('\n  ')}
</svg>`;
}

export function renderAndroidMarkdownReport(report) {
  const { value: safe } = redactValue(report);
  const lines = [
    `# TraceFreeze Mobile v${safe.contractVersion} Report — ${safe.verdict}`,
    '',
    `- **Contract:** \`${safe.contractName}\``,
    `- **Verdict:** **${safe.verdict}** (exit \`${safe.exitCode}\`, \`--fail-on ${safe.failOn}\`)`,
    `- **Timestamp:** ${safe.startedAt}`,
    `- **OfflineGuarantee:** \`modelCalls=${safe.modelCalls}\`, \`llmTokensUsed=${safe.llmTokensUsed}\`, \`externalNetworkCalls=${safe.externalNetworkCalls}\``,
    `- **Redactions applied:** ${safe.redactionsApplied ?? 0}`,
    `- **Scope:** ${safe.android}`,
    '',
    '## Gate Summary',
    '',
    '| Gate | Status | Summary |',
    '| --- | --- | --- |',
  ];
  for (const step of safe.steps ?? []) {
    lines.push(`| ${step.name} | \`${step.status.toUpperCase()}\` | ${String(step.summary).replace(/\|/g, '\\|')} |`);
  }
  lines.push('', `## Findings (${safe.findingCount ?? 0})`, '');
  if ((safe.allFindings ?? []).length === 0) {
    lines.push('No regressions detected across Accessibility XML, Geometry/Insets/IME, Logcat, or MCP-VCR Trace gates.');
  } else {
    lines.push('| Code | Severity | Gate | Target | Message |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const f of safe.allFindings) {
      lines.push(`| \`${f.code}\` | \`${f.severity}\` | \`${f.gate}\` | \`${String(f.target ?? f.tool ?? '—').replace(/\|/g, '\\|')}\` | ${String(f.message).replace(/\|/g, '\\|')} |`);
    }
  }
  lines.push('', '## Geometry & Touch Targets', '');
  lines.push(`Viewport: \`${safe.gates?.geometry?.viewport?.width ?? 0}×${safe.gates?.geometry?.viewport?.height ?? 0}\` @ \`${safe.gates?.geometry?.densityDpi ?? 0}dpi\` (density \`${safe.gates?.geometry?.density ?? 0}\`, min \`${safe.gates?.geometry?.minTouchTargetDp ?? 48}dp\`)`, '');
  lines.push('| Control | Size (dp) | Max Occlusion | Max IoU | Status |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const ctrl of safe.gates?.geometry?.controls ?? []) {
    lines.push(`| \`${String(ctrl.target).replace(/\|/g, '\\|')}\` | ${ctrl.widthDp}×${ctrl.heightDp}dp | ${(Number(ctrl.maxOcclusionRatio ?? 0) * 100).toFixed(1)}% | ${(Number(ctrl.maxIou ?? 0) * 100).toFixed(1)}% | \`${ctrl.status}\` |`);
  }
  lines.push('');
  return lines.join('\n');
}

export function renderAndroidHtmlReport(report) {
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
      <td><code>${escapeHtml(f.gate)}</code></td>
      <td><code>${escapeHtml(f.target ?? f.tool ?? '—')}</code></td>
      <td>${escapeHtml(f.message)}</td>
    </tr>`).join('');

  const geomRows = (safe.gates?.geometry?.controls ?? []).map((ctrl) => {
    const box = ctrl.bbox
      ? `[${ctrl.bbox.x1},${ctrl.bbox.y1}][${ctrl.bbox.x2},${ctrl.bbox.y2}]`
      : 'missing';
    return `
      <tr>
        <td><code>${escapeHtml(ctrl.target)}</code></td>
        <td><code>${escapeHtml(box)}</code></td>
        <td><code>${escapeHtml(ctrl.widthDp)}×${escapeHtml(ctrl.heightDp)}dp</code></td>
        <td><code>${escapeHtml((Number(ctrl.maxOcclusionRatio ?? 0) * 100).toFixed(1))}%</code>${ctrl.worstOccluder ? `<small>${escapeHtml(ctrl.worstOccluder)}</small>` : ''}</td>
        <td><code>${escapeHtml((Number(ctrl.maxIou ?? 0) * 100).toFixed(1))}%</code></td>
        <td><span class="badge ${escapeHtml(ctrl.status)}">${escapeHtml(ctrl.status)}</span></td>
      </tr>`;
  }).join('');

  const mcpSeq = (safe.gates?.mcp?.observedSequence ?? []).length > 0
    ? safe.gates.mcp.observedSequence.map((t) => `<code>${escapeHtml(t)}</code>`).join(' &rarr; ')
    : '<span class="muted">No MCP tool calls supplied</span>';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TraceFreeze Mobile v${escapeHtml(safe.contractVersion)} — ${escapeHtml(safe.verdict)}</title>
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
  small,.muted{display:block;color:var(--muted);font-size:12px}
  code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.9em;overflow-wrap:anywhere}
  .panel{border:1px solid var(--line);background:#fff;padding:14px}
  .geom-layout{display:grid;grid-template-columns:340px 1fr;gap:20px;align-items:start}
  .legend{display:flex;flex-wrap:wrap;gap:10px 16px;margin-top:10px;font-size:12px;color:var(--muted)}
  .legend span{display:inline-flex;align-items:center;gap:6px}
  .sw{display:inline-block;width:12px;height:12px;border:1px solid #334155}
  .ok{color:#0a5943;font-weight:600}
  @media(max-width:860px){.geom-layout{grid-template-columns:1fr}}
  @media(max-width:680px){main{padding:16px}dl{grid-template-columns:repeat(2,minmax(0,1fr))}dl div{border-top:1px solid var(--line)}}
</style>
</head>
<body>
<header>
  <h1>TraceFreeze Mobile v${escapeHtml(safe.contractVersion)} — ${escapeHtml(safe.contractName)}</h1>
  <p>${escapeHtml(safe.startedAt)} · Zero-Appium · Zero-LLM · Offline XML + Logcat Gate · modelCalls: 0 · externalNetworkCalls: 0 · failOn: ${escapeHtml(safe.failOn)} · redactions: ${escapeHtml(safe.redactionsApplied ?? 0)}</p>
</header>
<main>
  <dl aria-label="Summary">
    <div><dt>Verdict</dt><dd><span class="badge ${badgeClass}">${escapeHtml(safe.verdict)}</span></dd></div>
    <div><dt>TF-AND-1xx XML</dt><dd>${escapeHtml(safe.gates?.xml?.findingCount ?? 0)}</dd></div>
    <div><dt>TF-AND-2xx Geometry</dt><dd>${escapeHtml(safe.gates?.geometry?.findingCount ?? 0)}</dd></div>
    <div><dt>TF-AND-3xx Logcat</dt><dd>${escapeHtml(safe.gates?.logcat?.findingCount ?? 0)}</dd></div>
  </dl>

  <section>
    <h2>Gate Checks</h2>
    <ul>${stepItems}</ul>
  </section>

  <section>
    <h2>Findings (${escapeHtml(safe.findingCount ?? 0)})</h2>
    ${findingRows
      ? `<div class="scroll"><table><thead><tr><th>Code</th><th>Severity</th><th>Gate</th><th>Target</th><th>Message</th></tr></thead><tbody>${findingRows}</tbody></table></div>`
      : '<div class="panel ok">No regressions detected across Accessibility XML, Edge-to-Edge/IME Geometry, Logcat, or MCP-VCR Trace gates.</div>'}
  </section>

  <section>
    <h2>2D Edge-to-Edge, IME &amp; Touch-Target Overlay (${escapeHtml(safe.gates?.geometry?.viewport?.width ?? 0)}×${escapeHtml(safe.gates?.geometry?.viewport?.height ?? 0)} @ ${escapeHtml(safe.gates?.geometry?.densityDpi ?? 0)}dpi)</h2>
    <div class="geom-layout">
      <div class="panel">
        ${renderGeometrySvg(safe.gates?.geometry)}
        <div class="legend">
          <span><i class="sw" style="background:rgba(245,158,11,.28);border-color:#b45309"></i>Safe Area Inset</span>
          <span><i class="sw" style="background:rgba(99,102,241,.22);border-color:#4338ca"></i>IME Keyboard</span>
          <span><i class="sw" style="background:rgba(16,185,129,.25);border-color:#0a5943"></i>Pass</span>
          <span><i class="sw" style="background:rgba(245,158,11,.28);border-color:#b45309"></i>&lt;48dp</span>
          <span><i class="sw" style="background:rgba(220,38,38,.48);border-color:#7f1d1d"></i>Occluded Overlap</span>
        </div>
      </div>
      <div class="scroll">
        <table>
          <thead><tr><th>Control</th><th>Bounds (px)</th><th>Size (dp)</th><th>Max Occlusion</th><th>Max IoU</th><th>Status</th></tr></thead>
          <tbody>${geomRows}</tbody>
        </table>
      </div>
    </div>
  </section>

  <section>
    <h2>MCP-VCR Observed Tool Sequence (${escapeHtml(safe.inputs?.traceFormat ?? 'none')})</h2>
    <div class="panel">${mcpSeq}</div>
  </section>
</main>
</body>
</html>
`;
}

export function formatAndroidTerminalSummary(report, outputDir = null) {
  const lines = [
    `[TraceFreeze Mobile v5] ${report.verdict} — ${report.contractName} (findings=${report.failingFindingCount}/${report.findingCount}, failOn=${report.failOn}, modelCalls=0, llmTokens=0, redactions=${report.redactionsApplied ?? 0})`,
  ];
  for (const step of report.steps) {
    lines.push(`${step.status.toUpperCase().padEnd(7)} ${step.name} - ${step.summary}`);
  }
  for (const f of report.allFindings) {
    const tag = report.advisoryFindings.some((a) => a.code === f.code && a.target === f.target && a.message === f.message)
      ? ' (advisory)'
      : '';
    lines.push(`  - [${f.code}] [${f.severity}] ${f.message}${tag}`);
  }
  if (outputDir) {
    lines.push(`Report: ${redactText(join(outputDir, 'report.html')).text}`);
  }
  return lines.join('\n');
}

// ============================================================================
// CLI Entrypoint
// ============================================================================

export const ANDROID_USAGE =
  'node workflow/tracefreeze-android.mjs verify --contract <json> --dump <window_dump.xml> --logcat <logcat.txt> [--trace <mcp-vcr.jsonl>] [--output <new-dir>] [--format text|json] [--fail-on high|medium|low] [--max-file-bytes N]';

export function runTraceFreezeAndroidCli(argv, io = { stdout: (s) => console.log(s), stderr: (s) => console.error(s) }) {
  if (argv.includes('--version')) {
    io.stdout(`tracefreeze-android ${TRACEFREEZE_ANDROID_VERSION}`);
    return 0;
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    io.stdout(`Usage: ${ANDROID_USAGE}`);
    return 0;
  }

  const subcommand = argv[0];
  if (subcommand !== 'verify') {
    io.stderr(`E_USAGE: Expected subcommand "verify".\nUsage: ${ANDROID_USAGE}`);
    return 2;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: {
        contract: { type: 'string' },
        dump: { type: 'string' },
        logcat: { type: 'string' },
        trace: { type: 'string' },
        output: { type: 'string' },
        format: { type: 'string', default: 'text' },
        'fail-on': { type: 'string', default: 'low' },
        'max-file-bytes': { type: 'string' },
        version: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    io.stderr(`E_USAGE: ${redactText(error.message).text}\nUsage: ${ANDROID_USAGE}`);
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

  if (!['text', 'json'].includes(format)) {
    io.stderr(`E_USAGE: Invalid --format "${redactText(format).text}"; expected text or json.`);
    return 2;
  }
  if (!['high', 'medium', 'low'].includes(failOn)) {
    return emitUnable('E_USAGE', `Invalid --fail-on "${failOn}"; expected high, medium, or low.`);
  }
  if (parsed.positionals.length > 0 || !parsed.values.contract || !parsed.values.dump || !parsed.values.logcat) {
    return emitUnable('E_USAGE', `Missing required --contract, --dump, or --logcat argument.\nUsage: ${ANDROID_USAGE}`);
  }

  let maxFileBytes = DEFAULT_MAX_FILE_BYTES;
  if (parsed.values['max-file-bytes'] !== undefined) {
    if (!/^\d+$/.test(parsed.values['max-file-bytes'])) {
      return emitUnable('E_USAGE', `--max-file-bytes must be a positive integer, got "${parsed.values['max-file-bytes']}".`);
    }
    maxFileBytes = Number.parseInt(parsed.values['max-file-bytes'], 10);
    if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) {
      return emitUnable('E_USAGE', `--max-file-bytes must be > 0.`);
    }
  }

  let outputDir = null;
  if (parsed.values.output !== undefined) {
    try {
      outputDir = assertNoSymlinkPath(parsed.values.output, 'output', { mustExist: false, expectFile: false });
      let exists = false;
      try {
        lstatSync(outputDir);
        exists = true;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      if (exists) {
        return emitUnable('E_OUTPUT_EXISTS', `Output directory already exists (create-only): ${parsed.values.output}`);
      }
    } catch (error) {
      if (error instanceof TraceFreezeAndroidInputError) {
        return emitUnable(error.code, error.message);
      }
      return emitUnable('E_OUTPUT_INVALID', error.message);
    }
  }

  try {
    const { data: contract } = parseJsonSafe(parsed.values.contract, 'contract', maxFileBytes);
    const { text: dumpXml } = readSafeUtf8File(parsed.values.dump, 'dump', maxFileBytes);
    const { text: logcatText } = readSafeUtf8File(parsed.values.logcat, 'logcat', maxFileBytes);

    let traceCalls = null;
    let traceFormat = null;
    if (parsed.values.trace !== undefined) {
      const { text: traceText } = readSafeUtf8File(parsed.values.trace, 'trace', maxFileBytes);
      const parsedTrace = parseMcpTrace(traceText, 'trace');
      traceCalls = parsedTrace.calls;
      traceFormat = parsedTrace.format;
    }

    const report = verifyAndroidContract({
      contract,
      dumpXml,
      logcatText,
      traceCalls,
      traceFormat,
      failOn,
      metadata: {
        contractPath: parsed.values.contract,
        dumpPath: parsed.values.dump,
        logcatPath: parsed.values.logcat,
        tracePath: parsed.values.trace ?? 'none',
      },
    });

    if (outputDir) {
      // Create-only atomic leaf mkdir (refuses existing directory even if empty)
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
      writeFileSync(join(outputDir, 'report.md'), renderAndroidMarkdownReport(report), { encoding: 'utf8', flag: 'wx' });
      writeFileSync(join(outputDir, 'report.html'), renderAndroidHtmlReport(report), { encoding: 'utf8', flag: 'wx' });
    }

    if (format === 'json') {
      io.stdout(JSON.stringify(report, null, 2));
    } else {
      io.stdout(formatAndroidTerminalSummary(report, parsed.values.output ?? null));
    }
    return report.verdict === 'PASS' ? 0 : 1;
  } catch (error) {
    if (error instanceof TraceFreezeAndroidInputError) {
      return emitUnable(error.code, error.message);
    }
    if (error?.name === 'TraceFreezeV4InputError') {
      return emitUnable(error.code ?? 'E_TRACE_INVALID', error.message);
    }
    return emitUnable('E_INTERNAL', error?.message ?? String(error));
  }
}

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  process.exitCode = runTraceFreezeAndroidCli(process.argv.slice(2));
}
