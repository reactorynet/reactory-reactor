import { DataSource, Repository } from 'typeorm';
import ReactoryAiProvider from '../ReactoryAiProvider';
import ReactoryAiModel from '../ReactoryAiModel';
import { seedAiProviders } from '../seedAiProviders';
import { loadProviders } from '../../ai/providers/provider-loader';

jest.mock('../../ai/providers/provider-loader', () => ({
  loadProviders: jest.fn(),
}));

describe('ReactoryAiProvider and ReactoryAiModel Entities & Seeder', () => {
  let mockProviderRepo: jest.Mocked<Repository<ReactoryAiProvider>>;
  let mockModelRepo: jest.Mocked<Repository<ReactoryAiModel>>;
  let mockDataSource: jest.Mocked<DataSource>;

  const sampleProviders = [
    {
      id: 'openai',
      name: 'OpenAI',
      endpointUrl: 'https://api.openai.com/v1',
      apiVersion: 'v1',
      defaultModel: 'gpt-4o',
      capabilities: ['text-generation', 'code-generation'],
      credentialRequirements: ['apiKey'],
      credentialEnvVars: { apiKey: 'OPENAI_API_KEY' },
      models: [
        {
          id: 'gpt-4o',
          name: 'GPT-4o',
          version: '2024-05-13',
          capabilities: ['text-generation', 'reasoning'],
          contextLength: 128000,
          supportsStreaming: true,
          supportedTools: ['function-calling'],
          supportedMediaTypes: ['text', 'image'],
          inputCostPerTokenUsdCents: 0.0005,
          outputCostPerTokenUsdCents: 0.0015,
        },
      ],
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      endpointUrl: 'https://api.anthropic.com',
      apiVersion: 'v1',
      defaultModel: 'claude-opus-4-8',
      capabilities: ['text-generation', 'reasoning'],
      credentialRequirements: ['apiKey'],
      credentialEnvVars: { apiKey: 'ANTHROPIC_API_KEY' },
      models: [
        {
          id: 'claude-opus-4-8',
          name: 'Claude Opus 4.8',
          version: '4.8',
          capabilities: ['text-generation', 'reasoning'],
          contextLength: 1000000,
          supportsStreaming: true,
          sampling: { temperature: false, topP: false, topK: false },
          thinking: { mode: 'adaptive', effort: 'high', display: 'summarized' },
        },
      ],
    },
  ];

  beforeEach(() => {
    jest.clearAllMocks();

    mockProviderRepo = {
      count: jest.fn(),
      findOne: jest.fn(),
      find: jest.fn(),
      save: jest.fn().mockImplementation((entity) => Promise.resolve(entity)),
    } as any;

    mockModelRepo = {
      count: jest.fn(),
      findOne: jest.fn(),
      find: jest.fn(),
      save: jest.fn().mockImplementation((entity) => Promise.resolve(entity)),
    } as any;

    mockDataSource = {
      getRepository: jest.fn().mockImplementation((target: any) => {
        if (target === ReactoryAiProvider) return mockProviderRepo;
        if (target === ReactoryAiModel) return mockModelRepo;
        throw new Error(`Unexpected target: ${target}`);
      }),
    } as any;

    (loadProviders as jest.Mock).mockReturnValue(sampleProviders);
  });

  describe('seedAiProviders', () => {
    it('seeds the auth method and OAuth settings, defaulting to API_KEY', async () => {
      mockProviderRepo.find.mockResolvedValue([]);
      mockModelRepo.find.mockResolvedValue([]);
      (loadProviders as jest.Mock).mockReturnValue([
        ...sampleProviders,
        {
          id: 'gateway',
          name: 'Example Gateway',
          providerType: 'openai',
          endpointUrl: 'https://gateway.example.com/v1',
          authMethod: 'OAUTH_DEVICE',
          oauth: {
            issuer: 'https://idp.example.com/oauth2/default',
            clientId: 'example-client-id',
            scopes: ['openid', 'email', 'offline_access', 'gateway'],
          },
          capabilities: [],
          models: [],
        },
      ]);

      await seedAiProviders(mockDataSource, false);

      expect(mockProviderRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'gateway',
          authMethod: 'OAUTH_DEVICE',
          oauthConfig: {
            issuer: 'https://idp.example.com/oauth2/default',
            clientId: 'example-client-id',
            scopes: ['openid', 'email', 'offline_access', 'gateway'],
          },
        })
      );
      expect(mockProviderRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'openai', authMethod: 'API_KEY', oauthConfig: null })
      );
    });

    it('should seed providers and models when table is empty', async () => {
      mockProviderRepo.find.mockResolvedValue([]);
      mockModelRepo.find.mockResolvedValue([]);

      const result = await seedAiProviders(mockDataSource, false);

      expect(result).toEqual({ providersCount: 2, modelsCount: 2, providersAdded: 2, modelsAdded: 2 });

      // Verify provider saves
      expect(mockProviderRepo.save).toHaveBeenCalledTimes(2);
      expect(mockProviderRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'openai',
          name: 'OpenAI',
          providerType: 'openai',
          isSystem: true,
          isEnabled: true,
        })
      );
      expect(mockProviderRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'anthropic',
          name: 'Anthropic',
          providerType: 'anthropic',
          isSystem: true,
          isEnabled: true,
        })
      );

      // Verify child model saves
      expect(mockModelRepo.save).toHaveBeenCalledTimes(2);
      expect(mockModelRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: 'openai',
          modelKey: 'gpt-4o',
          name: 'GPT-4o',
          contextLength: 128000,
        })
      );
      expect(mockModelRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: 'anthropic',
          modelKey: 'claude-opus-4-8',
          name: 'Claude Opus 4.8',
          contextLength: 1000000,
          samplingConfig: { temperature: false, topP: false, topK: false },
          thinkingConfig: { mode: 'adaptive', effort: 'high', display: 'summarized' },
        })
      );
    });

    it('leaves existing providers and models untouched when everything is already present', async () => {
      mockProviderRepo.find.mockResolvedValue([{ id: 'openai' }, { id: 'anthropic' }, { id: 'custom' }] as any);
      mockModelRepo.find.mockResolvedValue([
        { providerId: 'openai', modelKey: 'gpt-4o', sortOrder: 0 },
        { providerId: 'anthropic', modelKey: 'claude-opus-4-8', sortOrder: 0 },
        { providerId: 'custom', modelKey: 'x', sortOrder: 0 },
      ] as any);

      const result = await seedAiProviders(mockDataSource, false);

      expect(result).toEqual({ providersCount: 3, modelsCount: 3, providersAdded: 0, modelsAdded: 0 });
      expect(mockProviderRepo.save).not.toHaveBeenCalled();
      expect(mockModelRepo.save).not.toHaveBeenCalled();
      expect(mockProviderRepo.findOne).not.toHaveBeenCalled();
      expect(mockModelRepo.findOne).not.toHaveBeenCalled();
    });

    it('adds a new model to an existing provider after its existing models, without touching the provider', async () => {
      (loadProviders as jest.Mock).mockReturnValue([
        {
          ...sampleProviders[0],
          models: [
            sampleProviders[0].models[0],
            { id: 'gpt-5', name: 'GPT-5', capabilities: ['text-generation'], contextLength: 400000 },
          ],
        },
      ]);
      mockProviderRepo.find.mockResolvedValue([{ id: 'openai' }] as any);
      mockModelRepo.find.mockResolvedValue([
        { providerId: 'openai', modelKey: 'gpt-4o', sortOrder: 0 },
        { providerId: 'openai', modelKey: 'admin-added', sortOrder: 4 },
      ] as any);

      const result = await seedAiProviders(mockDataSource, false);

      expect(result).toEqual({ providersCount: 1, modelsCount: 3, providersAdded: 0, modelsAdded: 1 });
      expect(mockProviderRepo.save).not.toHaveBeenCalled();
      expect(mockModelRepo.save).toHaveBeenCalledTimes(1);
      expect(mockModelRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: 'openai',
          modelKey: 'gpt-5',
          name: 'GPT-5',
          contextLength: 400000,
          isEnabled: true,
          sortOrder: 5,
        })
      );
    });

    it('adds a provider that is new in YAML together with all its models', async () => {
      mockProviderRepo.find.mockResolvedValue([{ id: 'openai' }] as any);
      mockModelRepo.find.mockResolvedValue([{ providerId: 'openai', modelKey: 'gpt-4o', sortOrder: 0 }] as any);

      const result = await seedAiProviders(mockDataSource, false);

      expect(result).toEqual({ providersCount: 2, modelsCount: 2, providersAdded: 1, modelsAdded: 1 });
      expect(mockProviderRepo.save).toHaveBeenCalledTimes(1);
      expect(mockProviderRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'anthropic', isSystem: true, isEnabled: true })
      );
      expect(mockModelRepo.save).toHaveBeenCalledTimes(1);
      expect(mockModelRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'anthropic', modelKey: 'claude-opus-4-8', sortOrder: 0 })
      );
    });

    it('treats a unique violation from a concurrent insert as already present', async () => {
      mockProviderRepo.find.mockResolvedValue([]);
      mockModelRepo.find.mockResolvedValue([]);
      mockProviderRepo.save.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: '23505' }));
      mockModelRepo.save.mockRejectedValueOnce(
        Object.assign(new Error('dup'), { driverError: { code: '23505' } })
      );

      const result = await seedAiProviders(mockDataSource, false);

      expect(result.providersAdded).toBe(1);
      expect(result.modelsAdded).toBe(1);
    });

    it('rethrows errors other than a unique violation', async () => {
      mockProviderRepo.find.mockResolvedValue([]);
      mockModelRepo.find.mockResolvedValue([]);
      mockProviderRepo.save.mockRejectedValueOnce(new Error('connection lost'));

      await expect(seedAiProviders(mockDataSource, false)).rejects.toThrow('connection lost');
    });

    it('should re-seed when providers exist if overwrite is true', async () => {
      mockProviderRepo.findOne.mockResolvedValue(null);
      mockModelRepo.findOne.mockResolvedValue(null);

      const result = await seedAiProviders(mockDataSource, true);

      expect(result).toEqual({ providersCount: 2, modelsCount: 2, providersAdded: 2, modelsAdded: 2 });
      expect(mockProviderRepo.save).toHaveBeenCalledTimes(2);
      expect(mockModelRepo.save).toHaveBeenCalledTimes(2);
    });

    it('overwrites existing rows with YAML values, but never who may use them', async () => {
      // "Sync YAML" used to turn a disabled provider back on and open a limited one to everyone.
      const existingProvider = Object.assign(new ReactoryAiProvider(), {
        id: 'openai', name: 'Edited', isEnabled: false, roles: ['OPENAI'],
      });
      const existingModel = Object.assign(new ReactoryAiModel(), {
        id: 'uuid-1', providerId: 'openai', modelKey: 'gpt-4o', name: 'Edited', isEnabled: false, roles: ['OPENAI_4O'], sortOrder: 9,
      });
      mockProviderRepo.findOne.mockImplementation(async ({ where }: any) =>
        where.id === 'openai' ? existingProvider : null
      );
      mockModelRepo.findOne.mockImplementation(async ({ where }: any) =>
        where.modelKey === 'gpt-4o' ? existingModel : null
      );

      const result = await seedAiProviders(mockDataSource, true);

      expect(result).toEqual({ providersCount: 2, modelsCount: 2, providersAdded: 1, modelsAdded: 1 });
      expect(existingProvider).toMatchObject({ name: 'OpenAI', isEnabled: false, roles: ['OPENAI'] });
      expect(existingModel).toMatchObject({
        id: 'uuid-1', name: 'GPT-4o', isEnabled: false, roles: ['OPENAI_4O'], sortOrder: 0,
      });
      // The rows it inserts are open, as they always were.
      const inserted = mockProviderRepo.save.mock.calls.map(([row]: any[]) => row).find((row: any) => row.id !== 'openai');
      expect(inserted).toMatchObject({ isEnabled: true, roles: ['USER'] });
    });
  });

  describe('Entity structure validation', () => {
    it('should instantiate ReactoryAiProvider with expected defaults', () => {
      const provider = new ReactoryAiProvider();
      provider.id = 'custom-provider';
      provider.name = 'Custom Provider';

      expect(provider.id).toBe('custom-provider');
      expect(provider.name).toBe('Custom Provider');
    });

    it('should instantiate ReactoryAiModel with expected properties', () => {
      const model = new ReactoryAiModel();
      model.modelKey = 'model-1';
      model.providerId = 'custom-provider';
      model.name = 'Model 1';

      expect(model.modelKey).toBe('model-1');
      expect(model.providerId).toBe('custom-provider');
      expect(model.name).toBe('Model 1');
    });
  });
});
