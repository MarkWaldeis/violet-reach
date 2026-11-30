// Pure query/matrix planning for tools/qa/ablation.mjs.  Keeping this separate makes the
// repeated-key and Cartesian-correctness rules testable without opening Chrome.
import { canonicalQueryKey, parseExtraQuery, stringifyQuery } from "./lib.mjs";
import { HARNESS_QUERY_KEYS, REPEATABLE_QUERY_KEYS } from "./capture-analysis.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const scalar = (value) => {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    throw new Error(`query values must be strings/numbers/booleans, got ${JSON.stringify(value)}`);
  }
  return String(value);
};

export function cloneQuery(query) {
  const out = {};
  for (const [key, value] of Object.entries(query ?? {})) out[key] = Array.isArray(value) ? [...value] : value;
  return out;
}

/** Accepts a query string or object and normalises values to strings while preserving repeats. */
export function queryFromInput(input = "") {
  if (typeof input === "string") return parseExtraQuery(input);
  if (!isObject(input)) throw new Error("query input must be a query string or object");
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (Array.isArray(value)) out[key] = value.map(scalar);
    else if (value === null || value === undefined) continue;
    else out[key] = scalar(value);
  }
  return out;
}

function valuesOf(value) {
  return Array.isArray(value) ? value.map(scalar) : [scalar(value)];
}

/**
 * Validates harness-owned keys and repeated-key use.  Harness keys are forbidden in --extra
 * because capture.mjs overwrites them as invariants; accepting them would silently record an
 * ablation that never happened.  qaPlacement is currently the only runtime key read with getAll().
 */
export function validateQueryObject(query, repeatableKeys, label = "query") {
  const errors = [];
  for (const [key, value] of Object.entries(query)) {
    if (HARNESS_QUERY_KEYS.has(key)) errors.push(`${label}: ${key} is owned by the capture harness; use explicit variant quality/tonemapping/exposure/webgl fields instead`);
    if (Array.isArray(value)) {
      if (!repeatableKeys.has(key)) errors.push(`${label}: repeated key ${key} is not meaningful (only ${[...repeatableKeys].join(", ")} are repeatable)`);
      if (!value.length) errors.push(`${label}: repeated key ${key} has no values`);
    }
  }
  if (errors.length) throw new Error(errors.join("; "));
  return query;
}

function replaceKey(out, key, value) {
  if (value === null) delete out[key];
  else out[key] = Array.isArray(value) ? valuesOf(value) : scalar(value);
}

function appendKey(out, key, value) {
  const values = valuesOf(value);
  if (out[key] === undefined) out[key] = values.length === 1 ? values[0] : values;
  else if (Array.isArray(out[key])) out[key].push(...values);
  else out[key] = [out[key], ...values];
}

/**
 * Applies one variant patch in a fixed, documented order:
 *   1. merge raw `extra` (repeatable keys append, scalar keys replace),
 *   2. remove keys,
 *   3. apply `set` replacements,
 *   4. apply `add` appends.
 * Null in `set` removes the key.  The result is validated before use.
 */
export function applyQueryPatch(baseQuery, patch = {}, repeatableKeys = REPEATABLE_QUERY_KEYS) {
  const out = cloneQuery(baseQuery);
  if (patch.extra !== undefined) {
    for (const [key, value] of Object.entries(queryFromInput(patch.extra))) {
      if (repeatableKeys.has(key)) appendKey(out, key, value);
      else replaceKey(out, key, Array.isArray(value) && value.length === 1 ? value[0] : value);
    }
  }
  const removals = patch.remove === undefined ? [] : Array.isArray(patch.remove) ? patch.remove : [patch.remove];
  for (const key of removals) delete out[String(key)];
  for (const [key, value] of Object.entries(patch.set ?? {})) replaceKey(out, key, value);
  for (const [key, value] of Object.entries(patch.add ?? {})) {
    if (!repeatableKeys.has(key)) throw new Error(`variant ${patch.id ?? "<unnamed>"}: add is only valid for repeatable keys; ${key} must use set`);
    appendKey(out, key, value);
  }
  return validateQueryObject(out, repeatableKeys, `variant ${patch.id ?? "<unnamed>"}`);
}

function variantOption(variant, spec, key) {
  return variant[key] ?? spec[key];
}

/** Builds the serial capture plan or throws a precise usage error. */
export function planAblation(spec) {
  if (!isObject(spec)) throw new Error("ablation spec must be a JSON object");
  if (!Array.isArray(spec.variants) || !spec.variants.length) throw new Error("ablation spec needs a non-empty variants array");
  const repeatableKeys = new Set([...REPEATABLE_QUERY_KEYS, ...(spec.repeatableKeys ?? [])]);
  const baseQuery = validateQueryObject(queryFromInput(spec.baseExtra ?? spec.baseQuery ?? ""), repeatableKeys, "baseExtra");
  const ids = new Set();
  const variants = [];
  for (const raw of spec.variants) {
    if (!isObject(raw)) throw new Error("every ablation variant must be an object");
    const id = String(raw.id ?? "");
    if (!/^[\w.-]+$/.test(id)) throw new Error(`invalid variant id ${JSON.stringify(id)} (use letters, digits, _, ., -)`);
    if (ids.has(id)) throw new Error(`duplicate variant id ${id}`);
    ids.add(id);
    const extra = applyQueryPatch(baseQuery, { ...raw, id }, repeatableKeys);
    const quality = String(variantOption(raw, spec, "quality") ?? "high");
    const tonemapping = variantOption(raw, spec, "tonemapping") ?? undefined;
    const exposure = variantOption(raw, spec, "exposure") ?? undefined;
    const webgl = !!(variantOption(raw, spec, "webgl") ?? false);
    if (!quality) throw new Error(`${id}: quality must not be empty`);
    // cam/fov/hud/freeze/agl are capture invariants in this runner, so the duplicate-detection
    // key contains exactly the ablatable inputs: effective extras plus explicit render options.
    const keyQuery = {
      ...extra,
      quality,
      tonemapping, exposure, webgl: webgl ? 1 : undefined,
    };
    variants.push({
      id,
      label: raw.label ?? id,
      extra,
      extraString: stringifyQuery(extra),
      quality,
      tonemapping: tonemapping === undefined ? null : String(tonemapping),
      exposure: exposure === undefined ? null : String(exposure),
      webgl,
      canonicalKey: canonicalQueryKey(keyQuery),
    });
  }
  const byKey = new Map();
  for (const variant of variants) {
    if (!byKey.has(variant.canonicalKey)) byKey.set(variant.canonicalKey, []);
    byKey.get(variant.canonicalKey).push(variant.id);
  }
  const duplicateKeys = [...byKey.values()].filter((list) => list.length > 1);
  if (duplicateKeys.length) {
    throw new Error(`variants collapse to the same effective capture query: ${duplicateKeys.map((list) => list.join("=")).join("; ")}`);
  }
  const baselineId = ids.has("baseline") ? "baseline" : ids.has("base") ? "base" : variants[0].id;
  return {
    schema: "violet-reach.ablation-plan/v1",
    baselineId,
    repeatableKeys: [...repeatableKeys],
    baseExtra: baseQuery,
    baseExtraString: stringifyQuery(baseQuery),
    variants,
  };
}

/** Pure capture argv for one planned variant.  The caller decides whether/when to execute it. */
export function captureArgvForVariant(variant, runPrefix, { only, timeout = 180, fresh = false } = {}) {
  const out = [
    "tools/qa/capture.mjs",
    "--run", `${runPrefix}-${variant.id}`,
    "--quality", variant.quality,
    "--timeout", String(timeout),
    fresh ? "--no-reuse" : "--reuse",
    "--extra", variant.extraString,
  ];
  if (only) out.push("--only", only);
  if (variant.tonemapping !== null) out.push("--tonemapping", variant.tonemapping);
  if (variant.exposure !== null) out.push("--exposure", variant.exposure);
  if (variant.webgl) out.push("--webgl");
  return out;
}
