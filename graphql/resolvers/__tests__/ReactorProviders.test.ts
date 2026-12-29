import ReactorProvidersResolver from '../ReactorProviders';

describe('ReactorProvidersResolver CRUD & Admin Queries/Mutations', () => {
  let resolver: ReactorProvidersResolver;
  let mockProviderService: any;
  let mockContext: any;

  const sampleProviders = [
    {
      id: 'openai',
      name: 'OpenAI',
      providerType: 'openai',
      isEnabled: true,
      models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
    },
    {
      id: 'ollama',
      name: 'Ollama Local',
      providerType: 'ollama',
      isEnabled: false,
      models: [{ id: 'llama3', name: 'Llama 3' }],
    },
  ];

  beforeEach(() => {
    mockProviderService = {
      getProviders: jest.fn().mockResolvedValue(sampleProviders),
      // What a signed-in user may use: the enabled one.
      getUsableProviders: jest.fn().mockResolvedValue([sampleProviders[0]]),
      assertProviderAccess: jest.fn().mockResolvedValue(undefined),
      assertModelAccess: jest.fn().mockResolvedValue(undefined),
      getProvider: jest.fn().mockImplementation((id: string) =>
        Promise.resolve(sampleProviders.find((p) => p.id === id))
      ),
      createProvider: jest.fn().mockImplementation((input) => Promise.resolve({ ...input, models: [] })),
      updateProvider: jest.fn().mockImplementation((id, input) => Promise.resolve({ id, ...input })),
      deleteProvider: jest.fn().mockResolvedValue(true),
      createModel: jest.fn().mockImplementation((input) => Promise.resolve({ id: input.modelKey, ...input })),
      updateModel: jest.fn().mockImplementation((id, input) => Promise.resolve({ id, ...input })),
      deleteModel: jest.fn().mockResolvedValue(true),
      testProviderConnection: jest.fn().mockResolvedValue({
        success: true,
        latencyMs: 120,
        message: 'Reachable',
      }),
      syncFromYaml: jest.fn().mockResolvedValue({ providersCount: 10, modelsCount: 45 }),
    };

    mockContext = {
      user: { _id: 'admin-user-id', roles: ['ADMIN'] },
      hasRole: (role: string) => role === 'ADMIN',
      getService: jest.fn().mockReturnValue(mockProviderService),
    };

    resolver = new ReactorProvidersResolver();
  });

  describe('ReactorAiProvidersAdmin', () => {
    it('throws unauthorized if user is not authenticated', async () => {
      await expect(
        resolver.ReactorAiProvidersAdmin({}, {}, { user: null } as any)
      ).rejects.toThrow('Authentication required');
    });

    it('returns all providers when no filter is supplied', async () => {
      const result = await resolver.ReactorAiProvidersAdmin({}, {}, mockContext);
      expect(result.providers).toHaveLength(2);
      expect(result.paging.total).toBe(2);
      expect(result.paging.page).toBe(1);
      expect(result.paging.pageSize).toBe(20);
      expect(mockProviderService.getProviders).toHaveBeenCalled();
    });

    it('filters providers by isEnabled', async () => {
      const result = await resolver.ReactorAiProvidersAdmin(
        {},
        { filter: { isEnabled: true } },
        mockContext
      );
      expect(result.providers).toHaveLength(1);
      expect(result.providers[0].id).toBe('openai');
      expect(result.paging.total).toBe(1);
    });

    it('filters by the type a provider is served as, so that older types are found', async () => {
      const stored = [
        ...sampleProviders,
        { id: 'my-gateway', providerType: 'custom' },
        { id: 'azure-openai', providerType: 'azure-openai' },
        { id: 'google', providerType: 'custom' },
        { id: 'claude-gateway', providerType: 'anthropic' },
      ];
      mockProviderService.getProviders.mockResolvedValue(stored);
      const found = async (providerType: string) =>
        (await resolver.ReactorAiProvidersAdmin({}, { filter: { providerType } }, mockContext)).providers.map((p: any) => p.id);
      expect(await found('openai')).toEqual(['openai', 'my-gateway', 'azure-openai']);
      expect(await found('google')).toEqual(['google']);
      expect(await found('anthropic')).toEqual(['claude-gateway']);
      // The stored type still works for a caller that knows it.
      expect(await found('custom')).toEqual(['my-gateway', 'google']);
    });

    it('filters providers by searchString', async () => {
      const result = await resolver.ReactorAiProvidersAdmin(
        {},
        { filter: { searchString: 'ollama' } },
        mockContext
      );
      expect(result.providers).toHaveLength(1);
      expect(result.providers[0].id).toBe('ollama');
      expect(result.paging.total).toBe(1);
    });

    it('supports server-side pagination for providers', async () => {
      const result = await resolver.ReactorAiProvidersAdmin(
        {},
        { paging: { page: 2, pageSize: 1 } },
        mockContext
      );
      expect(result.providers).toHaveLength(1);
      expect(result.providers[0].id).toBe('ollama');
      expect(result.paging.page).toBe(2);
      expect(result.paging.pageSize).toBe(1);
      expect(result.paging.total).toBe(2);
      expect(result.paging.hasNext).toBe(false);
    });
  });

  describe('ReactorAiModelsAdmin', () => {
    it('throws unauthorized if user is not authenticated', async () => {
      await expect(
        resolver.ReactorAiModelsAdmin({}, {}, { user: null } as any)
      ).rejects.toThrow('Authentication required');
    });

    it('returns all models across providers', async () => {
      const result = await resolver.ReactorAiModelsAdmin({}, {}, mockContext);
      expect(result.models).toHaveLength(2);
      expect(result.paging.total).toBe(2);
      expect(result.models.map((m: any) => m.id)).toEqual(['gpt-4o', 'llama3']);
    });

    it('filters models by providerId', async () => {
      const result = await resolver.ReactorAiModelsAdmin({}, { providerId: 'openai' }, mockContext);
      expect(result.models).toHaveLength(1);
      expect(result.models[0].id).toBe('gpt-4o');
      expect(result.paging.total).toBe(1);
    });

    it('filters models by searchString', async () => {
      const result = await resolver.ReactorAiModelsAdmin({}, { searchString: 'llama' }, mockContext);
      expect(result.models).toHaveLength(1);
      expect(result.models[0].id).toBe('llama3');
      expect(result.paging.total).toBe(1);
    });

    it('supports server-side pagination for models', async () => {
      const result = await resolver.ReactorAiModelsAdmin(
        {},
        { paging: { page: 1, pageSize: 1 } },
        mockContext
      );
      expect(result.models).toHaveLength(1);
      expect(result.models[0].id).toBe('gpt-4o');
      expect(result.paging.page).toBe(1);
      expect(result.paging.pageSize).toBe(1);
      expect(result.paging.total).toBe(2);
      expect(result.paging.hasNext).toBe(true);
    });
  });

  describe('ReactorAiProviderAdmin', () => {
    it('returns specific provider by id', async () => {
      const result = await resolver.ReactorAiProviderAdmin({}, { id: 'openai' }, mockContext);
      expect(result?.name).toBe('OpenAI');
      expect(mockProviderService.getProvider).toHaveBeenCalledWith('openai');
    });
  });

  describe('CRUD Mutations', () => {
    it('creates a new AI provider', async () => {
      const input = { id: 'new-provider', name: 'New Provider' };
      const result = await resolver.ReactorCreateAiProvider({}, { input }, mockContext);
      expect(mockProviderService.createProvider).toHaveBeenCalledWith(input);
      expect(result.id).toBe('new-provider');
    });

    it('updates an existing AI provider', async () => {
      const input = { name: 'Updated Provider Name' };
      const result = await resolver.ReactorUpdateAiProvider({}, { id: 'openai', input }, mockContext);
      expect(mockProviderService.updateProvider).toHaveBeenCalledWith('openai', input);
      expect(result.name).toBe('Updated Provider Name');
    });

    it('deletes an AI provider', async () => {
      const result = await resolver.ReactorDeleteAiProvider({}, { id: 'openai' }, mockContext);
      expect(mockProviderService.deleteProvider).toHaveBeenCalledWith('openai');
      expect(result).toBe(true);
    });

    it('creates an AI model', async () => {
      const input = { providerId: 'openai', modelKey: 'gpt-new', name: 'GPT New' };
      const result = await resolver.ReactorCreateAiModel({}, { input }, mockContext);
      expect(mockProviderService.createModel).toHaveBeenCalledWith(input);
      expect(result.id).toBe('gpt-new');
    });

    it('updates an AI model', async () => {
      const input = { name: 'Updated GPT-4o' };
      const result = await resolver.ReactorUpdateAiModel(
        {},
        { id: 'gpt-4o', input, providerId: 'openai' },
        mockContext
      );
      expect(mockProviderService.updateModel).toHaveBeenCalledWith('gpt-4o', {
        name: 'Updated GPT-4o',
        providerId: 'openai',
      });
      expect(result.name).toBe('Updated GPT-4o');
    });

    it('deletes an AI model, forwarding the providerId for disambiguation', async () => {
      const result = await resolver.ReactorDeleteAiModel(
        {},
        { id: 'gpt-4o', providerId: 'openai' },
        mockContext
      );
      expect(mockProviderService.deleteModel).toHaveBeenCalledWith('gpt-4o', 'openai');
      expect(result).toBe(true);
    });

    it('deletes an AI model without a providerId', async () => {
      const result = await resolver.ReactorDeleteAiModel({}, { id: 'gpt-4o' }, mockContext);
      expect(mockProviderService.deleteModel).toHaveBeenCalledWith('gpt-4o', undefined);
      expect(result).toBe(true);
    });

    it('tests provider connection', async () => {
      const result = await resolver.ReactorTestAiProvider({}, { id: 'openai' }, mockContext);
      expect(mockProviderService.testProviderConnection).toHaveBeenCalledWith('openai', undefined);
      expect(result.success).toBe(true);
      expect(result.latencyMs).toBe(120);
    });

    it('syncs providers from YAML', async () => {
      const result = await resolver.ReactorSyncAiProvidersFromYaml({}, { overwrite: true }, mockContext);
      expect(mockProviderService.syncFromYaml).toHaveBeenCalledWith(true);
      expect(result).toEqual({ providersCount: 10, modelsCount: 45 });
    });
  });
  describe('auth fields on ReactorProviderConfig', () => {
    const oauth = {
      issuer: 'https://idp.example.com/oauth2/default',
      clientId: 'example-client-id',
      scopes: ['openid', 'email', 'offline_access', 'gateway'],
    };

    it('lists the environment variable names for administrators only', () => {
      const provider: any = { id: 'openai', credentialEnvVars: { apiKey: 'OPENAI_API_KEY' } };
      const read = (...roles: string[]) =>
        resolver.ReactorProviderConfigCredentialEnvVars(provider, {}, { user: { _id: 'u' }, hasRole: (role: string) => roles.includes(role) } as any);
      expect(read('USER', 'DEVELOPER')).toEqual([]);
      expect(read('ADMIN')).toEqual([{ field: 'apiKey', envVar: 'OPENAI_API_KEY' }]);
      expect(read('SUPERADMIN')).toEqual([{ field: 'apiKey', envVar: 'OPENAI_API_KEY' }]);
    });

    it('defaults authMethod to API_KEY', () => {
      expect(resolver.ReactorProviderConfigAuthMethod({})).toBe('API_KEY');
      expect(resolver.ReactorProviderConfigAuthMethod({ authMethod: 'OAUTH_DEVICE' })).toBe('OAUTH_DEVICE');
    });

    it('exposes oauth only for OAUTH_DEVICE', () => {
      expect(resolver.ReactorProviderConfigOAuth({ authMethod: 'OAUTH_DEVICE', oauth })).toEqual(oauth);
      expect(resolver.ReactorProviderConfigOAuth({ authMethod: 'API_KEY', oauth })).toBeNull();
      expect(resolver.ReactorProviderConfigOAuth({ authMethod: 'OAUTH_DEVICE' })).toBeNull();
    });

    it('derives credentialFields, empty for OAUTH_DEVICE and NONE', () => {
      expect(
        resolver.ReactorProviderConfigCredentialFields({
          endpointUrl: 'https://gateway.example.com/v1',
          credentialRequirements: ['apiKey'],
          credentialEnvVars: { apiKey: 'GATEWAY_API_KEY', endpoint: 'GATEWAY_URL' },
        })
      ).toEqual([
        { name: 'apiKey', label: 'API key', secret: true, required: true },
        {
          name: 'endpoint',
          label: 'Endpoint URL',
          secret: false,
          required: false,
          placeholder: 'https://gateway.example.com/v1',
          description: 'Leave blank to use the provider default.',
        },
      ]);
      expect(resolver.ReactorProviderConfigCredentialFields({ authMethod: 'OAUTH_DEVICE', oauth })).toEqual([]);
      expect(resolver.ReactorProviderConfigCredentialFields({ authMethod: 'NONE' })).toEqual([]);
    });

    it('wires the property resolvers into the resolver map', () => {
      const map = (resolver as unknown as { resolver: Record<string, Record<string, unknown>> }).resolver.ReactorProviderConfig;
      expect(Object.keys(map)).toEqual(expect.arrayContaining(['authMethod', 'oauth', 'credentialFields']));
    });

    it('passes authMethod and oauth through create and update', async () => {
      const input = { id: 'gateway', name: 'Example Gateway', authMethod: 'OAUTH_DEVICE', oauth };
      await resolver.ReactorCreateAiProvider({}, { input }, mockContext);
      expect(mockProviderService.createProvider).toHaveBeenCalledWith(input);
      await resolver.ReactorUpdateAiProvider({}, { id: 'gateway', input: { authMethod: 'API_KEY' } }, mockContext);
      expect(mockProviderService.updateProvider).toHaveBeenCalledWith('gateway', { authMethod: 'API_KEY' });
    });
  });

  describe('who may see and change providers', () => {
    const as = (...roles: string[]) =>
      ({ ...mockContext, user: { _id: 'user-1', roles }, hasRole: (role: string) => roles.includes(role) }) as any;

    it('lists only what the user may use, for administrators too', async () => {
      expect(await resolver.ReactorProviders({}, {}, as('USER'))).toEqual([sampleProviders[0]]);
      expect(await resolver.ReactorProviders({}, {}, as('USER', 'ADMIN'))).toEqual([sampleProviders[0]]);
      expect(mockProviderService.getProviders).not.toHaveBeenCalled();
    });

    it('shows the whole registry in the administration queries only to an administrator', async () => {
      expect((await resolver.ReactorAiProvidersAdmin({}, {}, as('ADMIN'))).providers).toHaveLength(2);
      expect((await resolver.ReactorAiProvidersAdmin({}, {}, as('USER'))).providers).toHaveLength(1);
      expect((await resolver.ReactorAiModelsAdmin({}, {}, as('USER'))).models).toHaveLength(1);
      expect(await resolver.ReactorAiProviderAdmin({}, { id: 'ollama' }, as('USER'))).toBeNull();
      expect(await resolver.ReactorAiProviderAdmin({}, { id: 'ollama' }, as('ADMIN'))).toMatchObject({ id: 'ollama' });
    });

    it.each([
      ['ReactorCreateAiProvider', { input: { id: 'x', name: 'X' } }, 'createProvider'],
      ['ReactorUpdateAiProvider', { id: 'openai', input: { roles: [] } }, 'updateProvider'],
      ['ReactorDeleteAiProvider', { id: 'openai' }, 'deleteProvider'],
      ['ReactorCreateAiModel', { input: { providerId: 'openai', modelKey: 'm', name: 'M' } }, 'createModel'],
      ['ReactorUpdateAiModel', { id: 'gpt-4o', input: { roles: [] } }, 'updateModel'],
      ['ReactorDeleteAiModel', { id: 'gpt-4o' }, 'deleteModel'],
      ['ReactorSyncAiProvidersFromYaml', {}, 'syncFromYaml'],
    ])('%s needs the ADMIN role', async (operation, args, method) => {
      // Any signed-in user could call these, and so could lift a role limit and then use the provider.
      await expect((resolver as any)[operation]({}, args, as('USER'))).rejects.toThrow(/needs the ADMIN role/);
      await expect((resolver as any)[operation]({}, args, as('USER', 'DEVELOPER'))).rejects.toThrow(/needs the ADMIN role/);
      await expect((resolver as any)[operation]({}, args, { ...mockContext, user: null })).rejects.toThrow(/Authentication required/);
      expect(mockProviderService[method]).not.toHaveBeenCalled();
      await (resolver as any)[operation]({}, args, as('ADMIN'));
      expect(mockProviderService[method]).toHaveBeenCalledTimes(1);
    });

    it('lets a user test only what they may use, and an administrator test anything', async () => {
      mockProviderService.assertProviderAccess.mockRejectedValue(new Error('You do not have access to Ollama Local.'));
      await expect(resolver.ReactorTestAiProvider({}, { id: 'ollama' }, as('USER'))).rejects.toThrow(/do not have access/);
      expect(mockProviderService.testProviderConnection).not.toHaveBeenCalled();
      await resolver.ReactorTestAiProvider({}, { id: 'ollama' }, as('ADMIN'));
      expect(mockProviderService.testProviderConnection).toHaveBeenCalledTimes(1);
    });
  });
});
