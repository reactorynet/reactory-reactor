import ReactorVoiceService, { speechEnginePreference } from '../../services/reactor/voice/ReactorVoiceService';
const es = { language: 'es', providerId: 'local', engine: 'kokoro', voiceId: 'ef_dora' };
const en = { ...es, language: 'en-US', voiceId: 'af_heart' };
const row = (voice: typeof es) => ({ ...voice, allowed: true, available: true });
const setup = (catalogue = [row(es), row(en)]) => {
  const speech = {
    getVoiceCatalogue: jest.fn().mockResolvedValue(catalogue),
    synthesize: jest.fn().mockResolvedValue({ audioBuffer: Buffer.from('wav'), duration: 1, format: 'wav', sampleRate: 24000 }),
  };
  const personas = { getPersona: jest.fn().mockResolvedValue({ appearance: { voice: ['af_heart'], voiceMappings: [es] } }) };
  const context: any = { user: { il8n: { locale: 'es' } }, getService: (id: string) => id.includes('AIPersona') ? personas : speech };
  return { service: new ReactorVoiceService({} as any, context), speech, personas, context };
};
describe('ReactorVoiceService', () => {
  it('routes Spanish agent synthesis without relabeling the voice or dropping engine', async () => {
    const { service, speech } = setup();
    const result = await service.synthesize('Hola', { personaId: 'reactor' });
    expect(result.resolution).toMatchObject({ available: true, voiceId: 'ef_dora', engine: 'kokoro' });
    expect(speech.synthesize).toHaveBeenCalledWith('Hola', { voice: 'ef_dora', providerId: 'local', engine: 'kokoro', language: 'es', speed: undefined });
  });
  it('resolves every request against current principal capabilities without shared caching', async () => {
    const { service, speech } = setup();
    await service.resolve({ personaId: 'reactor' });
    speech.getVoiceCatalogue.mockResolvedValue([row(en)]);
    expect(await service.resolve({ personaId: 'reactor' })).toMatchObject({ available: false });
    expect(speech.getVoiceCatalogue).toHaveBeenCalledTimes(2);
  });
  it('does not synthesize when no compatible voice exists', async () => {
    const { service, speech } = setup([row(en)]);
    expect(await service.synthesize('Hola', { personaId: 'reactor' })).toMatchObject({ audio: null, resolution: { available: false } });
    expect(speech.synthesize).not.toHaveBeenCalled();
  });
  it('uses supplied language ahead of account locale and supports legacy voice-only callers', async () => {
    const { service } = setup();
    expect(await service.resolve({ personaId: 'reactor', language: 'en', voice: 'af_heart' })).toMatchObject({ available: true, source: 'explicit', voiceId: 'af_heart' });
  });
  it('does not let a legacy English voice override Spanish language', async () => {
    const { service } = setup();
    expect(await service.resolve({ personaId: 'reactor', voice: 'af_heart' })).toMatchObject({ available: true, voiceId: 'ef_dora' });
  });
  it('rejects unknown voice, ambiguous engine, incomplete overrides and invalid speed', async () => {
    const { service } = setup([row(es), { ...row(es), engine: 'other' }]);
    await expect(service.resolve({ personaId: 'reactor', voice: 'unknown' })).rejects.toThrow(/catalogue/);
    await expect(service.resolve({ personaId: 'reactor', voice: 'ef_dora' })).rejects.toThrow(/Ambiguous/);
    await expect(service.resolve({ personaId: 'reactor', engine: 'other' })).rejects.toThrow(/requires/);
    await expect(service.resolve({ personaId: 'reactor', speed: 4 })).rejects.toThrow(/speed/);
    expect(await service.resolve({ personaId: 'reactor', voice: 'ef_dora', engine: 'other', speed: 1.2 })).toMatchObject({ available: true, engine: 'other', speed: 1.2 });
  });
  it('falls back to English when the stored account locale is invalid', async () => {
    const { service, context } = setup();
    context.user.il8n.locale = 'en_US';
    expect(await service.resolve({ personaId: 'reactor' })).toMatchObject({ available: true, requestedLanguage: 'en', voiceId: 'af_heart' });
  });
  it('treats an explicit null speed as absent', async () => {
    const { service } = setup();
    const resolution = await service.resolve({ personaId: 'reactor', voice: 'ef_dora', speed: null as any });
    expect(resolution).toMatchObject({ available: true, voiceId: 'ef_dora' });
    expect(resolution).not.toHaveProperty('speed');
  });
  it('reports a missing persona clearly', async () => {
    const { service, personas } = setup();
    personas.getPersona.mockResolvedValue(null);
    await expect(service.resolve({ personaId: 'gone' })).rejects.toThrow('Persona gone is not available');
  });
  it('prefers the primary engine in catalogue fallback unless configured otherwise', async () => {
    const multilingual = { ...row(es), engine: 'chatterbox_multilingual', voiceId: 'cbm_es' };
    const { service, personas } = setup([multilingual, row(es)]);
    personas.getPersona.mockResolvedValue({ appearance: {} });
    const previous = process.env.REACTOR_SPEECH_ENGINE_PREFERENCE;
    try {
      delete process.env.REACTOR_SPEECH_ENGINE_PREFERENCE;
      expect(await service.resolve({ personaId: 'reactor' })).toMatchObject({ engine: 'kokoro', source: 'catalogue' });
      process.env.REACTOR_SPEECH_ENGINE_PREFERENCE = 'chatterbox_multilingual, kokoro';
      expect(await service.resolve({ personaId: 'reactor' })).toMatchObject({ engine: 'chatterbox_multilingual' });
    } finally {
      if (previous === undefined) delete process.env.REACTOR_SPEECH_ENGINE_PREFERENCE;
      else process.env.REACTOR_SPEECH_ENGINE_PREFERENCE = previous;
    }
    expect(speechEnginePreference(' a, b ,,')).toEqual(['a', 'b']);
  });
  it('rejects deployments without a catalogue-aware speech backend', async () => {
    const { service, speech } = setup();
    delete (speech as any).getVoiceCatalogue;
    await expect(service.resolve({ personaId: 'reactor' })).rejects.toThrow(/updated reactory-speech/);
  });
});
