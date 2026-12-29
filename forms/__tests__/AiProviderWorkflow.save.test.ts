import AiProviderWorkflow, {
  AI_PROVIDER_CHANGED_EVENT,
  buildCredentialEnvVarsInput,
  buildRateLimitsInput,
  withEditableType,
} from '../aiProviders/widgets/reactor.AiProviderWorkflow';
import AiProviderEditForm from '../aiProviders/edit';
import { ROUTED_PROVIDER_TYPES, servedProviderType } from '../../ai/providers/provider-types';

/**
 * The editor's save path: what reaches the GraphQL input, and the change event
 * that refreshes the grid and the detail panel.
 */
const makeReactory = (savedProvider: any = { id: 'p1', name: 'Provider 1' }) => {
  const reactory: any = {
    graphqlMutation: jest.fn().mockResolvedValue({
      data: {
        ReactorUpdateAiProvider: savedProvider,
        ReactorCreateAiProvider: savedProvider,
      },
    }),
    createNotification: jest.fn(),
    emit: jest.fn(),
    log: jest.fn(),
  };
  return reactory;
};

/** A grid row as Apollo returns it: nested objects carry `__typename`. */
const gridRow = {
  __typename: 'ReactorProviderConfig',
  id: 'p1',
  name: 'Provider 1',
  providerType: 'openai',
  authMethod: 'API_KEY',
  isEnabled: true,
  rateLimits: {
    requestsPerMinute: 1000,
    tokensPerMinute: 500000,
    concurrentRequests: 100,
    __typename: 'ReactorProviderRateLimits',
  },
};

describe('AiProviderWorkflow: app key', () => {
  const STATUS = { provider: 'p1', configured: true, isAppDefault: true, storedSecretFields: ['apiKey'] };

  it('saves the app key as the app default only, and tells the panel to refresh', async () => {
    const reactory: any = {
      graphqlMutation: jest.fn().mockResolvedValue({ data: { ReactorSaveProviderAuth: STATUS } }),
      createNotification: jest.fn(),
      emit: jest.fn(),
      log: jest.fn(),
    };
    const saved = await AiProviderWorkflow({ reactory }).saveAppAuth({ providerId: 'p1', credentials: { endpoint: 'https://x' } });

    expect(saved).toEqual(STATUS);
    expect(reactory.graphqlMutation.mock.calls[0][1]).toEqual({
      input: { providerId: 'p1', credentials: { endpoint: 'https://x' }, setAsAppDefault: true, setAsAccountDefault: false },
    });
    expect(reactory.emit).toHaveBeenCalledWith(AI_PROVIDER_CHANGED_EVENT, expect.objectContaining({ action: 'appAuthChanged', providerId: 'p1' }));
  });

  it('throws the server message so the dialog can show it', async () => {
    const reactory: any = {
      graphqlMutation: jest.fn().mockResolvedValue({ errors: [{ message: 'Only ADMIN users can set app-level provider defaults' }] }),
      createNotification: jest.fn(),
      emit: jest.fn(),
      log: jest.fn(),
    };
    await expect(AiProviderWorkflow({ reactory }).saveAppAuth({ providerId: 'p1', credentials: {} })).rejects.toThrow(/ADMIN/);
    expect(reactory.emit).not.toHaveBeenCalled();
  });

  it('reads and removes the app key', async () => {
    const reactory: any = {
      graphqlQuery: jest.fn().mockResolvedValue({ data: { ReactorAppProviderAuth: STATUS } }),
      graphqlMutation: jest.fn().mockResolvedValue({ data: { ReactorRemoveAppProviderAuth: true } }),
      createNotification: jest.fn(),
      emit: jest.fn(),
      log: jest.fn(),
    };
    const workflow = AiProviderWorkflow({ reactory });
    expect(await workflow.getAppAuth({ providerId: 'p1' })).toEqual(STATUS);
    expect(await workflow.removeAppAuth({ providerId: 'p1' })).toBe(true);
    expect(reactory.graphqlMutation.mock.calls[0][1]).toEqual({ providerId: 'p1' });
  });
});

describe('AI provider editor: environment variables', () => {
  it('shows the mapping only for API keys, as a list of credential field and variable name', () => {
    const schema = AiProviderEditForm.schema as any;
    const branches = schema.dependencies.authMethod.oneOf;
    const apiKey = branches.find((b: any) => b.properties.authMethod.enum.includes('API_KEY'));
    expect(apiKey.properties.authMethod.enum).toEqual(['API_KEY']);
    expect(apiKey.properties.credentialEnvVars.items.required).toEqual(['field', 'envVar']);
    branches
      .filter((b: any) => b !== apiKey)
      .forEach((b: any) => expect(b.properties).not.toHaveProperty('credentialEnvVars'));
    expect(schema.properties).not.toHaveProperty('credentialEnvVars');
  });

  it('places it on the Access tab with a select for the credential', () => {
    const ui = AiProviderEditForm.uiSchema as any;
    const access = ui['ui:tab-layout'].find((tab: any) => tab.title === 'Access');
    expect(access.fields).toContain('credentialEnvVars');
    expect(ui.credentialEnvVars.items.field['ui:widget']).toBe('SelectWidget');
    const options = ui.credentialEnvVars.items.field['ui:options'].selectOptions.map((o: any) => o.value);
    const schema = AiProviderEditForm.schema as any;
    const apiKey = schema.dependencies.authMethod.oneOf.find((b: any) => b.properties.authMethod.enum.includes('API_KEY'));
    expect(options).toEqual(apiKey.properties.credentialEnvVars.items.properties.field.enum);
  });

  it('rebuilds rows and drops blank ones', () => {
    expect(buildCredentialEnvVarsInput(undefined)).toBeUndefined();
    expect(buildCredentialEnvVarsInput([])).toEqual([]);
    expect(buildCredentialEnvVarsInput([{ field: 'apiKey', envVar: 'K', __typename: 'T' }, {}])).toEqual([
      { field: 'apiKey', envVar: 'K' },
    ]);
  });
});

describe('withEditableType', () => {
  const types: string[] = (AiProviderEditForm.schema as any).properties.providerType.enum;

  it.each([
    ['custom', 'my-gateway', 'openai'],
    ['azure-openai', 'azure-openai', 'openai'],
    ['cohere', 'cohere', 'openai'],
    [undefined, 'my-gateway', 'openai'],
    // Still served by the service of its id.
    ['custom', 'ollama', 'ollama'],
    ['custom', 'Google', 'google'],
  ])('shows the stored type %s of %s as %s', (providerType, id, expected) => {
    expect(withEditableType({ id, providerType, name: 'n' })).toEqual({ id, providerType: expected, name: 'n' });
  });

  it('agrees with the server about how such a provider is served', () => {
    expect([...types].sort()).toEqual([...ROUTED_PROVIDER_TYPES].sort());
    for (const id of ['my-gateway', 'ollama', 'azure-openai']) {
      for (const providerType of ['custom', 'cohere', undefined, 'anthropic']) {
        expect(withEditableType({ id, providerType }).providerType).toBe(servedProviderType({ id, providerType }));
      }
    }
  });

  it('leaves every type the editor offers alone', () => {
    for (const providerType of types) {
      const provider = { id: 'p1', providerType };
      expect(withEditableType(provider)).toBe(provider);
    }
    // And offers no other one, which would block saving.
    expect(types).toContain(withEditableType({ id: 'p1', providerType: 'custom' }).providerType);
  });

  it('is applied when the editor is opened', () => {
    const reactory = makeReactory();
    AiProviderWorkflow({ reactory }).editProvider({ provider: { id: 'gw', providerType: 'custom' } });
    expect(reactory.emit).toHaveBeenCalledWith(expect.any(String), {
      mode: 'edit', provider: { id: 'gw', providerType: 'openai' },
    });
  });
});

describe('buildRateLimitsInput', () => {
  it('drops __typename and keeps only the input type fields', () => {
    expect(buildRateLimitsInput(gridRow.rateLimits)).toEqual({
      requestsPerMinute: 1000,
      tokensPerMinute: 500000,
      concurrentRequests: 100,
    });
  });

  it('leaves out blank fields and reads numeric strings', () => {
    expect(buildRateLimitsInput({ requestsPerMinute: '60', tokensPerMinute: '', concurrentRequests: null })).toEqual({
      requestsPerMinute: 60,
    });
  });

  it('clears the limits when every field is empty, and sends nothing when there is no object', () => {
    expect(buildRateLimitsInput({ __typename: 'ReactorProviderRateLimits', requestsPerMinute: null })).toBeNull();
    expect(buildRateLimitsInput(undefined)).toBeUndefined();
    expect(buildRateLimitsInput(null)).toBeUndefined();
  });
});

describe('AiProviderWorkflow.saveProvider', () => {
  it('updates a provider whose rate limits came from the grid row', async () => {
    const reactory = makeReactory();
    await AiProviderWorkflow({ reactory }).saveProvider({ mode: 'edit', values: gridRow, provider: gridRow });

    const [, variables] = reactory.graphqlMutation.mock.calls[0];
    expect(variables.id).toBe('p1');
    expect(variables.input.rateLimits).toEqual({
      requestsPerMinute: 1000,
      tokensPerMinute: 500000,
      concurrentRequests: 100,
    });
    expect(JSON.stringify(variables.input)).not.toContain('__typename');
    expect(variables.input).not.toHaveProperty('id');
  });

  it('selects every field the grid shows, so the change event carries a complete row', async () => {
    const reactory = makeReactory();
    await AiProviderWorkflow({ reactory }).saveProvider({ mode: 'edit', values: gridRow, provider: gridRow });

    const [mutation] = reactory.graphqlMutation.mock.calls[0];
    ['rateLimits', 'capabilities', 'credentialRequirements', 'authMethod', 'roles'].forEach((field) =>
      expect(mutation).toContain(field)
    );
  });

  it('publishes the change event after a successful save, for the grid to refresh', async () => {
    const saved = { id: 'p1', name: 'Renamed' };
    const reactory = makeReactory(saved);
    await AiProviderWorkflow({ reactory }).saveProvider({ mode: 'edit', values: gridRow, provider: gridRow });

    expect(reactory.emit).toHaveBeenCalledWith(
      AI_PROVIDER_CHANGED_EVENT,
      expect.objectContaining({ action: 'updated', providerId: 'p1', provider: saved })
    );
  });

  it('does not publish the change event when the save fails', async () => {
    const reactory = makeReactory();
    reactory.graphqlMutation.mockResolvedValue({ errors: [{ message: 'Variable "$input" got invalid value' }] });
    const result = await AiProviderWorkflow({ reactory }).saveProvider({ mode: 'edit', values: gridRow, provider: gridRow });

    expect(result).toBeNull();
    expect(reactory.emit).not.toHaveBeenCalled();
    expect(reactory.createNotification).toHaveBeenCalledWith('Variable "$input" got invalid value', { type: 'error' });
  });

  it('saves the credential requirements, including clearing them all', async () => {
    const reactory = makeReactory();
    const workflow = AiProviderWorkflow({ reactory });

    await workflow.saveProvider({
      mode: 'edit',
      values: { ...gridRow, credentialRequirements: ['apiKey', 'endpoint'] },
      provider: gridRow,
    });
    expect(reactory.graphqlMutation.mock.calls[0][1].input.credentialRequirements).toEqual(['apiKey', 'endpoint']);

    await workflow.saveProvider({ mode: 'edit', values: { ...gridRow, credentialRequirements: [] }, provider: gridRow });
    expect(reactory.graphqlMutation.mock.calls[1][1].input.credentialRequirements).toEqual([]);
  });

  it('sends only fields the update input type defines', async () => {
    // ReactorUpdateAiProviderInput, less `id` (the mutation argument).
    const allowed = [
      'name', 'description', 'providerType', 'endpointUrl', 'apiVersion', 'defaultModelId',
      'authComponentFqn', 'credentialRequirements', 'capabilities', 'roles', 'rateLimits',
      'isEnabled', 'authMethod', 'oauth', 'aws',
    ];
    const reactory = makeReactory();
    await AiProviderWorkflow({ reactory }).saveProvider({
      mode: 'edit',
      values: {
        ...gridRow,
        description: 'd', endpointUrl: 'https://x', apiVersion: 'v1', defaultModel: 'm',
        authComponentFqn: 'a.B@1.0.0', capabilities: ['chat'], roles: ['USER'],
        credentialRequirements: ['apiKey'], models: [{ id: 'm' }], status: { available: true },
      },
      provider: gridRow,
    });
    const input = reactory.graphqlMutation.mock.calls[0][1].input;
    Object.keys(input).forEach((key) => expect(allowed).toContain(key));
  });

  it('sends the environment variable mapping for an API-key provider, without __typename', async () => {
    const reactory = makeReactory();
    await AiProviderWorkflow({ reactory }).saveProvider({
      mode: 'edit',
      values: {
        ...gridRow,
        credentialEnvVars: [
          { field: 'apiKey', envVar: ' WERNER_AI_KEY ', __typename: 'ReactorProviderCredentialEnvVar' },
          { field: '', envVar: '' },
        ],
      },
      provider: gridRow,
    });
    expect(reactory.graphqlMutation.mock.calls[0][1].input.credentialEnvVars).toEqual([
      { field: 'apiKey', envVar: 'WERNER_AI_KEY' },
    ]);
  });

  it('leaves the mapping alone for a provider that is not on API keys', async () => {
    const reactory = makeReactory();
    await AiProviderWorkflow({ reactory }).saveProvider({
      mode: 'edit',
      values: { ...gridRow, authMethod: 'OAUTH_DEVICE', credentialEnvVars: [{ field: 'apiKey', envVar: 'X' }] },
      provider: gridRow,
    });
    expect(reactory.graphqlMutation.mock.calls[0][1].input).not.toHaveProperty('credentialEnvVars');
  });

  it('creates a provider with rate limits typed into the form', async () => {
    const reactory = makeReactory();
    await AiProviderWorkflow({ reactory }).saveProvider({
      mode: 'create',
      values: { id: 'new', name: 'New', rateLimits: { requestsPerMinute: 10 } },
    });

    const [, variables] = reactory.graphqlMutation.mock.calls[0];
    expect(variables.input).toMatchObject({ id: 'new', rateLimits: { requestsPerMinute: 10 } });
  });
});
