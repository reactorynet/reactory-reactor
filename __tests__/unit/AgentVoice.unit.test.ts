import fs from 'fs';
import os from 'os';
import path from 'path';
import * as yaml from 'js-yaml';
import PersonaLoaderService from '../../ai/persona/loader/persona-loader';
import type { IAIAppearance, IAgentVoiceMapping } from '../../types/service.types';
import { AgentVoiceDescriptor, accountVoiceLanguage, mergeAgentAppearance, normalizeVoiceMappings, resolveAgentVoice } from '../../services/reactor/voice/agentVoice';

const es: IAgentVoiceMapping = { language: 'es', providerId: 'local', engine: 'kokoro', voiceId: 'ef_dora' };
const en: IAgentVoiceMapping = { ...es, language: 'en', voiceId: 'am_adam' };
const mx: IAgentVoiceMapping = { ...es, language: 'es-MX', voiceId: 'mexican' };
const descriptor = (mapping: IAgentVoiceMapping, extra: Partial<AgentVoiceDescriptor> = {}): AgentVoiceDescriptor => ({
  ...mapping, available: true, allowed: true, ...extra,
});
const catalogue = [descriptor(en, { language: 'en-US' }), descriptor(es), descriptor(mx)];

const loader = () => {
  const service = new PersonaLoaderService({} as any, { log: jest.fn(), warn: jest.fn(), error: jest.fn() } as any);
  service.setMacroService({ listAllMacros: (): unknown[] => [] } as any);
  service.populateRegistries();
  return service;
};
const load = (appearance?: IAIAppearance) => loader().loadFromString(yaml.dump({ id: 'voice-test', name: 'Voice Test', appearance }));

describe('agent voice configuration', () => {
  it('has equivalent TypeScript and YAML normalization/resolution', () => {
    const appearance = { voice: ['am_adam'], voiceMappings: [{ ...es, language: 'ES' }], face: ['face.png'] };
    const persona = load(appearance);
    expect(persona.appearance).toEqual({ ...appearance, voiceMappings: [es] });
    expect(resolveAgentVoice({ language: 'es', appearance, catalogue })).toEqual(resolveAgentVoice({ language: 'es', appearance: persona.appearance, catalogue }));
  });
  it('preserves appearance through save and reload', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-voice-'));
    try {
      const service = loader();
      const persona = load({ voice: ['am_adam'], voiceMappings: [es, en], hair: ['short'] });
      const file = path.join(dir, 'agent.yaml');
      service.saveToFile(persona, file);
      expect(service.loadFromFile(file).appearance).toEqual(persona.appearance);
    } finally { fs.unlinkSync(path.join(dir, 'agent.yaml')); fs.rmdirSync(dir); }
  });
  it('supports agents with no appearance or only legacy voices', () => {
    expect(load().appearance).toBeUndefined();
    expect(load({ voice: ['am_adam'] }).appearance).toEqual({ voice: ['am_adam'] });
  });
  it('merges by normalized locale without losing unrelated properties or mutating inputs', () => {
    const original = load({ voice: ['am_adam'], voiceMappings: [en, es], face: ['face.png'] });
    const before = JSON.stringify(original);
    const updated = loader().mergeWithExisting(original, { id: original.id, name: original.name, appearance: { voiceMappings: [{ ...es, language: 'ES', voiceId: 'other' }, mx] } });
    expect(updated.appearance).toEqual({ voice: ['am_adam'], face: ['face.png'], voiceMappings: [en, { ...es, voiceId: 'other' }, mx] });
    expect(JSON.stringify(original)).toBe(before);
  });
  it('inherits omitted mappings and clears only an explicit empty array', () => {
    const original = load({ voice: ['am_adam'], voiceMappings: [es], face: ['face.png'] });
    expect(loader().mergeWithExisting(original, { id: original.id, name: 'new' }).appearance).toEqual(original.appearance);
    expect(mergeAgentAppearance(original.appearance, { voiceMappings: [] })).toEqual({ ...original.appearance, voiceMappings: [] });
    expect(mergeAgentAppearance(original.appearance, { voice: [] })?.voiceMappings).toEqual([es]);
  });
  it('supports replacement and creation modes with normalized appearance', () => {
    const existing = load({ voiceMappings: [en] });
    for (const mode of ['replace', 'create'] as const) {
      const updated = loader().mergeWithExisting(existing, {
        id: existing.id, name: existing.name, appearance: { voiceMappings: [es] }, merge: { mode },
      });
      expect(updated.appearance?.voiceMappings).toEqual([es]);
    }
  });
  it('keeps TypeScript agent appearance when merging an unrelated YAML override', () => {
    const existing = { ...load(), appearance: { voice: ['am_adam'], voiceMappings: [es], face: ['face.png'] } };
    expect(loader().mergeWithExisting(existing, 'id: voice-test\nname: Renamed').appearance).toEqual(existing.appearance);
  });
  it('preserves mappings in restricted layers without changing the LLM provider', () => {
    const original = load({ voiceMappings: [en] });
    const updated = loader().mergeWithExisting(original, { id: original.id, name: 'new', providerId: 'untrusted', appearance: { voiceMappings: [es] } }, { allowedTools: [], sanitizeConfig: true, restrictMergeMode: true });
    expect(updated.appearance?.voiceMappings).toEqual([en, es]);
    expect(updated.providerId).toBe(original.providerId);
  });
  it.each([
    { language: 'not_a_tag' }, { providerId: 'https://arbitrary.example' },
    { voiceId: '' }, { engine: '' }, { speed: 0 }, { speed: 3 }, { speed: NaN },
    { apiKey: 'must-not-be-accepted' }, { endpoint: 'https://arbitrary.example' },
  ])('rejects invalid routing fields (%p)', patch => {
    expect(() => normalizeVoiceMappings([{ ...es, ...patch }])).toThrow();
    const config: any = { id: 'invalid', name: 'Invalid', appearance: { voiceMappings: [{ ...es, ...patch }] } };
    expect(loader().validateConfig(config).isValid).toBe(false);
    expect(() => loader().mergeWithExisting(load(), config)).toThrow();
  });
  it('rejects duplicate normalized languages and invalid array shapes', () => {
    expect(() => normalizeVoiceMappings([es, { ...es, language: 'ES' }])).toThrow(/duplicates/);
    expect(() => normalizeVoiceMappings(null)).toThrow();
    expect(() => load({ voice: 'bad' } as any)).toThrow();
    expect(() => load(null as any)).toThrow();
  });
});

describe('agent voice resolver', () => {
  it('prefers explicit compatible selection and returns engine locale and speed', () => {
    expect(resolveAgentVoice({ language: 'ES-mx', explicit: { ...es, speed: 0.8 }, appearance: { voiceMappings: [mx] }, catalogue: [descriptor(es, { locale: 'es' }), descriptor(mx)] })).toMatchObject({
      available: true, requestedLanguage: 'es-MX', effectiveLanguage: 'es', providerId: 'local', engine: 'kokoro', voiceId: 'ef_dora', source: 'explicit', engineLocale: 'es', speed: 0.8,
    });
  });
  it('prefers exact agent mapping over base language and other defaults', () => {
    expect(resolveAgentVoice({ language: 'es-MX', appearance: { voiceMappings: [es, mx], voice: ['ef_dora'] }, applicationDefaults: [es], catalogue })).toMatchObject({ available: true, voiceId: 'mexican', source: 'agent-exact' });
  });
  it('falls back to base mapping when an exact voice is unavailable', () => {
    expect(resolveAgentVoice({ language: 'es-MX', appearance: { voiceMappings: [mx, es] }, catalogue: [descriptor(mx, { available: false }), descriptor(es)] })).toMatchObject({ available: true, source: 'agent-base', diagnostics: ['agent-exact:unavailable'] });
  });
  it('falls back when an exact mapping references an unknown voice', () => {
    expect(resolveAgentVoice({ language: 'es-MX', appearance: { voiceMappings: [{ ...mx, voiceId: 'missing' }, es] }, catalogue })).toMatchObject({ available: true, source: 'agent-base', diagnostics: ['agent-exact:not-in-catalogue'] });
  });
  it('retains compatible legacy voice order, but not incompatible English defaults', () => {
    expect(resolveAgentVoice({ language: 'en', appearance: { voice: ['am_adam'] }, catalogue })).toMatchObject({ available: true, source: 'legacy', voiceId: 'am_adam' });
    expect(resolveAgentVoice({ language: 'es', appearance: { voice: ['am_adam', 'ef_dora'] }, catalogue })).toMatchObject({ available: true, source: 'legacy', voiceId: 'ef_dora' });
    expect(resolveAgentVoice({ language: 'es', appearance: { voice: ['am_adam'] }, catalogue: [catalogue[0]] })).toMatchObject({ available: false, reason: 'no-compatible-voice' });
  });
  it('uses application mappings before generic catalogue fallback', () => {
    expect(resolveAgentVoice({ language: 'es-MX', applicationDefaults: [es], catalogue })).toMatchObject({ available: true, source: 'application', voiceId: 'ef_dora' });
  });
  it('does not let a configuration claim a wrong-language catalogue voice', () => {
    const result = resolveAgentVoice({ language: 'es', appearance: { voiceMappings: [{ ...es, voiceId: 'am_adam' }] }, catalogue: [catalogue[0]] });
    expect(result).toMatchObject({ available: false, diagnostics: ['agent-exact:language-mismatch'] });
  });
  it('rejects unavailable or denied voices and fails closed for missing permission flags', () => {
    for (const extra of [{ available: false }, { allowed: false }, { allowed: undefined }]) {
      expect(resolveAgentVoice({ language: 'es', explicit: es, catalogue: [descriptor(es, extra)] })).toMatchObject({ available: false });
    }
  });
  it('can select a permitted provider after a denied explicit provider', () => {
    const permitted = descriptor({ ...es, providerId: 'other' });
    expect(resolveAgentVoice({ language: 'es', explicit: es, catalogue: [descriptor(es, { allowed: false }), permitted] })).toMatchObject({ available: true, providerId: 'other', source: 'catalogue' });
  });
  it('does not confuse same voice ids belonging to different engines', () => {
    expect(resolveAgentVoice({ language: 'es', explicit: { ...es, engine: 'other' }, catalogue: [descriptor(es), descriptor({ ...es, engine: 'other' })] })).toMatchObject({ available: true, engine: 'other', source: 'explicit' });
  });
  it('sorts catalogue fallback deterministically and prefers exact locales', () => {
    expect(resolveAgentVoice({ language: 'es-MX', catalogue })).toMatchObject({ available: true, voiceId: 'mexican' });
    expect(resolveAgentVoice({ language: 'es', catalogue })).toEqual(resolveAgentVoice({ language: 'es', catalogue: [...catalogue].reverse() }));
  });
  it('does not adopt an unrelated regional agent mapping', () => {
    expect(resolveAgentVoice({ language: 'es-ES', appearance: { voiceMappings: [mx] }, catalogue: [descriptor(es)] })).toMatchObject({ available: true, source: 'catalogue' });
  });
  it('returns unavailable for unsupported languages, without changing text language', () => {
    expect(resolveAgentVoice({ language: 'ja', catalogue })).toMatchObject({ available: false, requestedLanguage: 'ja' });
    expect(resolveAgentVoice({ language: 'es', catalogue: [] })).toMatchObject({ available: false });
  });
  it('rejects ambiguous identities and invalid requested languages', () => {
    expect(() => resolveAgentVoice({ language: 'es', catalogue: [descriptor(es), descriptor(es)] })).toThrow(/Duplicate/);
    for (const language of ['', 'und', 'invalid_tag']) expect(() => resolveAgentVoice({ language, catalogue })).toThrow();
  });
  it('does not confuse languages that share a base but use different scripts', () => {
    const simplified = { ...es, language: 'zh-CN', voiceId: 'chinese' };
    expect(resolveAgentVoice({ language: 'zh-Hant', catalogue: [descriptor(simplified)] })).toMatchObject({ available: false });
    expect(resolveAgentVoice({ language: 'zh-Hans', catalogue: [descriptor(simplified)] })).toMatchObject({ available: true });
  });
  it('ranks catalogue fallback by engine preference for bare requests, not by which engine labels voices with bare tags', () => {
    const multilingual = descriptor({ ...es, engine: 'chatterbox_multilingual', voiceId: 'cbm_es' });
    const kokoro = descriptor({ ...es, language: 'es-ES' });
    expect(resolveAgentVoice({ language: 'es', catalogue: [multilingual, kokoro], enginePreference: ['kokoro'] })).toMatchObject({ engine: 'kokoro', voiceId: 'ef_dora' });
    const multilingualEnglish = descriptor({ ...en, engine: 'chatterbox_multilingual', voiceId: 'cbm_en' });
    expect(resolveAgentVoice({ language: 'en', catalogue: [multilingualEnglish, descriptor(en, { language: 'en-US' })], enginePreference: ['kokoro'] })).toMatchObject({ engine: 'kokoro', voiceId: 'am_adam' });
  });
  it('still prefers an exact regional voice over engine preference', () => {
    const british = descriptor({ ...en, language: 'en-GB', engine: 'other', voiceId: 'gb_voice' });
    expect(resolveAgentVoice({ language: 'en-GB', catalogue: [descriptor(en, { language: 'en-US' }), british], enginePreference: ['kokoro'] })).toMatchObject({ voiceId: 'gb_voice' });
  });
  it('treats Norwegian Bokmål (nb) and Norwegian (no) as the same language', () => {
    const norwegian = descriptor({ ...es, language: 'no', voiceId: 'nor' });
    expect(resolveAgentVoice({ language: 'nb-NO', catalogue: [norwegian] })).toMatchObject({ available: true, voiceId: 'nor' });
  });
  it('falls back to English for an invalid stored account locale instead of throwing', () => {
    expect(accountVoiceLanguage('en_US')).toBe('en');
    expect(accountVoiceLanguage(undefined)).toBe('en');
    expect(accountVoiceLanguage('es-mx')).toBe('es-MX');
  });
  it('rejects sparse mapping arrays instead of bypassing validation', () => {
    expect(() => normalizeVoiceMappings(new Array(1))).toThrow(/sparse/);
  });
  it('does not mutate the catalogue or mappings', () => {
    const appearance = { voiceMappings: [es] };
    const before = JSON.stringify({ appearance, catalogue });
    resolveAgentVoice({ language: 'es', appearance, catalogue });
    expect(JSON.stringify({ appearance, catalogue })).toBe(before);
  });
});
