import ReactorProviderService from '../ReactorProviderService';
import { ReactorPostgresDataSource, ReactoryAiProvider, ReactoryAiModel } from '../../../models';

jest.mock('../../../models', () => {
  const actual = jest.requireActual('../../../models');
  return {
    ...actual,
    ReactorPostgresDataSource: {
      isInitialized: false,
      getRepository: jest.fn(),
    },
  };
});

describe('ReactorProviderService CRUD & DB Integration', () => {
  let service: ReactorProviderService;
  let mockProviderRepo: any;
  let mockModelRepo: any;
  let mockContext: any;
  let inMemoryDb: ReactoryAiProvider[] = [];

  beforeEach(() => {
    jest.clearAllMocks();

    inMemoryDb = [];

    mockContext = {
      user: { _id: 'user-123' },
      log: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };

    mockProviderRepo = {
      count: jest.fn().mockImplementation(() => Promise.resolve(inMemoryDb.length)),
      findOne: jest.fn().mockImplementation(({ where }: any) => {
        return Promise.resolve(inMemoryDb.find((p) => p.id === where?.id) || null);
      }),
      find: jest.fn().mockImplementation(() => Promise.resolve([...inMemoryDb])),
      save: jest.fn().mockImplementation((p: ReactoryAiProvider) => {
        const idx = inMemoryDb.findIndex((existing) => existing.id === p.id);
        if (idx >= 0) inMemoryDb[idx] = p;
        else inMemoryDb.push(p);
        return Promise.resolve(p);
      }),
      remove: jest.fn().mockImplementation((p: ReactoryAiProvider) => {
        inMemoryDb = inMemoryDb.filter((existing) => existing.id !== p.id);
        return Promise.resolve(p);
      }),
    };

    mockModelRepo = {
      count: jest.fn().mockResolvedValue(0),
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockImplementation((m) => Promise.resolve(m)),
      remove: jest.fn().mockResolvedValue(true),
    };

    (ReactorPostgresDataSource.getRepository as jest.Mock).mockImplementation((target: any) => {
      if (target === ReactoryAiProvider) return mockProviderRepo;
      if (target === ReactoryAiModel) return mockModelRepo;
      throw new Error(`Unexpected target: ${target}`);
    });

    service = new ReactorProviderService({} as any, mockContext);
  });

  describe('Fallback to YAML when DB uninitialized', () => {
    it('loads providers from YAML successfully', async () => {
      const providers = await service.getProviders();
      expect(providers.length).toBeGreaterThan(0);
      const openai = await service.getProvider('openai');
      expect(openai).toBeDefined();
      expect(openai?.name).toBe('OpenAI');
    });

    it('creates provider in-memory when DB is not initialized', async () => {
      const newProvider = await service.createProvider({
        id: 'local-test',
        name: 'Local Test',
        endpointUrl: 'http://localhost:8000',
        capabilities: ['text-generation'],
      });

      expect(newProvider.id).toBe('local-test');
      const retrieved = await service.getProvider('local-test');
      expect(retrieved?.name).toBe('Local Test');
    });

    it('creates and deletes model in-memory when DB is not initialized', async () => {
      await service.createModel({
        providerId: 'openai',
        modelKey: 'gpt-test-model',
        name: 'GPT Test Model',
        contextLength: 64000,
      });

      const provider = await service.getProvider('openai');
      expect(provider?.models.find((m) => m.id === 'gpt-test-model')).toBeDefined();

      const deleted = await service.deleteModel('gpt-test-model');
      expect(deleted).toBe(true);
      const providerAfter = await service.getProvider('openai');
      expect(providerAfter?.models.find((m) => m.id === 'gpt-test-model')).toBeUndefined();
    });

    it('validates and keeps auth settings in-memory when DB is not initialized', async () => {
      await expect(
        service.createProvider({ id: 'gw-bad', name: 'Bad', authMethod: 'OAUTH_DEVICE', oauth: { issuer: 'https://idp.example.com', clientId: '', scopes: ['openid'] } })
      ).rejects.toThrow(/client id/);

      const created = await service.createProvider({
        id: 'gw-mem',
        name: 'Gateway',
        authMethod: 'OAUTH_DEVICE',
        oauth: { issuer: 'https://idp.example.com/oauth2/default', clientId: 'example-client-id', scopes: ['openid'] },
      });
      expect(created.authMethod).toBe('OAUTH_DEVICE');
      const updated = await service.updateProvider('gw-mem', { authMethod: 'NONE' });
      expect(updated.authMethod).toBe('NONE');
      await expect(service.updateProvider('gw-mem', { authMethod: 'PASSWORD' })).rejects.toThrow(/Unknown auth method/);
    });

    it('creates and deletes provider in-memory when DB is not initialized', async () => {
      await service.createProvider({
        id: 'temp-provider',
        name: 'Temp Provider',
      });

      const retrieved = await service.getProvider('temp-provider');
      expect(retrieved?.name).toBe('Temp Provider');

      const deleted = await service.deleteProvider('temp-provider');
      expect(deleted).toBe(true);
      const retrievedAfter = await service.getProvider('temp-provider');
      expect(retrievedAfter).toBeUndefined();
    });
  });

  describe('Database interaction when DataSource is initialized', () => {
    beforeEach(() => {
      (ReactorPostgresDataSource as any).isInitialized = true;
    });

    it('creates and persists provider in PostgreSQL', async () => {
      const created = await service.createProvider({
        id: 'db-provider',
        name: 'Database Provider',
        endpointUrl: 'https://api.db-provider.com',
        capabilities: ['text-generation'],
      });

      expect(mockProviderRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'db-provider',
          name: 'Database Provider',
        })
      );
      expect(created.id).toBe('db-provider');
    });

    it('updates provider in PostgreSQL', async () => {
      const existingEntity = new ReactoryAiProvider();
      existingEntity.id = 'db-provider';
      existingEntity.name = 'Old Name';
      existingEntity.models = [];
      inMemoryDb.push(existingEntity);

      await service.updateProvider('db-provider', {
        name: 'New Name',
      });

      expect(mockProviderRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'db-provider',
          name: 'New Name',
        })
      );
    });

    it('stores the auth method and validated OAuth settings, and maps them back', async () => {
      const created = await service.createProvider({
        id: 'gateway',
        name: 'Example Gateway',
        providerType: 'openai',
        endpointUrl: 'https://gateway.example.com/v1',
        authMethod: 'OAUTH_DEVICE',
        oauth: {
          issuer: 'https://idp.example.com/oauth2/default',
          clientId: 'example-client-id',
          scopes: ['openid email', 'offline_access', 'gateway'],
        },
      });

      const saved = inMemoryDb.find((p) => p.id === 'gateway');
      expect(saved?.authMethod).toBe('OAUTH_DEVICE');
      expect(saved?.oauthConfig).toEqual({
        issuer: 'https://idp.example.com/oauth2/default',
        clientId: 'example-client-id',
        scopes: ['openid', 'email', 'offline_access', 'gateway'],
      });
      expect(saved?.status.available).toBe(true);
      expect(created.authMethod).toBe('OAUTH_DEVICE');
      expect(created.oauth?.scopes).toEqual(['openid', 'email', 'offline_access', 'gateway']);
    });

    it('rejects an OAuth provider whose issuer is not https', async () => {
      await expect(
        service.createProvider({
          id: 'gateway',
          name: 'Example Gateway',
          authMethod: 'OAUTH_DEVICE',
          oauth: { issuer: 'http://idp.example.com', clientId: 'example-client-id', scopes: ['openid'] },
        })
      ).rejects.toThrow(/https/);
      expect(inMemoryDb.find((p) => p.id === 'gateway')).toBeUndefined();
    });

    it('validates a switch to OAUTH_DEVICE against the stored settings on update', async () => {
      const existingEntity = new ReactoryAiProvider();
      existingEntity.id = 'gateway';
      existingEntity.name = 'Example Gateway';
      existingEntity.authMethod = 'API_KEY';
      existingEntity.models = [];
      inMemoryDb.push(existingEntity);

      await expect(service.updateProvider('gateway', { authMethod: 'OAUTH_DEVICE' })).rejects.toThrow(/OAuth settings/);
      expect(existingEntity.authMethod).toBe('API_KEY');
      expect(mockProviderRepo.save).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'gateway' }));

      await service.updateProvider('gateway', { authMethod: 'OAUTH_DEVICE', oauth: {
          issuer: 'https://idp.example.com/oauth2/default',
          clientId: 'example-client-id',
          scopes: ['openid email', 'offline_access', 'gateway'],
        } });
      expect(existingEntity.authMethod).toBe('OAUTH_DEVICE');
      expect(existingEntity.oauthConfig?.clientId).toBe('example-client-id');

      await service.updateProvider('gateway', { authMethod: 'API_KEY' });
      expect(existingEntity.authMethod).toBe('API_KEY');
      expect((await service.getProvider('gateway'))?.authMethod).toBe('API_KEY');
    });

    it('deletes provider from PostgreSQL', async () => {
      const existingEntity = new ReactoryAiProvider();
      existingEntity.id = 'db-provider';
      inMemoryDb.push(existingEntity);

      const result = await service.deleteProvider('db-provider');

      expect(mockProviderRepo.remove).toHaveBeenCalledWith(existingEntity);
      expect(result).toBe(true);
    });

    it('creates and persists model in PostgreSQL', async () => {
      const providerEntity = new ReactoryAiProvider();
      providerEntity.id = 'openai';
      providerEntity.models = [];
      inMemoryDb.push(providerEntity);

      mockModelRepo.findOne.mockResolvedValue(null);

      const model = await service.createModel({
        providerId: 'openai',
        modelKey: 'new-model',
        name: 'New Model',
        contextLength: 32000,
      });

      expect(mockModelRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: 'openai',
          modelKey: 'new-model',
          name: 'New Model',
        })
      );
      expect(model.id).toBe('new-model');
    });

    it('deletes model from PostgreSQL', async () => {
      const modelEntity = new ReactoryAiModel();
      modelEntity.id = 'm-uuid';
      modelEntity.modelKey = 'new-model';

      mockModelRepo.findOne.mockResolvedValue(modelEntity);

      const result = await service.deleteModel('m-uuid');

      expect(mockModelRepo.remove).toHaveBeenCalledWith(modelEntity);
      expect(result).toBe(true);
    });

    /**
     * The model table's id column is a uuid while the GraphQL API identifies a
     * model by its model key (ReactorModelDefinition.id === modelKey). These
     * tests reproduce Postgres semantics - a query against the uuid column with
     * a model key raises `invalid input syntax for type uuid` rather than
     * returning no rows - which previously broke every model edit and delete.
     */
    it('updates a model addressed by its (non-uuid) model key', async () => {
      const modelEntity = new ReactoryAiModel();
      modelEntity.id = '11111111-1111-4111-8111-111111111111';
      modelEntity.modelKey = 'claude-3-haiku-aws';
      modelEntity.providerId = 'bedrock';
      modelEntity.name = 'Claude 3 Haiku';

      const providerEntity = new ReactoryAiProvider();
      providerEntity.id = 'bedrock';
      providerEntity.name = 'AWS Bedrock';
      providerEntity.models = [modelEntity];
      inMemoryDb.push(providerEntity);

      mockModelRepo.findOne.mockImplementation(({ where }: any) => {
        if (where?.id !== undefined) {
          throw new Error(`invalid input syntax for type uuid: "${where.id}"`);
        }
        if (where?.providerId === 'bedrock' && where?.modelKey === 'claude-3-haiku-aws') {
          return Promise.resolve(modelEntity);
        }
        return Promise.resolve(null);
      });
      mockModelRepo.save.mockImplementation((m: any) => Promise.resolve(m));

      const updated = await service.updateModel('claude-3-haiku-aws', {
        providerId: 'bedrock',
        name: 'Claude 3 Haiku (AWS)',
      });

      expect(mockModelRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ modelKey: 'claude-3-haiku-aws', name: 'Claude 3 Haiku (AWS)' })
      );
      // The uuid column must never be queried with a model key.
      expect(
        mockModelRepo.findOne.mock.calls.some(([arg]: any) => arg?.where?.id === 'claude-3-haiku-aws')
      ).toBe(false);
      expect(updated).toBeDefined();
      expect(updated.name).toBe('Claude 3 Haiku (AWS)');
    });

    it('deletes a model addressed by its (non-uuid) model key', async () => {
      const modelEntity = new ReactoryAiModel();
      modelEntity.id = '22222222-2222-4222-8222-222222222222';
      modelEntity.modelKey = 'claude-3-haiku-aws';
      modelEntity.providerId = 'bedrock';

      mockModelRepo.findOne.mockImplementation(({ where }: any) => {
        if (where?.id !== undefined) {
          throw new Error(`invalid input syntax for type uuid: "${where.id}"`);
        }
        if (where?.providerId === 'bedrock' && where?.modelKey === 'claude-3-haiku-aws') {
          return Promise.resolve(modelEntity);
        }
        return Promise.resolve(null);
      });

      const result = await service.deleteModel('claude-3-haiku-aws', 'bedrock');

      expect(result).toBe(true);
      expect(mockModelRepo.remove).toHaveBeenCalledWith(modelEntity);
    });

    it('still resolves a model by uuid when a uuid is supplied', async () => {
      const uuid = '33333333-3333-4333-8333-333333333333';
      const modelEntity = new ReactoryAiModel();
      modelEntity.id = uuid;
      modelEntity.modelKey = 'some-model';
      modelEntity.providerId = 'openai';

      mockModelRepo.findOne.mockImplementation(({ where }: any) =>
        Promise.resolve(where?.id === uuid ? modelEntity : null)
      );

      expect(await service.deleteModel(uuid)).toBe(true);
      expect(mockModelRepo.remove).toHaveBeenCalledWith(modelEntity);
    });
  });

  describe('testProviderConnection', () => {
    it('returns error if provider is not found', async () => {
      const result = await service.testProviderConnection('unknown-provider');
      expect(result.success).toBe(false);
      expect(result.message).toContain("not found");
    });
  });
});
