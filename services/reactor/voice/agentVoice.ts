import type { IAIAppearance, IAgentVoiceMapping } from '../../../types/service.types';

/** Canonical application language, never the engine-specific phonemizer locale. */
export function normalizeVoiceLanguage(language: string): string {
  if (typeof language !== 'string' || !language.trim()) throw new Error('Voice language is required');
  const tag = Intl.getCanonicalLocales(language.trim())[0];
  if (!tag || tag === 'und' || tag.startsWith('und-')) throw new Error('Voice language must be defined');
  // BCP 47 also permits 5–8 letter primary subtags, so Intl accepts words such
  // as "english". Every language a UI or speech catalogue uses is ISO 639 (2–3
  // letters); anything longer is a label, not a language code.
  if (!/^[a-z]{2,3}(?:-|$)/.test(tag)) throw new Error('Voice language must start with a 2–3 letter language code');
  return tag;
}

/** Stored account locales are server data that may predate validation (for
 * example `en_ZA`). An invalid value must not block chat or speech, so it falls
 * back instead of throwing; client-supplied languages stay strictly validated. */
export function accountVoiceLanguage(locale: unknown, fallback = 'en'): string {
  try {
    return normalizeVoiceLanguage(locale as string);
  } catch {
    return fallback;
  }
}

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/;
const mappingKeys = new Set(['language', 'providerId', 'engine', 'voiceId', 'speed']);

/** Shared by YAML ingestion and TypeScript resolution. Reject unknown routing
 * fields rather than letting a user layer carry credentials or endpoint URLs. */
export function normalizeVoiceMappings(input: unknown): IAgentVoiceMapping[] {
  if (!Array.isArray(input)) throw new Error('appearance.voiceMappings must be an array');
  if (Object.keys(input).length !== input.length) throw new Error('appearance.voiceMappings must not contain sparse entries');
  const languages = new Set<string>();
  return input.map((value, index) => {
    const label = `appearance.voiceMappings[${index}]`;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
    if (Object.keys(value).some(key => !mappingKeys.has(key))) throw new Error(`${label} has unsupported fields`);
    const language = normalizeVoiceLanguage(value.language);
    if (languages.has(language)) throw new Error(`${label} duplicates language ${language}`);
    languages.add(language);
    for (const key of ['providerId', 'engine', 'voiceId']) {
      if (typeof value[key] !== 'string' || !identifier.test(value[key])) throw new Error(`${label}.${key} must be an identifier`);
    }
    if (value.speed !== undefined && (typeof value.speed !== 'number' || !Number.isFinite(value.speed) || value.speed < 0.5 || value.speed > 2)) {
      throw new Error(`${label}.speed must be between 0.5 and 2`);
    }
    return {
      language, providerId: value.providerId, engine: value.engine, voiceId: value.voiceId,
      ...(value.speed !== undefined ? { speed: value.speed } : {}),
    };
  });
}

export function normalizeAgentAppearance(input: IAIAppearance | undefined): IAIAppearance | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('appearance must be an object');
  if (input.voice !== undefined && (!Array.isArray(input.voice) || input.voice.some(id => typeof id !== 'string' || !id.trim()))) {
    throw new Error('appearance.voice must be an array of voice identifiers');
  }
  return {
    ...input,
    ...(input.voice !== undefined ? { voice: [...input.voice] } : {}),
    ...(input.voiceMappings !== undefined ? { voiceMappings: normalizeVoiceMappings(input.voiceMappings) } : {}),
  };
}

/** Omission inherits; [] clears; a supplied locale replaces just that locale.
 * Other appearance properties keep the existing shallow override semantics. */
export function mergeAgentAppearance(existing?: IAIAppearance, override?: IAIAppearance): IAIAppearance | undefined {
  const base = normalizeAgentAppearance(existing);
  const layer = normalizeAgentAppearance(override);
  if (!layer) return base;
  if (layer.voiceMappings === undefined || layer.voiceMappings.length === 0) return { ...base, ...layer };
  const mappings = new Map((base?.voiceMappings || []).map(mapping => [mapping.language, mapping]));
  layer.voiceMappings.forEach(mapping => mappings.set(mapping.language, mapping));
  return { ...base, ...layer, voiceMappings: [...mappings.values()] };
}

/** Catalogue projection supplied by the speech adapter. Availability and access
 * must be evaluated for the current principal, not cached globally per persona. */
export interface AgentVoiceDescriptor {
  providerId: string;
  engine: string;
  voiceId: string;
  language: string;
  locale?: string;
  available: boolean;
  allowed: boolean;
}

export type AgentVoiceResolutionSource = 'explicit' | 'agent-exact' | 'agent-base' | 'legacy' | 'application' | 'catalogue';
export interface AgentVoiceResolutionInput {
  language: string;
  appearance?: IAIAppearance;
  explicit?: IAgentVoiceMapping;
  applicationDefaults?: IAgentVoiceMapping[];
  /** Engines to try first in generic catalogue fallback, most preferred first.
   * Unlisted engines rank after listed ones. */
  enginePreference?: readonly string[];
  catalogue: readonly AgentVoiceDescriptor[];
}
export type AgentVoiceResolution = {
  available: true;
  requestedLanguage: string;
  effectiveLanguage: string;
  providerId: string;
  engine: string;
  voiceId: string;
  engineLocale?: string;
  speed?: number;
  source: AgentVoiceResolutionSource;
  diagnostics: string[];
} | {
  available: false;
  requestedLanguage: string;
  reason: 'no-compatible-voice';
  diagnostics: string[];
};

const baseLanguage = (tag: string) => tag.split('-')[0];
// Codes that name the same spoken language but that Intl does not canonicalise
// to one another. Browsers report Norwegian Bokmål as `nb`; speech catalogues
// commonly label the voice `no`.
const languageAliases: Record<string, string> = { nb: 'no' };
const languageFamily = (tag: string) => {
  const base = baseLanguage(tag);
  return languageAliases[base] || base;
};
// Regional accents may fall back; incompatible writing systems must not (e.g.
// zh-Hant vs zh-Hans, or sr-Latn vs sr-Cyrl). maximize also resolves implicit scripts.
const sameLanguage = (left: string, right: string) =>
  languageFamily(left) === languageFamily(right) &&
  new Intl.Locale(left).maximize().script === new Intl.Locale(right).maximize().script;
const identity = (voice: AgentVoiceDescriptor) => JSON.stringify([voice.providerId, voice.engine, voice.voiceId]);
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** Pure, deterministic selection; never performs I/O or silently chooses a voice
 * from another language. The returned metadata is ready for Phase 2 transport. */
export function resolveAgentVoice(input: AgentVoiceResolutionInput): AgentVoiceResolution {
  const requestedLanguage = normalizeVoiceLanguage(input.language);
  const appearance = normalizeAgentAppearance(input.appearance);
  const defaults = normalizeVoiceMappings(input.applicationDefaults || []);
  const diagnostics: string[] = [];
  const seen = new Set<string>();
  // An exact tag only means something when the request names a region or
  // script (es-MX, en-GB, zh-Hant). For a bare request such as `es`, a catalogue
  // row labelled `es` is no better than one labelled `es-ES`, so it must not beat
  // the engine preference: otherwise whichever engine labels voices with bare tags
  // (and sorts first) wins every fallback.
  const regionalRequest = requestedLanguage !== baseLanguage(requestedLanguage);
  const preference = input.enginePreference || [];
  const engineRank = (engine: string) => {
    const index = preference.indexOf(engine);
    return index < 0 ? preference.length : index;
  };
  const catalogue = input.catalogue.map(voice => {
    if (seen.has(identity(voice))) throw new Error('Duplicate provider/engine/voice identity in catalogue');
    seen.add(identity(voice));
    return { ...voice, language: normalizeVoiceLanguage(voice.language) };
  }).sort((a, b) => {
    const aExact = regionalRequest && a.language === requestedLanguage ? 0 : 1;
    const bExact = regionalRequest && b.language === requestedLanguage ? 0 : 1;
    return aExact - bExact || engineRank(a.engine) - engineRank(b.engine) || compare(identity(a), identity(b));
  });

  const select = (candidates: AgentVoiceDescriptor[], source: AgentVoiceResolutionSource, mapping?: IAgentVoiceMapping): AgentVoiceResolution | undefined => {
    for (const voice of candidates) {
      if (!sameLanguage(voice.language, requestedLanguage) || (mapping && !sameLanguage(mapping.language, voice.language))) {
        diagnostics.push(`${source}:language-mismatch`);
      } else if (voice.allowed !== true) {
        diagnostics.push(`${source}:access-denied`);
      } else if (voice.available !== true) {
        diagnostics.push(`${source}:unavailable`);
      } else {
        return {
          available: true, requestedLanguage, effectiveLanguage: voice.language,
          providerId: voice.providerId, engine: voice.engine, voiceId: voice.voiceId,
          ...(voice.locale ? { engineLocale: voice.locale } : {}),
          ...(mapping?.speed !== undefined ? { speed: mapping.speed } : {}),
          source, diagnostics,
        };
      }
    }
    return undefined;
  };
  const fromMapping = (mapping: IAgentVoiceMapping, source: AgentVoiceResolutionSource) => {
    if (!sameLanguage(mapping.language, requestedLanguage)) {
      diagnostics.push(`${source}:language-mismatch`);
      return undefined;
    }
    const candidates = catalogue.filter(voice => voice.providerId === mapping.providerId && voice.engine === mapping.engine && voice.voiceId === mapping.voiceId);
    if (!candidates.length) diagnostics.push(`${source}:not-in-catalogue`);
    return select(candidates, source, mapping);
  };
  if (input.explicit) {
    const result = fromMapping(normalizeVoiceMappings([input.explicit])[0], 'explicit');
    if (result) return result;
  }
  const matching = (mappings: IAgentVoiceMapping[]) => [
    mappings.find(mapping => mapping.language === requestedLanguage),
    requestedLanguage !== baseLanguage(requestedLanguage) ? mappings.find(mapping => mapping.language === baseLanguage(requestedLanguage)) : undefined,
  ].filter((mapping): mapping is IAgentVoiceMapping => !!mapping);
  for (const mapping of matching(appearance?.voiceMappings || [])) {
    const result = fromMapping(mapping, mapping.language === requestedLanguage ? 'agent-exact' : 'agent-base');
    if (result) return result;
  }
  for (const voiceId of appearance?.voice || []) {
    const result = select(catalogue.filter(voice => voice.voiceId === voiceId), 'legacy');
    if (result) return result;
  }
  for (const mapping of matching(defaults)) {
    const result = fromMapping(mapping, 'application');
    if (result) return result;
  }
  const result = select(catalogue.filter(voice => sameLanguage(voice.language, requestedLanguage)), 'catalogue');
  return result || { available: false, requestedLanguage, reason: 'no-compatible-voice', diagnostics };
}
