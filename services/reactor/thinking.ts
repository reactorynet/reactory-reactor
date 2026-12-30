import type { ModelThinkingSupport } from '../../ai/providers/provider-loader';
import { isBedrockGptModel } from './providers/openaiEndpoints';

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
  if (['anthropic', 'ollama', 'bedrock'].includes(type) && p.effort === 'none') fail('none is not a supported effort level for this protocol; use explicit disable controls');
  if (p.enabled === false && t.canDisable !== true) fail('this model cannot disable thinking');
  if (p.effort !== undefined && (t.control !== 'levels' || !t.levels?.includes(p.effort))) fail('effort is not an allowed level');
  if (p.budgetTokens !== undefined) {
    if (t.control !== 'budget') fail('this model does not accept a token budget');
    validateBudget(p.budgetTokens, t);
    if (p.budgetTokens === 0 && !t.canDisable) fail('zero budget would disable mandatory thinking');
  }
  if (p.automatic && (t.control !== 'budget' || !t.supportsAutoBudget)) fail('automatic budgeting is not supported');
  const effort = p.effort ?? (p.enabled === false ? undefined : t.effort);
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
  // GPT over the Responses API, and over Converse, which passes the same field to the model.
  if (type === 'openai-responses' || (type === 'bedrock' && isBedrockGptModel(modelId))) {
    if (t.control !== 'levels') fail('this endpoint requires named effort levels');
    if (off) {
      if (!t.canDisable) fail('this model cannot disable thinking');
      return { reasoning: { effort: 'none' } };
    }
    if (!effort) fail('choose an effort level or configure a default');
    return { reasoning: effort === 'none' ? { effort } : { effort, summary: 'auto' } };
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
      // Gemini refuses includeThoughts together with a zero budget.
      return { thinkingConfig: { thinkingBudget: 0, includeThoughts: false } };
    }
    if (t.control === 'levels' && effort) return { thinkingConfig: { thinkingLevel: effort.toUpperCase(), includeThoughts: true } };
    if (t.control === 'budget' && (p.automatic || budget != null)) return { thinkingConfig: { thinkingBudget: p.automatic ? -1 : budget, includeThoughts: true } };
    // On without a depth: Gemini uses its own default, as it does without any settings.
    if (['levels', 'budget'].includes(t.control ?? '') && p.enabled === true) return { thinkingConfig: { includeThoughts: true } };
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
  if (raw && ['thinking', 'think', 'reasoning', 'reasoning_effort', 'thinkingConfig', 'output_config', 'additionalModelRequestFields', 'max_tokens', 'max_completion_tokens', 'maxOutputTokens', 'options', 'model', 'modelId', 'model_id', 'tool_choice', 'toolChoice', 'tools', 'messages', 'inferenceConfig'].some(k => k in raw)) {
    fail('raw provider fields conflict with validated thinking settings');
  }
}

export function preferenceFor(entries: ThinkingEntry[] | undefined, providerId: string, modelId: string): ThinkingPreference {
  return entries?.find(e => e.providerId === providerId && e.modelId === modelId)?.preference ?? {};
}

export type ThinkingSource = 'provider' | 'model' | 'persona' | 'conversation' | 'turn';
export interface EffectiveThinking extends ThinkingPreference {
  source: ThinkingSource | 'mixed';
  sources: Partial<Record<keyof ThinkingPreference, ThinkingSource>>;
  explanation?: string;
}

/** Field inheritance; effort/budget/automatic form a mutually-exclusive selection group. */
export function resolveEffectiveThinking(
  turn: ThinkingPreference | undefined, legacyEffort: string | undefined,
  conversation: ThinkingPreference | undefined, t: ModelThinkingSupport | undefined,
  persona: { enableThinking?: boolean; thinkingBudget?: number; reasoningEffort?: string } = {},
): EffectiveThinking {
  const result: ThinkingPreference = {};
  const sources: EffectiveThinking['sources'] = {};
  const group = ['effort', 'budgetTokens', 'automatic'] as const;
  const layer = (input: ThinkingPreference, source: ThinkingSource) => {
    const value = cleanThinkingPreference(input.enabled === false ? { ...input, enabled: undefined } : input);
    if (input.enabled === false) value.enabled = false;
    if (group.some(key => value[key] !== undefined)) {
      group.forEach(key => { delete result[key]; delete sources[key]; });
      // Choosing a depth or Automatic is an affirmative enablement request,
      // unless this same layer explicitly says Off (rejected for user input).
      if ((value.effort !== undefined || value.budgetTokens !== undefined || value.automatic === true)
        && value.enabled === undefined && (source === 'turn' || source === 'conversation')) {
        value.enabled = true;
      }
    }
    for (const key of Object.keys(value) as (keyof ThinkingPreference)[]) {
      (result as any)[key] = value[key]; sources[key] = source;
    }
  };
  if (t?.supported === true) {
    layer({
      ...(t.defaultEnabled !== undefined ? { enabled: t.defaultEnabled } : {}),
      ...(t.effort && t.control === 'levels' ? { effort: t.effort } : {}),
      ...(t.defaultBudget != null && t.control === 'budget' ? { budgetTokens: t.defaultBudget } : {}),
    }, 'model');
    // An off default may still hold dormant depth defaults for a higher layer enabling thinking.
    // A persona's settings are defaults written without this model in mind. One the model cannot
    // honour is skipped: passing it on would fail every turn, with nothing the user could change.
    const personaBudgetFits = persona.thinkingBudget != null && t.control === 'budget'
      && persona.thinkingBudget >= t.budgetMin! && persona.thinkingBudget <= t.budgetMax!
      && (persona.thinkingBudget - t.budgetMin!) % (t.budgetStep ?? 1) === 0;
    layer({
      ...(persona.enableThinking === true || (persona.enableThinking === false && t.canDisable === true) ? { enabled: persona.enableThinking } : {}),
      ...(persona.reasoningEffort && t.control === 'levels' && t.levels?.includes(persona.reasoningEffort) ? { effort: persona.reasoningEffort } : {}),
      ...(personaBudgetFits ? { budgetTokens: persona.thinkingBudget } : {}),
    }, 'persona');
  }
  cleanThinkingPreference(conversation ?? {});
  cleanThinkingPreference(turn ?? {});
  layer(conversation ?? {}, 'conversation');
  if (legacyEffort !== undefined) layer({ effort: legacyEffort }, 'turn');
  layer(turn ?? {}, 'turn');
  if (result.enabled === false) group.forEach(key => { delete result[key]; delete sources[key]; });
  const unique = new Set(Object.values(sources));
  return { ...result, sources, source: unique.size > 1 ? 'mixed' : [...unique][0] ?? 'provider',
    explanation: t?.supported === undefined ? 'Thinking controls are not configured; provider-native behaviour is preserved.' : undefined };
}

/** Compatibility wrapper for existing internal callers; requested denotes the highest layer. */
export function resolveThinkingPreference(requested: ThinkingPreference | undefined, legacyEffort: string | undefined,
  t: ModelThinkingSupport | undefined, persona: { enableThinking?: boolean; thinkingBudget?: number; reasoningEffort?: string } = {}): ThinkingPreference {
  if (!requested || !Object.keys(requested).length) { if (t?.supported === undefined && legacyEffort) return {}; }
  const effective = resolveEffectiveThinking(requested, legacyEffort, undefined, t, persona);
  const { source, sources, explanation, ...preference } = effective;
  return preference;
}

/** Used at admin save time; bad profiles must not result in controls which fail when used. */
export function validateThinkingAdapter(type: string, modelId: string, t?: ModelThinkingSupport | null, maxTokens?: number) {
  validateThinkingSupport(t);
  if (t?.supported !== true) return;
  if (!t.control) fail('select an effort control');
  if (t.control === 'none' && (t.defaultEnabled !== undefined || t.canDisable === true)) fail('control none cannot configure enablement defaults or disable controls');
  if ((type === 'anthropic' || (type === 'bedrock' && /(^|\.)anthropic\./.test(modelId))) && !['adaptive', 'budget'].includes(t.mode ?? '')) fail('Anthropic thinking support requires an explicit adaptive or budget mode');
  if (['anthropic', 'ollama', 'bedrock'].includes(type) && t.control === 'levels' && t.levels?.includes('none')) fail('none is not a supported effort level for this protocol; use explicit disable controls');

  if (t.control !== 'levels' && (t.levels?.length || t.effort != null)) fail('effort fields require levels control');
  if (t.control !== 'budget' && [t.budgetMin, t.budgetMax, t.budgetStep, t.defaultBudget].some(v => v != null)) fail('budget fields require budget control');
  const defaults = resolveThinkingPreference(undefined, undefined, t);
  if (Object.keys(defaults).length) thinkingPayload(type, modelId, t, defaults, maxTokens);
  if (t.control === 'none' && (t.defaultEnabled !== undefined || t.canDisable)) thinkingPayload(type, modelId, t, { enabled: t.defaultEnabled ?? true }, maxTokens);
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

/** Last-mile invariant, checked after all provider/raw merges (including legacy requests). */
export function validateFinalThinkingPayload(type: string, payload: Record<string, any>, expectedModel?: string): void {
  if (expectedModel && (payload.model ?? payload.modelId) !== expectedModel) fail('raw payload cannot change validated model routing');
  const additional = type === 'bedrock' ? payload.additionalModelRequestFields ?? {} : payload;
  const thinking = additional.thinking;
  if (!thinking || thinking.type === 'disabled') return;
  const choice = type === 'bedrock' ? payload.toolConfig?.toolChoice : payload.tool_choice;
  if (choice && !(choice === 'auto' || choice === 'none' || choice.type === 'auto' || choice.type === 'none' || 'auto' in Object(choice))) fail('thinking conflicts with final forced tool selection');
  if (thinking.type === 'enabled') {
    const limit = type === 'bedrock' ? payload.inferenceConfig?.maxTokens : payload.max_tokens;
    if (!Number.isSafeInteger(thinking.budget_tokens) || thinking.budget_tokens < 1024 || !Number.isSafeInteger(limit) || thinking.budget_tokens >= limit) fail('thinking budget must be at least 1024 and below final output limit');
  }
}
