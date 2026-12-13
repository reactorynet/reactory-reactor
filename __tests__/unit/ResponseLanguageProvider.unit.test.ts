import { nextResponseLanguage } from '../../services/reactor/language/responseLanguage';
import AIProviderBase from '../../services/reactor/providers/AIProviderBase';
jest.mock('../../services/reactor/conversationHistoryLoader', () => ({ loadHistoryForContext: jest.fn() }));
jest.mock('../../models/ReactorChatState', () => ({ __esModule: true, default: {} }));
jest.mock('../../services/reactor/providers/AIProviderError', () => ({ AIProviderError: class extends Error {} }));

const sharedPersona: any = { id: 'reactor', prompts: { system: { role: 'system', content: 'Original persona' } }, tools: [], macros: [] };
const createProvider = (persisted: any = undefined) => {
  const provider: any = Object.create(AIProviderBase.prototype);
  provider.context = { user: { il8n: { locale: 'en' }, id: 'user', fullName: () => 'User' }, error: jest.fn(), utils: { lodash: { template: (text: string) => () => text } } };
  provider.initializeClient = jest.fn().mockResolvedValue(undefined);
  provider.loadChatState = jest.fn(async () => {
    provider.chatStateModel = { responseLanguageState: persisted };
    provider.chatState = { history: [{ role: 'system', content: 'Persisted persona' }], persona: sharedPersona };
    return false;
  });
  return provider;
};
describe('provider runtime language integration', () => {
  it('scopes every initialized history and persona without changing the shared persona', async () => {
    const provider = createProvider(nextResponseLanguage(undefined, { language: 'es' }));
    await provider.initialize('session', sharedPersona);
    expect(provider.chatState.history[0].content).toContain('Respond in es.');
    expect(provider.chatState.persona.prompts.system.content).toContain('Respond in es.');
    expect(provider.createSystemPrompt(provider.chatState.persona).content).toContain('Respond in es.');
    expect(sharedPersona.prompts.system.content).toBe('Original persona');
  });
  it('prefers a frozen generation snapshot to changing persisted state', async () => {
    const provider = createProvider(nextResponseLanguage(undefined, { language: 'de' }));
    const snapshot = nextResponseLanguage(undefined, { language: 'fr' });
    await provider.initialize('session', sharedPersona, snapshot);
    snapshot.responseLanguage = 'it';
    expect(provider.createSystemPrompt(sharedPersona).content).toContain('Respond in fr.');
    expect(provider.chatState.history[0].content).not.toContain('Respond in de.');
  });
  it('clears prior snapshot when the provider is initialized for another conversation', async () => {
    const provider = createProvider();
    await provider.initialize('first', sharedPersona, nextResponseLanguage(undefined, { language: 'es' }));
    await provider.initialize('second', sharedPersona);
    expect(provider.chatState.history[0].content).toContain('Respond in en.');
    expect(provider.createSystemPrompt(sharedPersona).content).not.toContain('Respond in es.');
  });
  it('ignores empty legacy Mongo subdocuments and falls back to account selection', async () => {
    const provider = createProvider({});
    await provider.initialize('legacy', sharedPersona);
    expect(provider.chatState.history[0].content).toContain('Respond in en.');
  });
});
