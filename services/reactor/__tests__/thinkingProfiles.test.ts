import fs from 'fs';
import { loadProviders } from '../../../ai/providers/provider-loader';
import { applyThinkingProfile, canonicalModelId, loadThinkingProfiles } from '../../../ai/providers/thinking-profiles';
import { validateThinkingAdapter } from '../thinking';
import { buildThinkingSnapshot } from '../thinkingSnapshot';
import Service from '../ReactorProviderService';

const mockFind = jest.fn();
jest.mock('../../../models', () => ({ ReactorPostgresDataSource: { isInitialized: true, getRepository: () => ({ find: (...args: any[]) => mockFind(...args) }) } }));

const legacy = { mode: 'adaptive' as const, effort: 'high', display: 'summarized' as const };
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const snapshot = (modelId: string, metadata: any, extra: any = {}) =>
  buildThinkingSnapshot({ turnId: 't', providerId: 'p', modelId, type: 'bedrock', metadata, ...extra });

describe('canonicalModelId', () => {
  test.each([
    ['eu.anthropic.claude-opus-5-5', 'claude-opus-5-5'],
    ['us-gov.anthropic.claude-sonnet-5', 'claude-sonnet-5'],
    ['anthropic.claude-haiku-4-5-20251001-v1:0', 'claude-haiku-4-5'],
    ['claude-haiku-4-5@20251001', 'claude-haiku-4-5'],
    ['claude-opus-5', 'claude-opus-5'],
  ])('%s is %s', (id, expected) => expect(canonicalModelId(id)).toBe(expected));
});

describe('applyThinkingProfile', () => {
  test('completes a row written before the capability fields existed, keeping its defaults', () => {
    expect(applyThinkingProfile('bedrock', 'eu.anthropic.claude-opus-5-5', legacy, 32000)).toEqual({
      supported: true, canDisable: false, control: 'levels', levels: LEVELS, mode: 'adaptive', effort: 'high', display: 'summarized',
    });
  });
  test('treats the nulls the editor used to store as unset', () => {
    expect(applyThinkingProfile('anthropic', 'claude-opus-4-8', { mode: null, effort: null, display: null } as any))
      .toMatchObject({ supported: true, mode: 'adaptive' });
  });
  test('an administrator\'s own capabilities win, including "unsupported"', () => {
    for (const own of [{ supported: false }, { supported: true, control: 'levels' as const, levels: ['low'] }, { control: 'toggle' as const }]) {
      expect(applyThinkingProfile('anthropic', 'claude-opus-5-5', own)).toBe(own);
    }
  });
  test('does not guess: near misses and other services are left alone', () => {
    expect(applyThinkingProfile('anthropic', 'claude-opus-5-5-preview', legacy)).toBe(legacy);
    expect(applyThinkingProfile('anthropic', 'claude-opus-9', undefined)).toBeUndefined();
    expect(applyThinkingProfile('openai', 'claude-opus-5-5', legacy)).toBe(legacy);
  });
  test('mode none stays off by default where the model can be turned off', () => {
    expect(applyThinkingProfile('anthropic', 'claude-haiku-4-5', { mode: 'none' })).toMatchObject({ control: 'budget', mode: 'budget', defaultEnabled: false });
    expect(applyThinkingProfile('bedrock', 'us.anthropic.claude-opus-5-5', { mode: 'none' })!.defaultEnabled).toBeUndefined();
  });
  test('a budget stays below a small output limit', () => {
    expect(applyThinkingProfile('anthropic', 'claude-haiku-4-5', { mode: 'none' }, 8000)).toMatchObject({ budgetMax: 7999, defaultBudget: 7999 });
  });
  test('keeps the entry as it is when the profile cannot be valid for it', () => {
    // An output limit below the smallest thinking budget leaves no valid range.
    const own = { mode: 'none' as const };
    expect(applyThinkingProfile('anthropic', 'claude-haiku-4-5', own, 900)).toBe(own);
  });
  test.each([
    ['unreadable', () => { throw new Error('ENOENT'); }],
    ['malformed', () => 'profiles: [unclosed'],
    ['empty', () => ''],
  ])('an %s profile file leaves every model with its own entry', (_name, read) => {
    jest.isolateModules(() => {
      const fresh = require('../../../ai/providers/thinking-profiles');
      const readFile = jest.spyOn(fs, 'readFileSync').mockImplementation(read as any);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        expect(fresh.loadThinkingProfiles()).toEqual([]);
        expect(fresh.applyThinkingProfile('anthropic', 'claude-opus-5-5', legacy)).toBe(legacy);
      } finally { readFile.mockRestore(); warn.mockRestore(); }
    });
  });
  test('drops a default effort the model does not have', () => {
    expect(applyThinkingProfile('anthropic', 'claude-opus-4-6', { mode: 'adaptive', effort: 'xhigh' })!.effort).toBeUndefined();
  });
});

test('every profile is valid for every service it names', () => {
  expect(loadThinkingProfiles().length).toBeGreaterThan(0);
  for (const { types, models, thinking } of loadThinkingProfiles()) for (const type of types) for (const id of models) {
    expect(() => validateThinkingAdapter(type, type === 'bedrock' ? `eu.anthropic.${id}` : id, thinking, 16000)).not.toThrow();
  }
});

test('every shipped Claude model ends up with a usable control', () => {
  const claude = loadProviders().filter((p) => ['anthropic', 'amazon-bedrock'].includes(p.id))
    .flatMap((p) => p.models.filter((m) => m.id.includes('claude')).map((m) => ({ type: p.providerType!, m })));
  expect(claude.length).toBeGreaterThanOrEqual(8);
  for (const { type, m } of claude) expect(applyThinkingProfile(type, m.id, m.thinking, m.maxOutputTokens)).toMatchObject({ supported: true });
});

test('a registry read serves capabilities for a database-only model without changing the row', async () => {
  const row = { modelKey: 'eu.anthropic.claude-opus-5-5', name: 'Claude Opus 5.5 (Bedrock, Frankfurt)', capabilities: [], maxOutputTokens: 32000, thinkingConfig: { ...legacy } };
  mockFind.mockResolvedValue([{ id: 'amazon-bedrock-eu', name: 'EU', providerType: 'bedrock', models: [row] }]);
  const svc: any = Object.create(Service.prototype);
  Object.assign(svc, { providers: new Map(), dbLoaded: false, loadPromise: null, registryReadFailed: false, registryLoadedAt: 0, loadedRegistryRevision: -1, context: { warn: jest.fn() } });
  const provider = await svc.getThinkingProvider('amazon-bedrock-eu');
  expect(provider.models[0].thinking).toMatchObject({ supported: true, control: 'levels', levels: LEVELS, effort: 'high' });
  expect(row.thinkingConfig).toEqual(legacy);
});

describe('turns on a profiled model', () => {
  const id = 'eu.anthropic.claude-opus-5-5';
  const opus = applyThinkingProfile('bedrock', id, legacy, 32000);

  test('model default, then the conversation\'s choice, reach the request', () => {
    expect(snapshot(id, opus).resolvedThinking).toEqual({ thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' } });
    const chosen = snapshot(id, opus, { preference: { effort: 'low' } });
    expect(chosen.resolvedThinking!.output_config).toEqual({ effort: 'low' });
    expect(chosen.effective.sources.effort).toBe('conversation');
  });
  test('the default request is the same as before the model had capabilities', () => {
    expect(snapshot(id, opus).resolvedThinking).toEqual(snapshot(id, legacy).resolvedThinking);
  });
  test('persona defaults the model cannot honour are skipped, not fatal', () => {
    const run = (persona: any) => snapshot(id, opus, { persona }).resolvedThinking!;
    expect(run({ enableThinking: false }).thinking.type).toBe('adaptive');
    expect(run({ reasoningEffort: 'minimal' }).output_config).toEqual({ effort: 'high' });
    const haiku = applyThinkingProfile('anthropic', 'claude-haiku-4-5', { mode: 'budget' });
    expect(buildThinkingSnapshot({ turnId: 't', providerId: 'p', modelId: 'claude-haiku-4-5', type: 'anthropic', metadata: haiku, persona: { thinkingBudget: 90000 } })
      .resolvedThinking).toEqual({ thinking: { type: 'enabled', budget_tokens: 10000 } });
  });
  test('structured output with reasoningEffort still runs, and never sends "disabled" to a model that refuses it', () => {
    const config: any = { structuredOutput: { schema: { type: 'object' } }, reasoningEffort: 'high' };
    // Fable 5 always thinks and still accepts a forced tool, unlike Claude 5.5 and later.
    const fableId = 'us.anthropic.claude-fable-5';
    const fable = applyThinkingProfile('bedrock', fableId, legacy);
    expect(snapshot(fableId, fable, { config }).resolvedThinking).toEqual({});
    const sonnet = applyThinkingProfile('bedrock', 'eu.anthropic.claude-sonnet-5', legacy);
    expect(snapshot('eu.anthropic.claude-sonnet-5', sonnet, { config }).resolvedThinking).toEqual({ thinking: { type: 'disabled' } });
    expect(() => snapshot(fableId, fable, { config: { ...config, thinking: { effort: 'low' } } })).toThrow(/forced structured output/);
  });
  test('a model without effort levels ignores the reasoningEffort hint', () => {
    const haiku = applyThinkingProfile('anthropic', 'claude-haiku-4-5', { mode: 'none' });
    expect(buildThinkingSnapshot({ turnId: 't', providerId: 'p', modelId: 'claude-haiku-4-5', type: 'anthropic', metadata: haiku, config: { reasoningEffort: 'high' } as any })
      .resolvedThinking).toEqual({ thinking: { type: 'disabled' } });
  });
});
