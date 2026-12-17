import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const CONTRACT_V4_VERSION = 4;
export const USER_HOME_PLACEHOLDER = '<USER_HOME>';
export const REDACTED_SECRET_PLACEHOLDER = '<REDACTED_SECRET>';

export class TraceFreezeV4InputError extends Error {
  constructor(message, code = 'E_INPUT') {
    super(message);
    this.name = 'TraceFreezeV4InputError';
    this.code = code;
  }
}

const HOST_PATH_PATTERNS = [
  /[A-Za-z]:\\\\Users\\\\[^\\/\s"'`<>|{}\[\],;]+/gi,
  /[A-Za-z]:\\Users\\[^\\/\s"'`<>|{}\[\],;]+/gi,
  /[A-Za-z]:\/Users\/[^\\/\s"'`<>|{}\[\],;]+/gi,
  /\/Users\/[^\\/\s"'`<>|{}\[\],;]+/g,
  /\/home\/[^\\/\s"'`<>|{}\[\],;]+/g,
];

const SECRET_PATTERNS = [
  /\bgithub_pat_[A-Za-z0-9_]{4,}\b/g,
  /\bgh[pous]_[A-Za-z0-9_]{4,}\b/g,
  /\bsk-[A-Za-z0-9_-]{6,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{8,}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{6,}\b/g,
  /\bglpat-[0-9A-Za-z_-]{6,}\b/g,
];

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const CONTRACT_ALLOWED_KEYS = new Set([
  'version', 'name', 'description', 'viewport', 'a11y', 'geometry',
  'baseline', 'candidate', 'mcpTrace', 'trace',
]);
const A11Y_CONFIG_KEYS = new Set([
  'ignoreDynamicIds', 'checkDisabled', 'checkHidden', 'checkRequired',
  'checkChecked', 'checkPressed', 'allowExtraControls',
]);
const GEOM_CONFIG_KEYS = new Set([
  'minWidth', 'minHeight', 'maxOcclusionRatio', 'requireBoundingBox',
]);
const MCP_CONFIG_KEYS = new Set([
  'requiredTools', 'orderedSequence', 'before', 'forbiddenTools', 'allowErrorResponses',
]);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function assertSafeKeys(obj, label, allowedKeys = null) {
  if (!isPlainObject(obj)) throw new TraceFreezeV4InputError(`${label} must be a JSON object.`);
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new TraceFreezeV4InputError(`${label} contains forbidden key "${key}".`);
    }
    if (allowedKeys && !allowedKeys.has(key)) {
      throw new TraceFreezeV4InputError(`${label} contains unsupported field "${key}".`);
    }
  }
}

export function redactText(text) {
  if (typeof text !== 'string' || !text) return { text: String(text ?? ''), count: 0 };
  let count = 0;
  let result = text;
  for (const pattern of HOST_PATH_PATTERNS) {
    result = result.replace(pattern, () => {
      count += 1;
      return USER_HOME_PLACEHOLDER;
    });
  }
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, () => {
      count += 1;
      return REDACTED_SECRET_PLACEHOLDER;
    });
  }
  return { text: result, count };
}

export function redactValue(value) {
  if (typeof value === 'string') {
    const { text, count } = redactText(value);
    return { value: text, count };
  }
  if (Array.isArray(value)) {
    let total = 0;
    const out = [];
    for (const item of value) {
      const redacted = redactValue(item);
      out.push(redacted.value);
      total += redacted.count;
    }
    return { value: out, count: total };
  }
  if (isPlainObject(value)) {
    let total = 0;
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const redactedKey = redactText(key);
      const redactedItem = redactValue(item);
      out[redactedKey.text] = redactedItem.value;
      total += redactedKey.count + redactedItem.count;
    }
    return { value: out, count: total };
  }
  return { value, count: 0 };
}

function roundMetric(value, decimals = 4) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function decodeUtf8File(filePath, label) {
  let raw;
  try {
    raw = readFileSync(filePath);
  } catch (error) {
    throw new TraceFreezeV4InputError(`Could not read ${label} file "${redactText(filePath).text}": ${error.code ?? error.message}`);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    throw new TraceFreezeV4InputError(`${label} file "${redactText(filePath).text}" is not valid UTF-8.`);
  }
}

function parseJsonFile(filePath, label) {
  const text = decodeUtf8File(filePath, label);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new TraceFreezeV4InputError(`${label} file "${redactText(filePath).text}" is not valid JSON: ${error.message}`);
  }
}

function validateViewport(viewport, label) {
  assertSafeKeys(viewport, label, new Set(['width', 'height']));
  if (typeof viewport.width !== 'number' || !Number.isFinite(viewport.width) || viewport.width <= 0) {
    throw new TraceFreezeV4InputError(`${label}.width must be a finite positive number.`);
  }
  if (typeof viewport.height !== 'number' || !Number.isFinite(viewport.height) || viewport.height <= 0) {
    throw new TraceFreezeV4InputError(`${label}.height must be a finite positive number.`);
  }
  return { width: viewport.width, height: viewport.height };
}

function extractBbox(item, label, defaultZIndex = 0, required = false) {
  const source = item.bbox !== undefined ? item.bbox : (
    item.x !== undefined || item.y !== undefined || item.width !== undefined || item.height !== undefined
      ? item
      : null
  );
  if (source === null) {
    if (required) throw new TraceFreezeV4InputError(`${label} is missing a bounding box (x, y, width, height).`);
    return null;
  }
  if (!isPlainObject(source)) {
    throw new TraceFreezeV4InputError(`${label}.bbox must be an object.`);
  }
  for (const field of ['x', 'y', 'width', 'height']) {
    if (typeof source[field] !== 'number' || !Number.isFinite(source[field])) {
      throw new TraceFreezeV4InputError(`${label}.${field} must be a finite number.`);
    }
  }
  const rawZ = source.zIndex !== undefined ? source.zIndex : item.zIndex;
  const zIndex = rawZ === undefined ? defaultZIndex : rawZ;
  if (typeof zIndex !== 'number' || !Number.isFinite(zIndex)) {
    throw new TraceFreezeV4InputError(`${label}.zIndex must be a finite number.`);
  }
  return {
    x: source.x,
    y: source.y,
    width: source.width,
    height: source.height,
    zIndex,
  };
}

function validateTriState(value, label) {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean' || value === 'mixed') return value;
  throw new TraceFreezeV4InputError(`${label} must be a boolean or "mixed".`);
}

function validateBoolOptional(value, label) {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  throw new TraceFreezeV4InputError(`${label} must be a boolean.`);
}

export function validateV4Snapshot(snapshot, label, fallbackViewport = null) {
  assertSafeKeys(snapshot, label);
  const viewport = snapshot.viewport !== undefined
    ? validateViewport(snapshot.viewport, `${label}.viewport`)
    : fallbackViewport;
  if (!viewport) {
    throw new TraceFreezeV4InputError(`${label} requires a viewport ({ width, height }) or contract.viewport.`);
  }

  const rawNodes = snapshot.nodes ?? snapshot.controls;
  if (!Array.isArray(rawNodes)) {
    throw new TraceFreezeV4InputError(`${label}.nodes (or ${label}.controls) must be an array.`);
  }
  const nodes = rawNodes.map((node, idx) => {
    const nodeLabel = `${label}.nodes[${idx}]`;
    assertSafeKeys(node, nodeLabel);
    const testId = node.testId !== undefined ? node.testId : undefined;
    const id = node.id !== undefined ? node.id : undefined;
    if (testId !== undefined && (typeof testId !== 'string' || !testId.trim())) {
      throw new TraceFreezeV4InputError(`${nodeLabel}.testId must be a non-empty string.`);
    }
    if (id !== undefined && (typeof id !== 'string' || !id.trim())) {
      throw new TraceFreezeV4InputError(`${nodeLabel}.id must be a non-empty string.`);
    }
    if (!testId && !id) {
      throw new TraceFreezeV4InputError(`${nodeLabel} must specify at least one of "testId" or "id".`);
    }
    if (typeof node.role !== 'string' || !node.role.trim()) {
      throw new TraceFreezeV4InputError(`${nodeLabel}.role must be a non-empty string.`);
    }
    if (typeof node.name !== 'string') {
      throw new TraceFreezeV4InputError(`${nodeLabel}.name must be a string.`);
    }
    const disabled = validateBoolOptional(node.disabled, `${nodeLabel}.disabled`) ?? false;
    const hidden = validateBoolOptional(node.hidden, `${nodeLabel}.hidden`) ?? false;
    const required = validateBoolOptional(node.required, `${nodeLabel}.required`);
    const checked = validateTriState(node.checked, `${nodeLabel}.checked`);
    const pressed = validateTriState(node.pressed, `${nodeLabel}.pressed`);
    const pointerEvents = node.pointerEvents !== undefined ? String(node.pointerEvents) : 'auto';
    const bbox = extractBbox(node, nodeLabel, 0, false);

    return {
      testId: testId?.trim(),
      id: id?.trim(),
      role: node.role.trim(),
      name: node.name,
      disabled,
      hidden,
      ...(required !== undefined ? { required } : {}),
      ...(checked !== undefined ? { checked } : {}),
      ...(pressed !== undefined ? { pressed } : {}),
      pointerEvents,
      bbox,
    };
  });

  const rawOverlays = snapshot.overlays ?? [];
  if (!Array.isArray(rawOverlays)) {
    throw new TraceFreezeV4InputError(`${label}.overlays must be an array.`);
  }
  const overlays = rawOverlays.map((overlay, idx) => {
    const overlayLabel = `${label}.overlays[${idx}]`;
    assertSafeKeys(overlay, overlayLabel);
    const overlayId = String(overlay.testId ?? overlay.id ?? overlay.name ?? `overlay-${idx}`).trim();
    const hidden = validateBoolOptional(overlay.hidden, `${overlayLabel}.hidden`) ?? false;
    const pointerEvents = overlay.pointerEvents !== undefined ? String(overlay.pointerEvents) : 'auto';
    const bbox = extractBbox(overlay, overlayLabel, 1, true);
    return {
      id: overlayId || `overlay-${idx}`,
      role: typeof overlay.role === 'string' ? overlay.role.trim() : 'overlay',
      name: typeof overlay.name === 'string' ? overlay.name : overlayId,
      hidden,
      pointerEvents,
      bbox,
    };
  });

  return {
    viewport,
    nodes,
    overlays,
    inlineTrace: snapshot.mcpTrace ?? snapshot.trace ?? null,
  };
}

function validateStringList(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.trim().length > 0)) {
    throw new TraceFreezeV4InputError(`${label} must be an array of non-empty strings.`);
  }
  return value.map((item) => item.trim());
}

export function validateV4Contract(rawContract) {
  assertSafeKeys(rawContract, 'Contract', CONTRACT_ALLOWED_KEYS);
  if (rawContract.version !== CONTRACT_V4_VERSION) {
    throw new TraceFreezeV4InputError(
      `Unsupported TraceFreeze v4 contract version: expected ${CONTRACT_V4_VERSION}, got ${JSON.stringify(rawContract.version)}.`,
    );
  }
  const name = typeof rawContract.name === 'string' && rawContract.name.trim()
    ? rawContract.name.trim()
    : 'tracefreeze-v4-contract';
  const description = typeof rawContract.description === 'string' ? rawContract.description.trim() : '';

  const viewport = rawContract.viewport !== undefined
    ? validateViewport(rawContract.viewport, 'contract.viewport')
    : null;

  const rawA11y = rawContract.a11y ?? {};
  assertSafeKeys(rawA11y, 'contract.a11y', A11Y_CONFIG_KEYS);
  const a11y = {
    ignoreDynamicIds: validateBoolOptional(rawA11y.ignoreDynamicIds, 'contract.a11y.ignoreDynamicIds') ?? true,
    checkDisabled: validateBoolOptional(rawA11y.checkDisabled, 'contract.a11y.checkDisabled') ?? true,
    checkHidden: validateBoolOptional(rawA11y.checkHidden, 'contract.a11y.checkHidden') ?? true,
    checkRequired: validateBoolOptional(rawA11y.checkRequired, 'contract.a11y.checkRequired') ?? true,
    checkChecked: validateBoolOptional(rawA11y.checkChecked, 'contract.a11y.checkChecked') ?? true,
    checkPressed: validateBoolOptional(rawA11y.checkPressed, 'contract.a11y.checkPressed') ?? true,
    allowExtraControls: validateBoolOptional(rawA11y.allowExtraControls, 'contract.a11y.allowExtraControls') ?? true,
  };

  const rawGeom = rawContract.geometry ?? {};
  assertSafeKeys(rawGeom, 'contract.geometry', GEOM_CONFIG_KEYS);
  const minWidth = rawGeom.minWidth === undefined ? 1 : rawGeom.minWidth;
  const minHeight = rawGeom.minHeight === undefined ? 1 : rawGeom.minHeight;
  const maxOcclusionRatio = rawGeom.maxOcclusionRatio === undefined ? 0.25 : rawGeom.maxOcclusionRatio;
  if (typeof minWidth !== 'number' || !Number.isFinite(minWidth) || minWidth < 0) {
    throw new TraceFreezeV4InputError('contract.geometry.minWidth must be a finite number >= 0.');
  }
  if (typeof minHeight !== 'number' || !Number.isFinite(minHeight) || minHeight < 0) {
    throw new TraceFreezeV4InputError('contract.geometry.minHeight must be a finite number >= 0.');
  }
  if (typeof maxOcclusionRatio !== 'number' || !Number.isFinite(maxOcclusionRatio) || maxOcclusionRatio <= 0 || maxOcclusionRatio > 1) {
    throw new TraceFreezeV4InputError('contract.geometry.maxOcclusionRatio must be a finite number in (0, 1].');
  }
  const geometry = {
    minWidth,
    minHeight,
    maxOcclusionRatio,
    requireBoundingBox: validateBoolOptional(rawGeom.requireBoundingBox, 'contract.geometry.requireBoundingBox') ?? true,
  };

  if (rawContract.baseline === undefined) {
    throw new TraceFreezeV4InputError('contract.baseline is required.');
  }
  const baseline = validateV4Snapshot(rawContract.baseline, 'contract.baseline', viewport);

  let mcpTrace = null;
  if (rawContract.mcpTrace !== undefined) {
    assertSafeKeys(rawContract.mcpTrace, 'contract.mcpTrace', MCP_CONFIG_KEYS);
    const rawBefore = rawContract.mcpTrace.before ?? [];
    if (!Array.isArray(rawBefore)) {
      throw new TraceFreezeV4InputError('contract.mcpTrace.before must be an array.');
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
      throw new TraceFreezeV4InputError(
        `contract.mcpTrace.before[${idx}] must be { before, after } or [before, after].`,
      );
    });
    mcpTrace = {
      requiredTools: validateStringList(rawContract.mcpTrace.requiredTools, 'contract.mcpTrace.requiredTools'),
      orderedSequence: validateStringList(rawContract.mcpTrace.orderedSequence, 'contract.mcpTrace.orderedSequence'),
      before,
      forbiddenTools: validateStringList(rawContract.mcpTrace.forbiddenTools, 'contract.mcpTrace.forbiddenTools'),
      allowErrorResponses: validateBoolOptional(rawContract.mcpTrace.allowErrorResponses, 'contract.mcpTrace.allowErrorResponses') ?? false,
    };
  }

  return {
    version: CONTRACT_V4_VERSION,
    name,
    description,
    viewport: viewport ?? baseline.viewport,
    a11y,
    geometry,
    baseline,
    candidate: rawContract.candidate ?? null,
    mcpTrace,
    inlineTrace: rawContract.trace ?? null,
  };
}

export function isDynamicId(id) {
  if (typeof id !== 'string' || !id) return false;
  if (/:r[0-9a-z]+:/i.test(id)) return true;
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(id)) return true;
  if (/^(?:mui|radix|headlessui|ember|react|ng|el|auto)[-_:]?[0-9a-z]{3,}$/i.test(id) && /\d/.test(id)) return true;
  if (/[-_]\d{3,}$/.test(id)) return true;
  const hexSuffix = id.match(/[-_]([0-9a-f]{6,})$/i);
  if (hexSuffix && /\d/.test(hexSuffix[1])) return true;
  return false;
}

function displayControlKey(node) {
  if (node.testId) return `${node.role}[${node.testId}]`;
  if (node.id && !isDynamicId(node.id)) return `${node.role}#${node.id}`;
  return `${node.role}("${node.name}")`;
}

export function diffA11yTree(baselineNodes, candidateNodes, options = {}) {
  const cfg = {
    ignoreDynamicIds: true,
    checkDisabled: true,
    checkHidden: true,
    checkRequired: true,
    checkChecked: true,
    checkPressed: true,
    allowExtraControls: true,
    ...options,
  };

  const matchedCandidateIndexes = new Set();
  const matchedBaselineIndexes = new Set();
  const pairs = [];

  // Pass 1: exact testId match (stable even when DOM id / CSS classes change)
  const candByTestId = new Map();
  candidateNodes.forEach((node, idx) => {
    if (node.testId && !candByTestId.has(node.testId)) candByTestId.set(node.testId, idx);
  });
  baselineNodes.forEach((base, baseIdx) => {
    if (base.testId && candByTestId.has(base.testId)) {
      const candIdx = candByTestId.get(base.testId);
      if (!matchedCandidateIndexes.has(candIdx)) {
        matchedBaselineIndexes.add(baseIdx);
        matchedCandidateIndexes.add(candIdx);
        pairs.push({ base, cand: candidateNodes[candIdx], matchStrategy: 'testId' });
      }
    }
  });

  // Pass 2: exact id match (static ids, or all ids when ignoreDynamicIds is false)
  const candById = new Map();
  candidateNodes.forEach((node, idx) => {
    if (!matchedCandidateIndexes.has(idx) && node.id && !candById.has(node.id)) {
      candById.set(node.id, idx);
    }
  });
  baselineNodes.forEach((base, baseIdx) => {
    if (matchedBaselineIndexes.has(baseIdx) || !base.id) return;
    if (cfg.ignoreDynamicIds && isDynamicId(base.id)) return;
    if (candById.has(base.id)) {
      const candIdx = candById.get(base.id);
      if (!matchedCandidateIndexes.has(candIdx)) {
        matchedBaselineIndexes.add(baseIdx);
        matchedCandidateIndexes.add(candIdx);
        pairs.push({ base, cand: candidateNodes[candIdx], matchStrategy: 'id' });
      }
    }
  });

  // Pass 3: dynamic ID fallback by unique (role, normalized name)
  if (cfg.ignoreDynamicIds) {
    const unmatchedCandBySig = new Map();
    candidateNodes.forEach((node, idx) => {
      if (matchedCandidateIndexes.has(idx)) return;
      const sig = `${node.role}\u0000${node.name.trim()}`;
      const list = unmatchedCandBySig.get(sig) ?? [];
      list.push(idx);
      unmatchedCandBySig.set(sig, list);
    });
    const unmatchedBaseCount = new Map();
    baselineNodes.forEach((base, idx) => {
      if (matchedBaselineIndexes.has(idx)) return;
      if (!base.id || !isDynamicId(base.id)) return;
      const sig = `${base.role}\u0000${base.name.trim()}`;
      unmatchedBaseCount.set(sig, (unmatchedBaseCount.get(sig) ?? 0) + 1);
    });

    baselineNodes.forEach((base, baseIdx) => {
      if (matchedBaselineIndexes.has(baseIdx)) return;
      if (!base.id || !isDynamicId(base.id)) return;
      const sig = `${base.role}\u0000${base.name.trim()}`;
      const candidates = unmatchedCandBySig.get(sig) ?? [];
      if (unmatchedBaseCount.get(sig) === 1 && candidates.length === 1) {
        const candIdx = candidates[0];
        if (!matchedCandidateIndexes.has(candIdx)) {
          matchedBaselineIndexes.add(baseIdx);
          matchedCandidateIndexes.add(candIdx);
          pairs.push({ base, cand: candidateNodes[candIdx], matchStrategy: 'role+name (dynamic-id ignored)' });
        }
      }
    });
  }

  const findings = [];
  const comparisons = [];

  for (const { base, cand, matchStrategy } of pairs) {
    const key = displayControlKey(base);
    const controlFindings = [];

    if (base.role !== cand.role) {
      controlFindings.push({
        gate: 'a11y',
        code: 'E_A11Y_ROLE_CHANGED',
        severity: 'HIGH',
        control: key,
        message: `Control ${key} changed ARIA role from "${base.role}" to "${cand.role}".`,
        details: { expected: base.role, actual: cand.role, matchStrategy },
      });
    }

    const baseName = base.name.trim();
    const candName = cand.name.trim();
    if (baseName !== candName) {
      const detailMsg = candName === ''
        ? `Control ${key} lost its accessible label (expected "${baseName}", got empty name).`
        : `Control ${key} changed accessible label from "${baseName}" to "${candName}".`;
      controlFindings.push({
        gate: 'a11y',
        code: 'E_A11Y_LABEL_CHANGED',
        severity: 'HIGH',
        control: key,
        message: detailMsg,
        details: { expected: baseName, actual: candName, matchStrategy },
      });
    }

    if (cfg.checkDisabled && Boolean(base.disabled) !== Boolean(cand.disabled)) {
      const becameDisabled = !base.disabled && Boolean(cand.disabled);
      controlFindings.push({
        gate: 'a11y',
        code: becameDisabled ? 'E_A11Y_DISABLED_REGRESSION' : 'E_A11Y_STATE_CHANGED',
        severity: 'HIGH',
        control: key,
        message: becameDisabled
          ? `Control ${key} unexpectedly became disabled (baseline disabled=false, candidate disabled=true).`
          : `Control ${key} disabled state changed from ${Boolean(base.disabled)} to ${Boolean(cand.disabled)}.`,
        details: { property: 'disabled', expected: Boolean(base.disabled), actual: Boolean(cand.disabled) },
      });
    }

    if (cfg.checkHidden && Boolean(base.hidden) !== Boolean(cand.hidden)) {
      const becameHidden = !base.hidden && Boolean(cand.hidden);
      controlFindings.push({
        gate: 'a11y',
        code: becameHidden ? 'E_A11Y_HIDDEN_REGRESSION' : 'E_A11Y_STATE_CHANGED',
        severity: 'HIGH',
        control: key,
        message: becameHidden
          ? `Control ${key} unexpectedly became hidden (baseline hidden=false, candidate hidden=true).`
          : `Control ${key} hidden state changed from ${Boolean(base.hidden)} to ${Boolean(cand.hidden)}.`,
        details: { property: 'hidden', expected: Boolean(base.hidden), actual: Boolean(cand.hidden) },
      });
    }

    if (cfg.checkRequired && (base.required !== undefined || cand.required !== undefined)) {
      if (Boolean(base.required) !== Boolean(cand.required)) {
        controlFindings.push({
          gate: 'a11y',
          code: 'E_A11Y_STATE_CHANGED',
          severity: 'MEDIUM',
          control: key,
          message: `Control ${key} required state changed from ${Boolean(base.required)} to ${Boolean(cand.required)}.`,
          details: { property: 'required', expected: Boolean(base.required), actual: Boolean(cand.required) },
        });
      }
    }

    if (cfg.checkChecked && (base.checked !== undefined || cand.checked !== undefined)) {
      if (base.checked !== cand.checked) {
        controlFindings.push({
          gate: 'a11y',
          code: 'E_A11Y_STATE_CHANGED',
          severity: 'MEDIUM',
          control: key,
          message: `Control ${key} checked state changed from ${String(base.checked)} to ${String(cand.checked)}.`,
          details: { property: 'checked', expected: base.checked ?? null, actual: cand.checked ?? null },
        });
      }
    }

    if (cfg.checkPressed && (base.pressed !== undefined || cand.pressed !== undefined)) {
      if (base.pressed !== cand.pressed) {
        controlFindings.push({
          gate: 'a11y',
          code: 'E_A11Y_STATE_CHANGED',
          severity: 'MEDIUM',
          control: key,
          message: `Control ${key} pressed state changed from ${String(base.pressed)} to ${String(cand.pressed)}.`,
          details: { property: 'pressed', expected: base.pressed ?? null, actual: cand.pressed ?? null },
        });
      }
    }

    findings.push(...controlFindings);
    comparisons.push({
      control: key,
      matchStrategy,
      baselineRole: base.role,
      candidateRole: cand.role,
      baselineName: baseName,
      candidateName: candName,
      status: controlFindings.length === 0 ? 'passed' : 'failed',
      findingCodes: controlFindings.map((f) => f.code),
    });
  }

  baselineNodes.forEach((base, baseIdx) => {
    if (matchedBaselineIndexes.has(baseIdx)) return;
    const key = displayControlKey(base);
    findings.push({
      gate: 'a11y',
      code: 'E_A11Y_MISSING_CONTROL',
      severity: 'HIGH',
      control: key,
      message: `Baseline interactive control ${key} ("${base.name.trim()}") is missing from candidate accessibility tree.`,
      details: { testId: base.testId ?? null, id: base.id ?? null, role: base.role, name: base.name.trim() },
    });
    comparisons.push({
      control: key,
      matchStrategy: 'unmatched',
      baselineRole: base.role,
      candidateRole: null,
      baselineName: base.name.trim(),
      candidateName: null,
      status: 'failed',
      findingCodes: ['E_A11Y_MISSING_CONTROL'],
    });
  });

  if (!cfg.allowExtraControls) {
    candidateNodes.forEach((cand, candIdx) => {
      if (matchedCandidateIndexes.has(candIdx)) return;
      const key = displayControlKey(cand);
      findings.push({
        gate: 'a11y',
        code: 'E_A11Y_UNEXPECTED_CONTROL',
        severity: 'MEDIUM',
        control: key,
        message: `Unexpected extra interactive control ${key} ("${cand.name.trim()}") appeared in candidate.`,
        details: { testId: cand.testId ?? null, id: cand.id ?? null, role: cand.role, name: cand.name.trim() },
      });
    });
  }

  return {
    status: findings.length === 0 ? 'passed' : 'failed',
    baselineCount: baselineNodes.length,
    candidateCount: candidateNodes.length,
    matchedCount: pairs.length,
    findingCount: findings.length,
    comparisons,
    findings,
  };
}

export function computeBoxIntersection(target, blocker) {
  const tx1 = target.x;
  const ty1 = target.y;
  const tx2 = target.x + target.width;
  const ty2 = target.y + target.height;

  const bx1 = blocker.x;
  const by1 = blocker.y;
  const bx2 = blocker.x + blocker.width;
  const by2 = blocker.y + blocker.height;

  const ix1 = Math.max(tx1, bx1);
  const iy1 = Math.max(ty1, by1);
  const ix2 = Math.min(tx2, bx2);
  const iy2 = Math.min(ty2, by2);

  const interWidth = Math.max(0, ix2 - ix1);
  const interHeight = Math.max(0, iy2 - iy1);
  const intersectionArea = interWidth * interHeight;
  const targetArea = Math.max(0, target.width) * Math.max(0, target.height);
  const blockerArea = Math.max(0, blocker.width) * Math.max(0, blocker.height);
  const unionArea = targetArea + blockerArea - intersectionArea;
  const targetCoverageRatio = targetArea > 0 ? intersectionArea / targetArea : 0;
  const iou = unionArea > 0 ? intersectionArea / unionArea : 0;

  return {
    intersectionWidth: roundMetric(interWidth, 4),
    intersectionHeight: roundMetric(interHeight, 4),
    intersectionArea: roundMetric(intersectionArea, 4),
    targetArea: roundMetric(targetArea, 4),
    blockerArea: roundMetric(blockerArea, 4),
    unionArea: roundMetric(unionArea, 4),
    targetCoverageRatio: roundMetric(targetCoverageRatio, 6),
    iou: roundMetric(iou, 6),
    rawTargetCoverageRatio: targetCoverageRatio,
    rawIou: iou,
  };
}

export function checkLayoutGeometry(snapshot, options = {}) {
  const cfg = {
    minWidth: 1,
    minHeight: 1,
    maxOcclusionRatio: 0.25,
    requireBoundingBox: true,
    ...options,
  };

  const { viewport, nodes, overlays } = snapshot;
  const findings = [];
  const controls = [];

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    const key = displayControlKey(node);
    if (node.hidden) {
      controls.push({
        control: key,
        status: 'skipped',
        reason: 'hidden',
        bbox: node.bbox,
        maxOcclusionRatioObserved: 0,
        maxIouObserved: 0,
        findingCodes: [],
      });
      continue;
    }

    const controlFindings = [];
    const box = node.bbox;
    if (!box) {
      if (cfg.requireBoundingBox) {
        controlFindings.push({
          gate: 'geometry',
          code: 'E_GEOM_MISSING_BBOX',
          severity: 'HIGH',
          control: key,
          message: `Visible control ${key} is missing bounding-box geometry.`,
          details: {},
        });
      }
      findings.push(...controlFindings);
      controls.push({
        control: key,
        status: controlFindings.length === 0 ? 'passed' : 'failed',
        bbox: null,
        maxOcclusionRatioObserved: 0,
        maxIouObserved: 0,
        findingCodes: controlFindings.map((f) => f.code),
      });
      continue;
    }

    const collapsed = box.width <= 0 || box.height <= 0;
    if (collapsed) {
      controlFindings.push({
        gate: 'geometry',
        code: 'E_GEOM_COLLAPSED_BOX',
        severity: 'HIGH',
        control: key,
        message: `Control ${key} has a collapsed/zero-area bounding box (${box.width}x${box.height}).`,
        details: { bbox: box, area: 0 },
      });
    } else if (box.width < cfg.minWidth || box.height < cfg.minHeight) {
      controlFindings.push({
        gate: 'geometry',
        code: 'E_GEOM_MIN_SIZE',
        severity: 'HIGH',
        control: key,
        message: `Control ${key} bounding box (${box.width}x${box.height}) is below minimum size (${cfg.minWidth}x${cfg.minHeight}).`,
        details: { bbox: box, minWidth: cfg.minWidth, minHeight: cfg.minHeight },
      });
    }

    const right = box.x + Math.max(0, box.width);
    const bottom = box.y + Math.max(0, box.height);
    const overflowLeft = box.x < 0 ? roundMetric(-box.x, 4) : 0;
    const overflowTop = box.y < 0 ? roundMetric(-box.y, 4) : 0;
    const overflowRight = right > viewport.width ? roundMetric(right - viewport.width, 4) : 0;
    const overflowBottom = bottom > viewport.height ? roundMetric(bottom - viewport.height, 4) : 0;
    if (overflowLeft > 0 || overflowTop > 0 || overflowRight > 0 || overflowBottom > 0) {
      controlFindings.push({
        gate: 'geometry',
        code: 'E_GEOM_OUT_OF_BOUNDS',
        severity: 'HIGH',
        control: key,
        message: `Control ${key} extends outside viewport [0..${viewport.width}] x [0..${viewport.height}] (box x=${box.x}, y=${box.y}, w=${box.width}, h=${box.height}).`,
        details: {
          bbox: box,
          viewport,
          overflow: { left: overflowLeft, top: overflowTop, right: overflowRight, bottom: overflowBottom },
        },
      });
    }

    let maxCoverage = 0;
    let maxIou = 0;
    let worstOccluder = null;

    if (!collapsed) {
      const occluders = [];
      for (const overlay of overlays) {
        if (overlay.hidden || overlay.pointerEvents === 'none') continue;
        if (overlay.bbox.width <= 0 || overlay.bbox.height <= 0) continue;
        occluders.push({ kind: 'overlay', id: overlay.id, bbox: overlay.bbox });
      }
      for (let j = 0; j < nodes.length; j += 1) {
        if (j === i) continue;
        const sibling = nodes[j];
        if (sibling.hidden || sibling.pointerEvents === 'none' || !sibling.bbox) continue;
        if (sibling.bbox.width <= 0 || sibling.bbox.height <= 0) continue;
        occluders.push({ kind: 'sibling', id: displayControlKey(sibling), bbox: sibling.bbox });
      }

      for (const occ of occluders) {
        if (occ.bbox.zIndex <= box.zIndex) continue;
        const metrics = computeBoxIntersection(box, occ.bbox);
        if (metrics.intersectionArea <= 0) continue;
        if (metrics.rawTargetCoverageRatio > maxCoverage) {
          maxCoverage = metrics.rawTargetCoverageRatio;
          maxIou = metrics.rawIou;
          worstOccluder = occ.id;
        }
        if (metrics.rawTargetCoverageRatio >= cfg.maxOcclusionRatio) {
          const pct = (metrics.rawTargetCoverageRatio * 100).toFixed(1);
          const iouPct = (metrics.rawIou * 100).toFixed(1);
          const limitPct = (cfg.maxOcclusionRatio * 100).toFixed(1);
          controlFindings.push({
            gate: 'geometry',
            code: 'E_GEOM_OVERLAY_OCCLUSION',
            severity: 'HIGH',
            control: key,
            message: `${occ.kind === 'overlay' ? 'Overlay' : 'Sibling'} "${occ.id}" (zIndex=${occ.bbox.zIndex}) occludes ${key} (zIndex=${box.zIndex}) by ${pct}% (IoU=${iouPct}%, limit=${limitPct}%).`,
            details: {
              occluderId: occ.id,
              occluderKind: occ.kind,
              targetZIndex: box.zIndex,
              occluderZIndex: occ.bbox.zIndex,
              intersectionArea: metrics.intersectionArea,
              targetArea: metrics.targetArea,
              occluderArea: metrics.blockerArea,
              unionArea: metrics.unionArea,
              targetCoverageRatio: roundMetric(metrics.rawTargetCoverageRatio, 4),
              iou: roundMetric(metrics.rawIou, 4),
              maxOcclusionRatio: cfg.maxOcclusionRatio,
            },
          });
        }
      }
    }

    findings.push(...controlFindings);
    controls.push({
      control: key,
      status: controlFindings.length === 0 ? 'passed' : 'failed',
      bbox: box,
      maxOcclusionRatioObserved: roundMetric(maxCoverage, 4),
      maxIouObserved: roundMetric(maxIou, 4),
      worstOccluder,
      findingCodes: controlFindings.map((f) => f.code),
    });
  }

  return {
    status: findings.length === 0 ? 'passed' : 'failed',
    viewport,
    controlsChecked: nodes.filter((n) => !n.hidden).length,
    overlaysCount: overlays.length,
    maxOcclusionRatio: cfg.maxOcclusionRatio,
    findingCount: findings.length,
    controls,
    findings,
  };
}

function extractResponseError(response) {
  if (!isPlainObject(response)) return { isError: false, errorMessage: null };
  if (response.error !== undefined && response.error !== null) {
    const msg = typeof response.error === 'string'
      ? response.error
      : (typeof response.error?.message === 'string'
        ? response.error.message
        : JSON.stringify(response.error));
    return { isError: true, errorMessage: msg };
  }
  if (isPlainObject(response.result) && response.result.isError === true) {
    const content = Array.isArray(response.result.content) ? response.result.content : [];
    const textChunk = content.find((c) => isPlainObject(c) && typeof c.text === 'string');
    return { isError: true, errorMessage: textChunk ? textChunk.text : 'Tool returned isError=true' };
  }
  return { isError: false, errorMessage: null };
}

function normalizeDirectOrFrameRecord(record, indexHint, sourceLine = null) {
  if (!isPlainObject(record)) {
    throw new TraceFreezeV4InputError(`MCP trace entry ${sourceLine ? `at line ${sourceLine}` : `#${indexHint}`} must be a JSON object.`);
  }

  // Case 1: mcp-vcr frame object { method, request, response }
  if (typeof record.method === 'string' && (record.request !== undefined || record.response !== undefined)) {
    if (record.method !== 'tools/call') return null; // initialize, tools/list, etc.
    const params = record.request?.params ?? record.params ?? {};
    const tool = typeof params.name === 'string' ? params.name.trim() : '';
    if (!tool) {
      throw new TraceFreezeV4InputError(`MCP trace tools/call frame ${sourceLine ? `at line ${sourceLine}` : `#${indexHint}`} is missing params.name.`);
    }
    const { isError, errorMessage } = extractResponseError(record.response);
    return {
      tool,
      arguments: isPlainObject(params.arguments) ? params.arguments : {},
      isError: isError || Boolean(record.isError),
      errorMessage: errorMessage ?? (record.error ? String(record.error) : null),
      sourceLine,
      jsonrpcId: record.request?.id ?? record.id ?? null,
    };
  }

  // Case 2: direct tool call record { tool | name, arguments?, isError?, error?, status?, response? }
  const toolName = typeof record.tool === 'string' ? record.tool.trim()
    : (typeof record.name === 'string' ? record.name.trim() : '');
  if (toolName) {
    const respErr = extractResponseError(record.response);
    const hasExplicitErr = Boolean(record.isError) || record.status === 'error' ||
      (record.error !== undefined && record.error !== null && record.error !== false);
    const explicitMsg = typeof record.error === 'string'
      ? record.error
      : (isPlainObject(record.error) && typeof record.error.message === 'string'
        ? record.error.message
        : (typeof record.errorMessage === 'string' ? record.errorMessage : null));
    return {
      tool: toolName,
      arguments: isPlainObject(record.arguments) ? record.arguments : {},
      isError: respErr.isError || hasExplicitErr,
      errorMessage: respErr.errorMessage ?? explicitMsg ?? (hasExplicitErr ? 'Tool call returned error' : null),
      sourceLine,
      jsonrpcId: record.id ?? null,
    };
  }

  // Case 3: header/meta lines in JSONL cassettes
  if (typeof record.type === 'string' && ['meta', 'header', 'cassette', 'metadata'].includes(record.type.toLowerCase())) {
    return null;
  }

  throw new TraceFreezeV4InputError(
    `Unrecognized MCP trace record ${sourceLine ? `at line ${sourceLine}` : `#${indexHint}`}.`,
  );
}

export function parseMcpTrace(input, label = 'MCP trace') {
  if (Array.isArray(input)) {
    const calls = [];
    input.forEach((item, idx) => {
      const normalized = normalizeDirectOrFrameRecord(item, idx, null);
      if (normalized) calls.push({ ...normalized, index: calls.length });
    });
    return { format: 'inline-array', calls };
  }

  if (isPlainObject(input)) {
    const list = Array.isArray(input.frames) ? input.frames
      : (Array.isArray(input.calls) ? input.calls
        : (Array.isArray(input.trace) ? input.trace
          : (Array.isArray(input.events) ? input.events : null)));
    if (!list) {
      throw new TraceFreezeV4InputError(`${label} object must contain "frames", "calls", "trace", or "events" array.`);
    }
    const calls = [];
    list.forEach((item, idx) => {
      const normalized = normalizeDirectOrFrameRecord(item, idx, null);
      if (normalized) calls.push({ ...normalized, index: calls.length });
    });
    return { format: Array.isArray(input.frames) ? 'mcp-vcr-json' : 'json-object', calls };
  }

  if (typeof input !== 'string') {
    throw new TraceFreezeV4InputError(`${label} must be a JSON/JSONL string, array, or cassette object.`);
  }

  const trimmed = input.trim();
  if (!trimmed) return { format: 'empty', calls: [] };

  // Try whole-document JSON first (handles JSON array and mcp-vcr JSON cassette object)
  let wholeParsed = null;
  try {
    wholeParsed = JSON.parse(trimmed);
  } catch {
    wholeParsed = null;
  }
  if (wholeParsed !== null) {
    if (Array.isArray(wholeParsed)) {
      const parsed = parseMcpTrace(wholeParsed, label);
      return { format: 'json-array', calls: parsed.calls };
    }
    if (isPlainObject(wholeParsed) && (
      Array.isArray(wholeParsed.frames) || Array.isArray(wholeParsed.calls) ||
      Array.isArray(wholeParsed.trace) || Array.isArray(wholeParsed.events)
    )) {
      return parseMcpTrace(wholeParsed, label);
    }
    // Otherwise it might be a single-line JSONL record — fall through to JSONL parser!
  }

  // Parse as JSONL (supports mcp-vcr frame lines, raw JSON-RPC 2.0 request/response streams, and direct records)
  const lines = trimmed.split(/\r?\n/);
  const calls = [];
  const pendingById = new Map();

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i].trim();
    if (!lineText) continue;
    let obj;
    try {
      obj = JSON.parse(lineText);
    } catch (error) {
      throw new TraceFreezeV4InputError(`${label} line ${i + 1} is not valid JSON: ${error.message}`);
    }
    if (!isPlainObject(obj)) {
      throw new TraceFreezeV4InputError(`${label} line ${i + 1} must be a JSON object.`);
    }

    // Unwrap directional wrapper { direction, message } or { type: 'request'|'response', message }
    const unwrapped = isPlainObject(obj.message) && typeof obj.message.jsonrpc === 'string'
      ? obj.message
      : obj;

    // Raw JSON-RPC 2.0 request line
    if (unwrapped.jsonrpc === '2.0' && typeof unwrapped.method === 'string' && unwrapped.request === undefined) {
      if (unwrapped.method === 'tools/call') {
        const params = unwrapped.params ?? {};
        const tool = typeof params.name === 'string' ? params.name.trim() : '';
        if (!tool) {
          throw new TraceFreezeV4InputError(`${label} line ${i + 1}: JSON-RPC tools/call is missing params.name.`);
        }
        const entry = {
          index: calls.length,
          tool,
          arguments: isPlainObject(params.arguments) ? params.arguments : {},
          isError: false,
          errorMessage: null,
          sourceLine: i + 1,
          jsonrpcId: unwrapped.id ?? null,
        };
        calls.push(entry);
        if (unwrapped.id !== undefined && unwrapped.id !== null) {
          pendingById.set(unwrapped.id, entry);
        }
      }
      // initialize / tools/list / notifications/* ignored cleanly
      continue;
    }

    // Raw JSON-RPC 2.0 response line
    if (unwrapped.jsonrpc === '2.0' && unwrapped.method === undefined &&
        (unwrapped.result !== undefined || unwrapped.error !== undefined)) {
      const target = unwrapped.id !== undefined && unwrapped.id !== null ? pendingById.get(unwrapped.id) : null;
      if (target) {
        const { isError, errorMessage } = extractResponseError(unwrapped);
        if (isError) {
          target.isError = true;
          target.errorMessage = errorMessage;
        }
        pendingById.delete(unwrapped.id);
      }
      continue;
    }

    // Combined frame or direct record
    const normalized = normalizeDirectOrFrameRecord(obj, calls.length, i + 1);
    if (normalized) {
      calls.push({ ...normalized, index: calls.length });
    }
  }

  return { format: 'mcp-vcr-jsonl', calls };
}

export function checkMcpTraceContract(traceCalls, mcpContract) {
  if (!mcpContract) {
    return {
      status: 'skipped',
      totalCalls: traceCalls?.length ?? 0,
      observedSequence: (traceCalls ?? []).map((c) => c.tool),
      findingCount: 0,
      findings: [],
    };
  }

  const calls = Array.isArray(traceCalls) ? traceCalls : [];
  const findings = [];
  const observedSequence = calls.map((c) => c.tool);
  const forbiddenSet = new Set(mcpContract.forbiddenTools ?? []);

  // 1. Required tools
  for (const requiredTool of mcpContract.requiredTools ?? []) {
    if (!calls.some((c) => c.tool === requiredTool)) {
      findings.push({
        gate: 'mcp',
        code: 'E_MCP_REQUIRED_TOOL_MISSING',
        severity: 'HIGH',
        tool: requiredTool,
        message: `Required MCP tool "${requiredTool}" was not invoked in the recorded trace.`,
        details: { requiredTool, observedSequence },
      });
    }
  }

  // 2. Ordered subsequence check
  const ordered = mcpContract.orderedSequence ?? [];
  if (ordered.length > 0) {
    let cursor = 0;
    for (let stepIdx = 0; stepIdx < ordered.length; stepIdx += 1) {
      const expectedTool = ordered[stepIdx];
      let foundAt = -1;
      for (let j = cursor; j < calls.length; j += 1) {
        if (calls[j].tool === expectedTool) {
          foundAt = j;
          break;
        }
      }
      if (foundAt === -1) {
        const seenEarlier = calls.slice(0, cursor).some((c) => c.tool === expectedTool);
        const predecessor = stepIdx > 0 ? ordered[stepIdx - 1] : null;
        findings.push({
          gate: 'mcp',
          code: 'E_MCP_ORDER_VIOLATION',
          severity: 'HIGH',
          tool: expectedTool,
          message: seenEarlier && predecessor
            ? `MCP tool "${expectedTool}" was invoked out of order (expected after "${predecessor}" in sequence [${ordered.join(' -> ')}]).`
            : `Ordered MCP sequence [${ordered.join(' -> ')}] was not satisfied at step "${expectedTool}" (observed: [${observedSequence.join(' -> ')}]).`,
          details: { expectedSequence: ordered, observedSequence, failedStep: expectedTool },
        });
        break;
      }
      cursor = foundAt + 1;
    }
  }

  // 3. Explicit before relationships (every call to `after` must have a preceding `before`)
  for (const rel of mcpContract.before ?? []) {
    const afterIndices = [];
    const beforeIndices = [];
    calls.forEach((c, idx) => {
      if (c.tool === rel.before) beforeIndices.push(idx);
      if (c.tool === rel.after) afterIndices.push(idx);
    });
    if (afterIndices.length > 0) {
      const firstBefore = beforeIndices.length > 0 ? beforeIndices[0] : Infinity;
      const violatedAfter = afterIndices.find((idx) => idx < firstBefore);
      if (violatedAfter !== undefined) {
        findings.push({
          gate: 'mcp',
          code: 'E_MCP_BEFORE_VIOLATION',
          severity: 'HIGH',
          tool: rel.after,
          message: firstBefore === Infinity
            ? `MCP ordering constraint violated: "${rel.after}" was called (index ${violatedAfter}) without prior "${rel.before}".`
            : `MCP ordering constraint violated: "${rel.after}" (index ${violatedAfter}) was called before "${rel.before}" (index ${firstBefore}).`,
          details: { before: rel.before, after: rel.after, firstBeforeIndex: firstBefore === Infinity ? null : firstBefore, afterIndex: violatedAfter },
        });
      }
    }
  }

  // 4. Forbidden tool calls
  calls.forEach((call, idx) => {
    if (forbiddenSet.has(call.tool)) {
      findings.push({
        gate: 'mcp',
        code: 'E_MCP_FORBIDDEN_TOOL',
        severity: 'HIGH',
        tool: call.tool,
        message: `Forbidden MCP tool "${call.tool}" was invoked at call index ${idx}.`,
        details: { tool: call.tool, callIndex: idx, sourceLine: call.sourceLine ?? null },
      });
    }
  });

  // 5. Unhandled error responses
  if (mcpContract.allowErrorResponses === false) {
    calls.forEach((call, idx) => {
      if (call.isError) {
        findings.push({
          gate: 'mcp',
          code: 'E_MCP_UNHANDLED_ERROR',
          severity: 'HIGH',
          tool: call.tool,
          message: `Unhandled MCP error response on tool "${call.tool}" at call index ${idx}${call.errorMessage ? `: ${call.errorMessage}` : ''}.`,
          details: { tool: call.tool, callIndex: idx, errorMessage: call.errorMessage ?? null, sourceLine: call.sourceLine ?? null },
        });
      }
    });
  }

  return {
    status: findings.length === 0 ? 'passed' : 'failed',
    totalCalls: calls.length,
    observedSequence,
    calls: calls.map((c) => ({
      index: c.index,
      tool: c.tool,
      isError: c.isError,
      errorMessage: c.errorMessage,
      sourceLine: c.sourceLine,
    })),
    findingCount: findings.length,
    findings,
  };
}

export function verifyContractV4({ contract, candidate, traceCalls = null, traceFormat = null, metadata = {} }) {
  const validatedContract = validateV4Contract(contract);
  const validatedCandidate = validateV4Snapshot(candidate, 'candidate', validatedContract.viewport);

  const a11yResult = diffA11yTree(
    validatedContract.baseline.nodes,
    validatedCandidate.nodes,
    validatedContract.a11y,
  );
  const geometryResult = checkLayoutGeometry(validatedCandidate, validatedContract.geometry);
  const mcpResult = checkMcpTraceContract(traceCalls, validatedContract.mcpTrace);

  const allFindings = [
    ...a11yResult.findings,
    ...geometryResult.findings,
    ...mcpResult.findings,
  ];

  const steps = [
    {
      name: 'DOM Accessibility Tree Semantic Diff',
      status: a11yResult.status,
      summary: a11yResult.status === 'passed'
        ? `Matched ${a11yResult.matchedCount}/${a11yResult.baselineCount} baseline interactive controls with 0 semantic regressions.`
        : `Detected ${a11yResult.findingCount} accessibility regression(s) across ${a11yResult.baselineCount} baseline controls.`,
    },
    {
      name: '2D Bounding-Box Layout Geometry Gate',
      status: geometryResult.status,
      summary: geometryResult.status === 'passed'
        ? `Verified ${geometryResult.controlsChecked} visible controls within ${geometryResult.viewport.width}x${geometryResult.viewport.height} viewport (max occlusion limit ${(geometryResult.maxOcclusionRatio * 100).toFixed(0)}%).`
        : `Detected ${geometryResult.findingCount} layout geometry failure(s) across ${geometryResult.controlsChecked} visible controls.`,
    },
    {
      name: 'MCP-VCR Tool-Call Trace Alignment',
      status: mcpResult.status,
      summary: mcpResult.status === 'skipped'
        ? 'No MCP trace rules configured in contract.'
        : (mcpResult.status === 'passed'
          ? `Verified ${mcpResult.totalCalls} MCP tool call(s) (${traceFormat ?? 'trace'}) against contract policy with 0 violations.`
          : `Detected ${mcpResult.findingCount} MCP trace contract violation(s) across ${mcpResult.totalCalls} recorded tool call(s).`),
    },
  ];

  const passed = allFindings.length === 0;
  const rawReport = {
    schemaVersion: 4,
    contractVersion: CONTRACT_V4_VERSION,
    contractName: validatedContract.name,
    description: validatedContract.description,
    mode: 'TraceFreeze v4 offline verify',
    scope: 'offline-a11y-geometry-mcp',
    startedAt: metadata.startedAt ?? new Date().toISOString(),
    verdict: passed ? 'PASS' : 'FAIL',
    status: passed ? 'passed' : 'failed',
    modelCalls: 0,
    llmTokensUsed: 0,
    externalNetworkCalls: 0,
    android: 'not tested',
    inputs: {
      contract: metadata.contractPath ?? '<inline>',
      candidate: metadata.candidatePath ?? '<inline>',
      trace: metadata.tracePath ?? (traceFormat ? `<${traceFormat}>` : 'none'),
      traceFormat: traceFormat ?? 'none',
    },
    findingCount: allFindings.length,
    gates: {
      a11y: a11yResult,
      geometry: geometryResult,
      mcp: mcpResult,
    },
    steps,
    findings: allFindings,
  };

  const { value: redactedReport, count: redactionsApplied } = redactValue(rawReport);
  redactedReport.redactionsApplied = redactionsApplied;
  return redactedReport;
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
})[char]);

export function renderV4HtmlReport(report) {
  const { value: safeReport } = redactValue(report);
  const isPass = safeReport.verdict === 'PASS';
  const badgeClass = isPass ? 'passed' : 'failed';

  const stepItems = (safeReport.steps ?? []).map((step) => `
    <li>
      <span class="badge ${escapeHtml(step.status)}">${escapeHtml(step.status)}</span>
      <div><strong>${escapeHtml(step.name)}</strong><p>${escapeHtml(step.summary)}</p></div>
    </li>`).join('');

  const findingRows = (safeReport.findings ?? []).map((finding) => `
    <tr>
      <td><code>${escapeHtml(finding.code)}</code></td>
      <td><span class="badge ${finding.severity === 'HIGH' ? 'failed' : 'skipped'}">${escapeHtml(finding.severity)}</span></td>
      <td><code>${escapeHtml(finding.gate)}</code></td>
      <td><code>${escapeHtml(finding.control ?? finding.tool ?? '—')}</code></td>
      <td>${escapeHtml(finding.message)}</td>
    </tr>`).join('');

  const geomRows = (safeReport.gates?.geometry?.controls ?? []).map((ctrl) => {
    const box = ctrl.bbox
      ? `(${ctrl.bbox.x}, ${ctrl.bbox.y}) ${ctrl.bbox.width}×${ctrl.bbox.height} z=${ctrl.bbox.zIndex}`
      : 'missing';
    const occ = `${(Number(ctrl.maxOcclusionRatioObserved ?? 0) * 100).toFixed(1)}%`;
    const iou = `${(Number(ctrl.maxIouObserved ?? 0) * 100).toFixed(1)}%`;
    return `
      <tr>
        <td><code>${escapeHtml(ctrl.control)}</code></td>
        <td><code>${escapeHtml(box)}</code></td>
        <td><code>${escapeHtml(occ)}</code>${ctrl.worstOccluder ? `<small>${escapeHtml(ctrl.worstOccluder)}</small>` : ''}</td>
        <td><code>${escapeHtml(iou)}</code></td>
        <td><span class="badge ${escapeHtml(ctrl.status)}">${escapeHtml(ctrl.status)}</span></td>
      </tr>`;
  }).join('');

  const mcpSeq = (safeReport.gates?.mcp?.observedSequence ?? []).length > 0
    ? safeReport.gates.mcp.observedSequence.map((t) => `<code>${escapeHtml(t)}</code>`).join(' &rarr; ')
    : '<span class="muted">No tool calls recorded</span>';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'none'; base-uri 'none'; form-action 'none';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TraceFreeze Contract v4 — ${escapeHtml(safeReport.verdict)}</title>
<style>
  :root{color-scheme:light;--ink:#17232f;--muted:#4f5f68;--line:#cbd7d6;--paper:#eef3f1;--navy:#142b3b;--accent:#54c4b0}
  *{box-sizing:border-box}
  body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
  header{background:var(--navy);color:#f4faf9;border-bottom:5px solid var(--accent);padding:32px max(24px,calc((100% - 1040px)/2))}
  h1,h2,p{margin:0}
  h1{font-size:clamp(24px,4vw,38px);letter-spacing:-.025em;line-height:1.12}
  header p{margin-top:10px;color:#c4ddd9;overflow-wrap:anywhere}
  main{max-width:1088px;margin:0 auto;padding:24px}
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
  .skipped{color:#734207;background:#fff3d8}
  .scroll{overflow-x:auto}
  table{border-collapse:collapse;width:100%;min-width:680px;background:#fff}
  th,td{border:1px solid var(--line);text-align:left;vertical-align:top;padding:8px 10px}
  th{background:#dce9e6;font-size:13px}
  small,.muted{display:block;color:var(--muted);font-size:12px}
  code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.9em}
  .panel{border:1px solid var(--line);background:#fff;padding:12px 14px}
  .ok{color:#0a5943;font-weight:600}
  @media(max-width:680px){main{padding:16px}dl{grid-template-columns:repeat(2,minmax(0,1fr))}dl div{border-top:1px solid var(--line)}}
</style>
</head>
<body>
<header>
  <h1>TraceFreeze Contract v4 — ${escapeHtml(safeReport.contractName)}</h1>
  <p>${escapeHtml(safeReport.startedAt)} · Offline deterministic gate · modelCalls: 0 · externalNetworkCalls: 0 · redactions: ${escapeHtml(safeReport.redactionsApplied ?? 0)} · Android: not tested</p>
</header>
<main>
  <dl aria-label="Summary">
    <div><dt>Verdict</dt><dd><span class="badge ${badgeClass}">${escapeHtml(safeReport.verdict)}</span></dd></div>
    <div><dt>A11y Findings</dt><dd>${escapeHtml(safeReport.gates?.a11y?.findingCount ?? 0)}</dd></div>
    <div><dt>Geometry Findings</dt><dd>${escapeHtml(safeReport.gates?.geometry?.findingCount ?? 0)}</dd></div>
    <div><dt>MCP Trace Findings</dt><dd>${escapeHtml(safeReport.gates?.mcp?.findingCount ?? 0)}</dd></div>
  </dl>

  <section>
    <h2>Gate Checks</h2>
    <ul>${stepItems}</ul>
  </section>

  <section>
    <h2>Findings (${escapeHtml(safeReport.findingCount ?? 0)})</h2>
    ${findingRows
      ? `<div class="scroll"><table><thead><tr><th>Code</th><th>Severity</th><th>Gate</th><th>Target</th><th>Message</th></tr></thead><tbody>${findingRows}</tbody></table></div>`
      : '<div class="panel ok">No regressions detected across Accessibility Tree, 2D Layout Geometry, or MCP-VCR Trace contracts.</div>'}
  </section>

  <section>
    <h2>2D Layout Geometry Audit (${escapeHtml(safeReport.gates?.geometry?.viewport?.width ?? 0)}×${escapeHtml(safeReport.gates?.geometry?.viewport?.height ?? 0)})</h2>
    <div class="scroll"><table><thead><tr><th>Control</th><th>Bounding Box</th><th>Max Occlusion</th><th>Max IoU</th><th>Status</th></tr></thead><tbody>${geomRows}</tbody></table></div>
  </section>

  <section>
    <h2>MCP-VCR Observed Tool Sequence (${escapeHtml(safeReport.inputs?.traceFormat ?? 'none')})</h2>
    <div class="panel">${mcpSeq}</div>
  </section>
</main>
</body>
</html>
`;
}

export function formatV4TerminalSummary(report, outputDir = null) {
  const lines = [
    `[TraceFreeze v4] ${report.verdict} — ${report.contractName} (findings=${report.findingCount}, modelCalls=0, llmTokens=0, redactions=${report.redactionsApplied ?? 0})`,
  ];
  for (const step of report.steps) {
    lines.push(`${step.status.toUpperCase().padEnd(7)} ${step.name} - ${step.summary}`);
  }
  for (const finding of report.findings) {
    lines.push(`  - [${finding.code}] ${finding.message}`);
  }
  if (outputDir) {
    lines.push(`Report: ${redactText(join(outputDir, 'report.html')).text}`);
  }
  return lines.join('\n');
}

export const V4_USAGE = 'node workflow/tracefreeze.mjs verify --contract FILE [--candidate FILE] [--trace FILE] [--output NEW_DIR]';

export function runTraceFreezeV4Cli(argv, io = { stdout: (s) => console.log(s), stderr: (s) => console.error(s) }) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        contract: { type: 'string' },
        candidate: { type: 'string' },
        trace: { type: 'string' },
        output: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    io.stderr(`E_USAGE: ${error.message}\nUsage: ${V4_USAGE}`);
    return 2;
  }

  if (parsed.values.help) {
    io.stdout(`Usage: ${V4_USAGE}`);
    return 0;
  }

  if (parsed.positionals.length > 0 || !parsed.values.contract) {
    io.stderr(`E_USAGE: Missing required --contract FILE or unexpected positional arguments.\nUsage: ${V4_USAGE}`);
    return 2;
  }

  const outputDir = parsed.values.output ? resolve(parsed.values.output) : null;
  if (outputDir && existsSync(outputDir)) {
    io.stderr(`E_OUTPUT_EXISTS: Output directory already exists: ${redactText(outputDir).text}`);
    return 2;
  }

  try {
    const contractPath = resolve(parsed.values.contract);
    const rawContract = parseJsonFile(contractPath, 'contract');
    const validatedContract = validateV4Contract(rawContract);

    let candidateObj = validatedContract.candidate;
    let candidatePath = null;
    if (parsed.values.candidate) {
      candidatePath = resolve(parsed.values.candidate);
      candidateObj = parseJsonFile(candidatePath, 'candidate');
    }
    if (!candidateObj) {
      throw new TraceFreezeV4InputError('Missing candidate snapshot: pass --candidate FILE or embed "candidate" in contract.');
    }

    let traceCalls = null;
    let traceFormat = null;
    let tracePath = null;
    if (parsed.values.trace) {
      tracePath = resolve(parsed.values.trace);
      const rawTraceText = decodeUtf8File(tracePath, 'trace');
      const parsedTrace = parseMcpTrace(rawTraceText, 'trace');
      traceCalls = parsedTrace.calls;
      traceFormat = parsedTrace.format;
    } else {
      const inlineTrace = candidateObj.mcpTrace ?? candidateObj.trace ?? validatedContract.inlineTrace;
      if (inlineTrace !== null && inlineTrace !== undefined) {
        const parsedTrace = parseMcpTrace(inlineTrace, 'inline trace');
        traceCalls = parsedTrace.calls;
        traceFormat = parsedTrace.format;
      } else if (validatedContract.mcpTrace) {
        throw new TraceFreezeV4InputError(
          'Contract specifies mcpTrace rules, but no --trace FILE or inline trace was supplied.',
        );
      }
    }

    const report = verifyContractV4({
      contract: rawContract,
      candidate: candidateObj,
      traceCalls,
      traceFormat,
      metadata: {
        contractPath: parsed.values.contract,
        candidatePath: parsed.values.candidate ?? '<inline>',
        tracePath: parsed.values.trace ?? (traceFormat ? `<${traceFormat}>` : 'none'),
      },
    });

    if (outputDir) {
      mkdirSync(dirname(outputDir), { recursive: true });
      mkdirSync(outputDir);
      writeFileSync(join(outputDir, 'report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
      writeFileSync(join(outputDir, 'report.html'), renderV4HtmlReport(report), 'utf8');
    }

    io.stdout(formatV4TerminalSummary(report, parsed.values.output ?? null));
    return report.verdict === 'PASS' ? 0 : 1;
  } catch (error) {
    if (error instanceof TraceFreezeV4InputError) {
      io.stderr(`${error.code}: ${redactText(error.message).text}`);
      return 2;
    }
    io.stderr(`E_INTERNAL: ${redactText(error?.message ?? String(error)).text}`);
    return 2;
  }
}

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  const args = process.argv[2] === 'verify' ? process.argv.slice(3) : process.argv.slice(2);
  process.exitCode = runTraceFreezeV4Cli(args);
}
