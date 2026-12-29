import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ObjectId } from 'mongodb';
import ReactorProviderService from '../ReactorProviderService';
import ReactorConversationService from '../ReactorConversationService';
import ReactorConversationModel from '../../../models/ReactorChatState';

const mockDataSource: any = { isInitialized: false, getRepository: jest.fn() };
jest.mock('../../../models', () => {
  const actual = jest.requireActual('../../../models');
  return { ...actual, get ReactorPostgresDataSource() { return mockDataSource; } };
});

/**
 * Provider and model access through the real services: the registry decides who may use what,
 * and the conversation service asks it before every request. `Example Gemini` is limited to
 * EX_GEMINI, its Neon model also to EX_GEMINI_NEON; `Example Off` is disabled.
 */
const as = (...roles: string[]): any => ({
  user: { _id: new ObjectId(), roles, authentications: [], setAuthentication: jest.fn(), save: jest.fn() },
  partner: { auth_config: [] },
  hasRole: (role: string) => roles.includes(role),
  getService: jest.fn(),
  log: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(),
});

const model = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, capabilities: ['text-generation'], ...extra });

describe('AI provider access', () => {
  let home: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-access-'));
    fs.mkdirSync(path.join(home, '.reactor'));
    fs.writeFileSync(path.join(home, '.reactor', 'providers.yaml'), JSON.stringify({
      providers: [
        { id: 'Ex-Gemini', name: 'Example Gemini', roles: ['USER', 'EX_GEMINI'], defaultModel: 'neon', models: [model('neon', { roles: ['EX_GEMINI_NEON'] }), model('flash')] },
        { id: 'ex-open', name: 'Example Open', models: [model('open-1')] },
        { id: 'ex-off', name: 'Example Off', models: [model('off-1')] },
      ],
    }));
    savedHome = process.env.HOME;
    process.env.HOME = home;
    mockDataSource.isInitialized = false;
  });

  afterEach(() => {
    process.env.HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  const providerServiceFor = async (context: any) => {
    const service: any = new ReactorProviderService({} as any, context);
    await service.updateProvider('ex-off', { isEnabled: false });
    return service as ReactorProviderService;
  };
  const listed = async (context: any) =>
    (await (await providerServiceFor(context)).getUsableProviders())
      .filter((p) => p.id.toLowerCase().startsWith('ex-'))
      .map((p) => `${p.id}:${p.models.map((m) => m.id).join('+')}`);

  describe('ReactorProviderService', () => {
    it('offers each user what their roles allow', async () => {
      expect(await listed(as('USER'))).toEqual(['ex-open:open-1']);
      expect(await listed(as('USER', 'ADMIN'))).toEqual(['ex-open:open-1']);
      expect(await listed(as('USER', 'EX_GEMINI'))).toEqual(['Ex-Gemini:flash', 'ex-open:open-1']);
      expect(await listed(as('USER', 'EX_GEMINI', 'EX_GEMINI_NEON'))).toEqual(['Ex-Gemini:neon+flash', 'ex-open:open-1']);
    });

    it('checks an id in any letter case: conversations store them lowercased', async () => {
      const service = await providerServiceFor(as('USER'));
      await expect(service.assertModelAccess('ex-gemini', 'flash')).rejects.toThrow(/do not have access to Example Gemini/);
      await expect(service.assertModelAccess('EX-OFF', 'off-1')).rejects.toThrow(/turned off/);
      await expect(service.assertModelAccess('ex-open', 'open-1')).resolves.toBeUndefined();
    });

    it('leaves out auth status, and refuses credentials, for a provider the user may not use', async () => {
      const service = await providerServiceFor(as('USER'));
      const ids = (await service.getUserProviderAuth()).map((s) => s.provider);
      expect(ids).toContain('ex-open');
      expect(ids).not.toContain('Ex-Gemini');
      expect(ids).not.toContain('ex-off');
      await expect(service.saveProviderAuth({ providerId: 'Ex-Gemini', credentials: { apiKey: 'k' } })).rejects.toThrow(/do not have access/);
    });

    it('cleans roles on save, and refuses a name that is not a role', async () => {
      const service = await providerServiceFor(as('ADMIN'));
      expect((await service.updateProvider('ex-open', { roles: ['USER', 'ex open'] })).roles).toEqual(['EX_OPEN']);
      expect((await service.updateProvider('ex-open', { roles: [] })).roles).toEqual(['USER']);
      await expect(service.updateProvider('ex-open', { roles: ['no/good'] })).rejects.toThrow(/not a role name/);
      expect((await service.updateModel('open-1', { roles: ['USER'] })).roles).toEqual([]);
      expect((await service.updateModel('open-1', { roles: ['open-one'] })).roles).toEqual(['OPEN_ONE']);
    });

    it("reports the roles in use, for the server's role catalogue", async () => {
      expect(await (await providerServiceFor(as('ADMIN'))).getAccessRoles()).toEqual(['EX_GEMINI', 'EX_GEMINI_NEON']);
    });

    it('refuses everything while the stored settings cannot be read, rather than fall back to open YAML', async () => {
      mockDataSource.isInitialized = true;
      mockDataSource.getRepository.mockReturnValue({ count: jest.fn().mockRejectedValue(new Error('connection lost')) });
      const service = new ReactorProviderService({} as any, as('USER'));
      await expect(service.assertModelAccess('ex-open', 'open-1')).rejects.toThrow(/could not check which AI models you may use/);
      expect(await service.getUsableProviders()).toEqual([]);
    });
  });

  describe('ReactorConversationService', () => {
    const fakeAi = (modelId?: string) => ({
      initialize: jest.fn(async () => undefined),
      excludeInFlightTurn: jest.fn(),
      configurePromptCaching: jest.fn(),
      takePromptCacheState: jest.fn(),
      chat: jest.fn(async () => ({ ok: true })),
      chatState: modelId ? { modelId } : undefined,
    });

    const conversationServiceFor = async (context: any, ai = fakeAi()) => {
      const service: any = Object.create(ReactorConversationService.prototype);
      service.context = context;
      service.sessionLog = jest.fn();
      service.providerService = await providerServiceFor(context);
      // Only the service the code should ask for, so that asking for another one fails.
      service.context = {
        ...context,
        getService: (id: string) => (id === 'reactor.ReactorProviderService@1.0.0' ? service.providerService : undefined),
      };
      for (const name of ['openaiService', 'ollamaService', 'googleAIService', 'anthropicService', 'bedrockService']) service[name] = ai;
      return { service, ai };
    };
    const ask = (service: any, providerId: string, modelId: string) =>
      service.executeProviderChat(providerId, 'chat-1', { id: 'p1', providerId, modelId, config: {} }, { personaId: 'p1', message: 'hi' });

    it.each([
      ['a limited provider', 'ex-gemini', 'flash', ['USER', 'ADMIN']],
      ['a limited model', 'ex-gemini', 'neon', ['USER', 'EX_GEMINI']],
      ['a disabled provider', 'ex-off', 'off-1', ['USER', 'ADMIN', 'EX_GEMINI']],
      ['another name for a limited model', 'ex-gemini', 'neon-latest', ['USER', 'EX_GEMINI']],
      ['a provider that is not registered', 'ex-gemini-2', 'flash', ['USER', 'EX_GEMINI']],
    ])('sends nothing to %s', async (_what, providerId, modelId, roles) => {
      const { service, ai } = await conversationServiceFor(as(...roles));
      await expect(ask(service, providerId, modelId)).rejects.toMatchObject({ code: 'PROVIDER_ACCESS_DENIED' });
      expect(ai.initialize).not.toHaveBeenCalled();
      expect(ai.chat).not.toHaveBeenCalled();
    });

    it('sends the request when the user holds both roles', async () => {
      const { service, ai } = await conversationServiceFor(as('USER', 'EX_GEMINI', 'EX_GEMINI_NEON'));
      await expect(ask(service, 'ex-gemini', 'neon')).resolves.toEqual({ ok: true });
      expect(ai.chat).toHaveBeenCalledTimes(1);
    });

    it('checks the model stored on the chat, which is the one the OpenAI service sends', async () => {
      // The request names an allowed model; the chat was left on the limited one.
      const { service, ai } = await conversationServiceFor(as('USER', 'EX_GEMINI'), fakeAi('neon'));
      await expect(ask(service, 'ex-gemini', 'flash')).rejects.toThrow(/do not have access to neon/);
      expect(ai.chat).not.toHaveBeenCalled();
    });

    it('does not retry a refusal, and reports it as one', async () => {
      const { service } = await conversationServiceFor(as('USER'));
      const error = await ask(service, 'ex-gemini', 'flash').catch((e: any) => e);
      expect(service.isRetryableError(error)).toBe(false);
      expect(service.classifyProviderError(error)).toBe('ACCESS_DENIED');
    });

    it('refuses to switch a chat to a model the user may not use, and stores nothing', async () => {
      const { service } = await conversationServiceFor(as('USER', 'EX_GEMINI'));
      const update = jest.spyOn(ReactorConversationModel, 'findOneAndUpdate');
      const chat = new ObjectId().toString();
      await expect(service.setChatModelProvider(chat, 'neon', 'ex-gemini')).rejects.toThrow(/do not have access to neon/);
      await expect(service.setChatModelProvider(chat, undefined, 'ex-off')).rejects.toThrow(/turned off/);
      expect(update).not.toHaveBeenCalled();
    });
  });
});
