import Reactory from '@reactorynet/reactory-core';
import { service } from '@reactory/server-core/application/decorators/service';
import type { IAIPersona } from '../../../types/service.types';
import { AgentVoiceDescriptor, AgentVoiceResolution, accountVoiceLanguage, normalizeVoiceLanguage, resolveAgentVoice } from './agentVoice';

/** Engines tried first when an agent has no mapping for the requested language.
 * Defaults to the real-time primary engine so fallback never lands on a slower
 * expressive engine just because its id sorts first. Comma-separated. */
export const speechEnginePreference = (value = process.env.REACTOR_SPEECH_ENGINE_PREFERENCE): string[] =>
  (value ?? 'kokoro').split(',').map(engine => engine.trim()).filter(Boolean);

export interface ReactorVoiceRequest {
  personaId: string;
  language?: string;
  voice?: string;
  providerId?: string;
  engine?: string;
  speed?: number;
}
interface SpeechBackend extends Reactory.Service.IReactoryService {
  getVoiceCatalogue(): Promise<AgentVoiceDescriptor[]>;
  synthesize(text: string, options: { voice: string; providerId: string; engine: string; language: string; speed?: number }): Promise<{
    audioBuffer: Buffer; format: string; duration: number; sampleRate: number;
    providerId?: string; engine?: string; voice?: string; language?: string;
  }>;
}

/** Shared routing for voice-session responses and persona-aware standalone TTS.
 * The catalogue and access decisions come from the server speech service, never
 * from client arguments. No persona or permission cache is shared across users. */
@service({
  id: 'reactor.ReactorVoiceService@1.0.0', name: 'Reactor Voice Service',
  nameSpace: 'reactor', serviceType: 'speech',
  description: 'Resolve agent language mappings against the authorized speech catalogue',
})
export default class ReactorVoiceService {
  constructor(_props: Reactory.Service.IReactoryServiceProps, public context: Reactory.Server.IReactoryContext) {}
  nameSpace = 'reactor';
  name = 'ReactorVoiceService';
  version = '1.0.0';

  private speech(): SpeechBackend {
    const speech = this.context.getService<SpeechBackend>('speech.SpeechService@1.0.0');
    if (typeof speech?.getVoiceCatalogue !== 'function') {
      throw new Error('Language-aware speech requires the updated reactory-speech module');
    }
    return speech;
  }

  async resolve(input: ReactorVoiceRequest): Promise<AgentVoiceResolution> {
    // A client-supplied language is validated strictly; the stored account
    // locale falls back to English rather than failing the request.
    const language = input.language
      ? normalizeVoiceLanguage(input.language)
      : accountVoiceLanguage((this.context.user as any)?.il8n?.locale);
    // GraphQL sends null for an unset nullable Float; treat it as absent.
    const speed = input.speed ?? undefined;
    const personaProvider = this.context.getService<Reactory.Service.IReactoryService & { getPersona(id: string): Promise<IAIPersona> }>('reactor.AIPersonaProvider@1.0.0');
    const persona = await personaProvider.getPersona(input.personaId);
    if (!persona) throw new Error(`Persona ${input.personaId} is not available`);
    const catalogue = await this.speech().getVoiceCatalogue();
    // Legacy clients supply only a voice ID. Obtain provider/engine/language from
    // authorized catalogue metadata; do not guess an engine or relabel its language.
    let explicit;
    if (input.voice) {
      const candidates = catalogue.filter(voice => voice.voiceId === input.voice &&
        (!input.providerId || voice.providerId === input.providerId) && (!input.engine || voice.engine === input.engine));
      const candidate = candidates.find(voice => voice.available && voice.allowed) || candidates[0];
      if (!candidate) throw new Error('Requested voice is not in the speech catalogue');
      const identities = new Set(candidates.map(voice => `${voice.providerId}:${voice.engine}`));
      if (identities.size > 1) throw new Error('Ambiguous voice ID: specify providerId and engine');
      explicit = { language: candidate.language, providerId: candidate.providerId, engine: candidate.engine, voiceId: candidate.voiceId, speed };
    } else if (input.providerId || input.engine) {
      throw new Error('A provider or engine override requires a voice ID');
    }
    const resolved = resolveAgentVoice({
      language, appearance: persona.appearance, explicit, catalogue, enginePreference: speechEnginePreference(),
    });
    if (speed !== undefined) {
      if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) throw new Error('Speech speed must be between 0.5 and 2');
      if (resolved.available) return { ...resolved, speed };
    }
    return resolved;
  }

  async synthesize(text: string, input: ReactorVoiceRequest): Promise<{ resolution: AgentVoiceResolution; audio: Awaited<ReturnType<SpeechBackend['synthesize']>> | null }> {
    const resolution = await this.resolve(input);
    if (!resolution.available) return { resolution, audio: null };
    const audio = await this.speech().synthesize(text, {
      voice: resolution.voiceId, providerId: resolution.providerId, engine: resolution.engine,
      language: resolution.requestedLanguage, speed: resolution.speed,
    });
    return { resolution, audio };
  }
}
