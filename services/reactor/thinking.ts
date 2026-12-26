import type { ModelThinkingSupport } from '../../ai/providers/provider-loader';

/** User choices only; never persist raw provider configuration. */
export interface ThinkingPreference {
  enabled?: boolean;
  effort?: string;
  budgetTokens?: number;
  automatic?: boolean;
}
export interface ThinkingEntry { providerId: string; modelId: string; preference: ThinkingPreference }
export type ThinkingPayload = Record<string, any>;
const fail = (message: string): never => { throw new Error(`Thinking configuration: ${message}`); };

export function cleanThinkingPreference(value: ThinkingPreference): ThinkingPreference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('expected a preference object');
  const out: ThinkingPreference = {};
  for (const key of Object.keys(value)) {
    if (!['enabled', 'effort', 'budgetTokens', 'automatic'].includes(key)) fail(`unknown preference ${key}`);
    if ((value as any)[key] != null) (out as any)[key] = (value as any)[key];
  }
  if (out.enabled !== undefined && typeof out.enabled !== 'boolean') fail('enabled must be boolean');
  if (out.automatic !== undefined && typeof out.automatic !== 'boolean') fail('automatic must be boolean');
  if (out.effort !== undefined && (typeof out.effort !== 'string' || !out.effort)) fail('effort must be a non-empty string');
  if (out.budgetTokens !== undefined && (!Number.isSafeInteger(out.budgetTokens) || out.budgetTokens < 0)) fail('budget must be a non-negative integer');
  if (out.effort !== undefined && (out.budgetTokens !== undefined || out.automatic)) fail('choose effort or budget, not both');
  if (out.automatic && out.budgetTokens !== undefined) fail('choose automatic or a numeric budget');
  if (out.enabled === false && (out.effort !== undefined || out.budgetTokens !== undefined || out.automatic)) fail('disabled thinking cannot have an effort or budget');
  return out;
}

export function validateThinkingSupport(t?: ModelThinkingSupport | null): void {
  if (!t) return;
  if (t.mode && !['adaptive', 'budget', 'none'].includes(t.mode)) fail('invalid thinking mode');
  if (t.control && !['levels', 'budget', 'toggle', 'none'].includes(t.control)) fail('invalid control');
  for (const k of ['supported', 'canDisable', 'supportsAutoBudget', 'defaultEnabled']) {
    if ((t as any)[k] != null && typeof (t as any)[k] !== 'boolean') fail(`${k} must be boolean`);
  }
  if (t.mode === 'none' && t.supported === true && ['budget', 'toggle'].includes(t.control ?? '')) fail('thinking mode none conflicts with enabled controls');
  if (t.supported === false && (t.defaultEnabled === true || (t.control && t.control !== 'none'))) fail('unsupported thinking cannot have controls');
  if (t.supported === true && t.canDisable === false && t.defaultEnabled === false) fail('mandatory thinking cannot default to disabled');
  if (t.control === 'levels') {
    if (!Array.isArray(t.levels) || !t.levels.length || t.levels.some(x => typeof x !== 'string' || !x.trim()) || new Set(t.levels).size !== t.levels.length) fail('provide unique allowed effort levels');
    if (t.effort && !t.levels.includes(t.effort)) fail('default effort is not an allowed level');
  }
  if (t.control === 'budget') {
    if (!Number.isSafeInteger(t.budgetMin) || !Number.isSafeInteger(t.budgetMax) || t.budgetMin! < 0 || t.budgetMax! < t.budgetMin!) fail('provide valid budget minimum and maximum');
    if (t.budgetStep != null && (!Number.isSafeInteger(t.budgetStep) || t.budgetStep < 1)) fail('budget increment must be positive');
    if (t.defaultBudget != null) validateBudget(t.defaultBudget, t);
  } else if (t.defaultBudget != null || t.supportsAutoBudget) fail('budget defaults require a budget control');
}
function validateBudget(n: number, t: ModelThinkingSupport) {
  if (!Number.isSafeInteger(n) || n < t.budgetMin! || n > t.budgetMax! || (n - t.budgetMin!) % (t.budgetStep ?? 1) !== 0) fail('budget is outside the configured range or increment');
}

/** Validates and serializes only verified adapter protocols; no model-name guessing. */
export function thinkingPayload(
  type: string, modelId: string, t: ModelThinkingSupport | undefined,
  value: ThinkingPreference, maxTokens?: number,
): ThinkingPayload {
  const p = cleanThinkingPreference(value);
  validateThinkingSupport(t);
  if (!Object.keys(p).length) return {};
  if (t?.supported !== true) return fail('controls are not configured for this model');
  if (p.enabled === false && t.canDisable !== true) fail('this model cannot disable thinking');
  if (p.effort !== undefined && (t.control !== 'levels' || !t.levels?.includes(p.effort))) fail('effort is not an allowed level');
  if (p.budgetTokens !== undefined) {
    if (t.control !== 'budget') fail('this model does not accept a token budget');
    validateBudget(p.budgetTokens, t);
    if (p.budgetTokens === 0 && !t.canDisable) fail('zero budget would disable mandatory thinking');
  }
  if (p.automatic && (t.control !== 'budget' || !t.supportsAutoBudget)) fail('automatic budgeting is not supported');
  const effort = p.effort ?? t.effort;
  if (effort === 'none' && !t.canDisable) fail('none would disable mandatory thinking');
  const budget = p.budgetTokens ?? t.defaultBudget;
  const off = p.enabled === false || (p.enabled === undefined && !p.effort && p.budgetTokens === undefined && !p.automatic && t.defaultEnabled === false);
  if (['openai', 'xai', 'copilot', 'azure-openai'].includes(type)) {
    if (t.control !== 'levels') fail('this endpoint requires named effort levels');
    if (off) {
      if (!t.levels?.includes('none')) fail('this endpoint has no verified off value');
      return { reasoning_effort: 'none' };
    }
    if (!effort) fail('choose an effort level or configure a default');
    return { reasoning_effort: effort };
  }
  if (type === 'anthropic' || (type === 'bedrock' && /(^|\.)anthropic\./.test(modelId))) {
    if (off) return { thinking: { type: 'disabled' } };
    if (t.mode === 'adaptive') {
      if (t.control !== 'levels' && t.control !== 'toggle' && t.control !== 'none') fail('adaptive thinking does not accept a budget');
      return { thinking: { type: 'adaptive', ...(t.display ? { display: t.display } : {}) }, ...(effort ? { output_config: { effort } } : {}) };
    }
    if (t.mode === 'budget') {
      if (p.automatic) fail('automatic token budget is not supported by this endpoint');
      if (budget == null || budget < 1024 || (maxTokens != null && budget >= maxTokens)) fail('Anthropic budget must be at least 1024 and below the output token limit');
      return { thinking: { type: 'enabled', budget_tokens: budget } };
    }
    return fail('configure a supported Anthropic thinking mode');
  }
  if (type === 'google') {
    if (off) {
      if (t.control !== 'budget') fail('off is only verified for token-budget Gemini models');
      return { thinkingConfig: { thinkingBudget: 0, includeThoughts: true } };
    }
    if (t.control === 'levels' && effort) return { thinkingConfig: { thinkingLevel: effort.toUpperCase(), includeThoughts: true } };
    if (t.control === 'budget' && (p.automatic || budget != null)) return { thinkingConfig: { thinkingBudget: p.automatic ? -1 : budget, includeThoughts: true } };
    return fail('choose a supported Gemini level or budget');
  }
  if (type === 'ollama') {
    if (t.control === 'levels') {
      if (off) fail('off is not verified for named-level Ollama models');
      if (!effort) fail('choose an effort level or configure a default');
      return { think: effort };
    }
    if (t.control === 'toggle') return { think: !off };
  }
  return fail('this endpoint does not have a verified thinking adapter');
}

export function assertNoThinkingRawConflict(raw?: Record<string, unknown>) {
  if (raw && ['thinking', 'think', 'reasoning', 'reasoning_effort', 'thinkingConfig', 'output_config', 'additionalModelRequestFields', 'max_tokens', 'max_completion_tokens', 'maxOutputTokens', 'options'].some(k => k in raw)) {
    fail('raw provider fields conflict with validated thinking settings');
  }
}

export function preferenceFor(entries: ThinkingEntry[] | undefined, providerId: string, modelId: string): ThinkingPreference {
  return entries?.find(e => e.providerId === providerId && e.modelId === modelId)?.preference ?? {};
}

/** Resolve explicit user choices before persona defaults, then model defaults. */
export function resolveThinkingPreference(
  requested: ThinkingPreference | undefined, legacyEffort: string | undefined,
  t: ModelThinkingSupport | undefined, persona: { enableThinking?: boolean; thinkingBudget?: number; reasoningEffort?: string } = {},
): ThinkingPreference {
  const explicit = cleanThinkingPreference(requested ?? {});
  if (Object.keys(explicit).length) return explicit;
  if (t?.supported !== true) return {};
  if (legacyEffort) return { effort: legacyEffort };
  if (persona.enableThinking === false) return { enabled: false };
  if (t.control === 'levels' && persona.reasoningEffort) return { effort: persona.reasoningEffort };
  if (t.control === 'budget' && persona.thinkingBudget != null) return { budgetTokens: persona.thinkingBudget };
  return {
    ...(t.defaultEnabled !== undefined ? { enabled: t.defaultEnabled } : {}),
    ...(t.defaultEnabled !== false && t.effort ? { effort: t.effort } : {}),
    ...(t.defaultEnabled !== false && t.defaultBudget != null ? { budgetTokens: t.defaultBudget } : {}),
  };
}

/** Used at admin save time; bad profiles must not result in controls which fail when used. */
export function validateThinkingAdapter(type: string, modelId: string, t?: ModelThinkingSupport | null, maxTokens?: number) {
  validateThinkingSupport(t);
  if (t?.supported !== true) return;
  if (!t.control) fail('select an effort control');
  if (t.control === 'levels') for (const effort of t.levels ?? []) thinkingPayload(type, modelId, t, { effort }, maxTokens);
  if (t.control === 'budget') {
    thinkingPayload(type, modelId, t, { budgetTokens: t.budgetMin }, maxTokens);
    thinkingPayload(type, modelId, t, { budgetTokens: t.budgetMax }, maxTokens);
    if (t.supportsAutoBudget) thinkingPayload(type, modelId, t, { automatic: true }, maxTokens);
  }
  if (t.control === 'toggle') thinkingPayload(type, modelId, t, { enabled: true }, maxTokens);
  if (t.canDisable) thinkingPayload(type, modelId, t, { enabled: false }, maxTokens);
}

/** Freeze implied effort/budget defaults into the turn snapshot as concrete user choices. */
export function snapshotThinkingPreference(p: ThinkingPreference, t?: ModelThinkingSupport): ThinkingPreference {
  if (!Object.keys(p).length || p.enabled === false) return p;
  if (t?.control === 'levels' && !p.effort && t.effort) return { ...p, effort: t.effort };
  if (t?.control === 'budget' && p.budgetTokens === undefined && !p.automatic && t.defaultBudget != null) return { ...p, budgetTokens: t.defaultBudget };
  return p;
}
