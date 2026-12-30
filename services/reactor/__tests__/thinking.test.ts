import { cleanThinkingPreference, validateThinkingSupport, thinkingPayload, preferenceFor, assertNoThinkingRawConflict } from '../thinking';
import { toOpenAIParams, toGeminiConfig, toOllamaParams } from '../providers/providerConfigTranslators';
import type { ModelThinkingSupport } from '../../../ai/providers/provider-loader';
const levels: ModelThinkingSupport = { supported: true, control: 'levels', levels: ['none', 'low', 'high'], effort: 'high', canDisable: true };
const budget: ModelThinkingSupport = { supported: true, control: 'budget', mode: 'budget', budgetMin: 1024, budgetMax: 8192, budgetStep: 1024, canDisable: true, defaultBudget: 2048 };
describe('thinking contract', () => {
  test('empty preference preserves provider defaults even for unknown models', () => expect(thinkingPayload('unknown', 'm', undefined, {})).toEqual({}));
  test('false is not dropped', () => expect(cleanThinkingPreference({ enabled: false })).toEqual({ enabled: false }));
  test.each([{ effort: 'high', budgetTokens: 2 }, { automatic: true, budgetTokens: 3 }, { enabled: false, effort: 'low' }, { budgetTokens: NaN }, { budgetTokens: -1 }])('rejects conflicting/invalid preference %p', p => expect(() => cleanThinkingPreference(p)).toThrow());
  test.each([undefined, { supported: false }])('unknown/unsupported models cannot expose controls', t => expect(() => thinkingPayload('openai', 'm', t, { effort: 'high' })).toThrow());
  test('named levels translate exactly', () => expect(thinkingPayload('openai', 'm', levels, { effort: 'low' })).toEqual({ reasoning_effort: 'low' }));
  test('off uses explicit supported none', () => expect(thinkingPayload('openai', 'm', levels, { enabled: false })).toEqual({ reasoning_effort: 'none' }));
  test('mandatory cannot disable', () => expect(() => thinkingPayload('openai', 'm', { ...levels, canDisable: false }, { enabled: false })).toThrow());
  test('reject arbitrary levels', () => expect(() => thinkingPayload('openai', 'm', levels, { effort: 'max' })).toThrow());
  test('validate model default subset', () => expect(() => validateThinkingSupport({ ...levels, effort: 'max' })).toThrow());
  test('reject duplicate levels', () => expect(() => validateThinkingSupport({ ...levels, levels: ['low', 'low'] })).toThrow());
  test.each([0, 1025, 9000])('budget boundary/step %p', n => expect(() => thinkingPayload('anthropic', 'm', budget, { budgetTokens: n }, 16000)).toThrow());
  test('budget must fit final max output', () => expect(() => thinkingPayload('anthropic', 'm', budget, { budgetTokens: 2048 }, 2048)).toThrow());
  test('anthropic budget mapping', () => expect(thinkingPayload('anthropic', 'm', budget, { budgetTokens: 2048 }, 16000)).toEqual({ thinking: { type: 'enabled', budget_tokens: 2048 } }));
  test('adaptive and budget are not interchangeable', () => expect(() => thinkingPayload('anthropic', 'm', { ...budget, mode: 'adaptive' }, { budgetTokens: 2048 }, 16000)).toThrow());
  test('anthropic adaptive effort', () => expect(thinkingPayload('anthropic', 'm', { ...levels, mode: 'adaptive' }, { effort: 'low' })).toEqual({ thinking: { type: 'adaptive' }, output_config: { effort: 'low' } }));
  test('bedrock anthropic parity', () => expect(thinkingPayload('bedrock', 'eu.anthropic.claude-test', { ...levels, mode: 'adaptive' }, { effort: 'low' })).toEqual(thinkingPayload('anthropic', 'm', { ...levels, mode: 'adaptive' }, { effort: 'low' })));
  test('bedrock non-Anthropic remains unverified', () => expect(() => thinkingPayload('bedrock', 'amazon.ergo', levels, { effort: 'low' })).toThrow(/verified/));
  test('gemini automatic is not default', () => expect(thinkingPayload('google', 'm', { ...budget, supportsAutoBudget: true }, { automatic: true })).toEqual({ thinkingConfig: { thinkingBudget: -1, includeThoughts: true } }));
  test('gemini off is zero, not omitted', () => expect(thinkingPayload('google', 'm', budget, { enabled: false })).toEqual({ thinkingConfig: { thinkingBudget: 0, includeThoughts: false } }));
  test('gemini named level', () => expect(thinkingPayload('google', 'm', levels, { effort: 'low' })).toEqual({ thinkingConfig: { thinkingLevel: 'LOW', includeThoughts: true } }));
  test('ollama toggle retains false', () => expect(thinkingPayload('ollama', 'm', { supported: true, control: 'toggle', canDisable: true }, { enabled: false })).toEqual({ think: false }));
  test('ollama named levels', () => expect(thinkingPayload('ollama', 'm', levels, { effort: 'low' })).toEqual({ think: 'low' }));
  test('provider pair is exact', () => expect(preferenceFor([{ providerId: 'a', modelId: 'm', preference: { effort: 'high' } }], 'b', 'm')).toEqual({}));
  test.each(['thinking', 'reasoning_effort', 'think', 'output_config', 'additionalModelRequestFields'])('raw cannot override %s', key => expect(() => assertNoThinkingRawConflict({ [key]: {} })).toThrow());
  test('translators forward validated fragments', () => {
    expect(toOpenAIParams({ resolvedThinking: { reasoning_effort: 'low' } })).toEqual({ reasoning_effort: 'low' });
    expect(toGeminiConfig({ resolvedThinking: { thinkingConfig: { thinkingLevel: 'LOW' } } })).toEqual({ thinkingConfig: { thinkingLevel: 'LOW' } });
    expect(toOllamaParams({ resolvedThinking: { think: false } })).toEqual({ think: false });
  });
  test('legacy effort still supported', () => expect(toOpenAIParams({ reasoningEffort: 'high' })).toEqual({ reasoning_effort: 'high' }));
});

import { resolveThinkingPreference, validateThinkingAdapter } from '../thinking';
test('explicit depth enables thinking over inherited persona off', () => expect(resolveThinkingPreference({ effort: 'low' }, undefined, levels, { enableThinking: false })).toEqual({ enabled: true, effort: 'low' }));
test('persona off wins over model enabled default', () => expect(resolveThinkingPreference({}, undefined, { ...levels, defaultEnabled: true }, { enableThinking: false })).toEqual({ enabled: false }));
test('reset uses defaults, not automatic', () => expect(resolveThinkingPreference({}, undefined, budget)).toEqual({ budgetTokens: 2048 }));
test('model default off remains off without conflicting effort', () => expect(resolveThinkingPreference({}, undefined, { ...levels, defaultEnabled: false })).toEqual({ enabled: false }));
test('legacy unknown metadata remains no-op', () => expect(resolveThinkingPreference({}, 'high', undefined)).toEqual({}));
test('admin cannot advertise an unimplemented Bedrock protocol', () => expect(() => validateThinkingAdapter('bedrock', 'amazon.ergo', {...levels,levels:['low','high'],canDisable:false})).toThrow(/verified/));
test('admin cannot advertise incompatible automatic budget', () => expect(() => validateThinkingAdapter('anthropic', 'm', { ...budget, supportsAutoBudget: true }, 16000)).toThrow(/automatic/));
import { snapshotThinkingPreference } from '../thinking';
test('snapshot freezes implied effort before an admin default changes', () => {
  const frozen = snapshotThinkingPreference({ enabled: true }, levels);
  expect(frozen).toEqual({ enabled: true, effort: 'high' });
  expect(thinkingPayload('openai', 'm', { ...levels, effort: 'low' }, frozen)).toEqual({ reasoning_effort: 'high' });
});
test('automatic remains dynamic in snapshot, reset remains inherited', () => {
  expect(snapshotThinkingPreference({ automatic: true }, budget)).toEqual({ automatic: true });
  expect(snapshotThinkingPreference({}, budget)).toEqual({});
});
test.each(['max_tokens', 'maxOutputTokens', 'max_completion_tokens', 'options'])('raw cannot change final budget constraints through %s', key => expect(() => assertNoThinkingRawConflict({ [key]: 1 })).toThrow());
