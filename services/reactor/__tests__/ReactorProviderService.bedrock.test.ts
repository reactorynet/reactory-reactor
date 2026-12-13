import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import ReactorProviderService from '../ReactorProviderService';

jest.mock('../../../models', () => {
  const actual = jest.requireActual('../../../models');
  return {
    ...actual,
    ReactorPostgresDataSource: { isInitialized: false, getRepository: jest.fn() },
  };
});

const mockTestConnection = jest.fn();
jest.mock('../providers/bedrockClient', () => {
  const actual = jest.requireActual('../providers/bedrockClient');
  return { ...actual, testBedrockConnection: (...args: any[]) => mockTestConnection(...args) };
});

/**
 * Amazon Bedrock providers (providerType `bedrock`, authMethod `AWS_SIGV4`):
 * routed to AWSBedrockService whatever their id, signed with the server's AWS
 * credentials (nothing stored per user), and tested by calling AWS.
 */

const makeUser = () => {
  const user: any = {
    authentications: [] as any[],
    setAuthentication: jest.fn(async function (this: any, auth: any) {
      this.authentications = this.authentications.filter((a: any) => a.provider !== auth.provider);
      this.authentications.push({ ...auth });
      return true;
    }),
    removeAuthentication: jest.fn(async () => true),
    save: jest.fn(async function (this: any) { return this; }),
  };
  return user;
};

const makeContext = (user = makeUser()) =>
  ({
    user,
    partner: { auth_config: [], save: jest.fn() },
    hasRole: () => false,
    error: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    getService: jest.fn(),
  }) as unknown as Reactory.Server.IReactoryContext;

const removeDir = (dirPath: string): void => {
  for (const name of fs.readdirSync(dirPath)) {
    const entry = path.join(dirPath, name);
    if (fs.statSync(entry).isDirectory()) removeDir(entry);
    else fs.unlinkSync(entry);
  }
  fs.rmdirSync(dirPath);
};

describe('ReactorProviderService: Amazon Bedrock providers', () => {
  let dir: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reactor-bedrock-provider-'));
    fs.mkdirSync(path.join(dir, '.reactor'));
    fs.writeFileSync(
      path.join(dir, '.reactor', 'providers.yaml'),
      JSON.stringify({
        providers: [
          {
            id: 'Bedrock-EU',
            name: 'Amazon Bedrock (EU)',
            providerType: 'bedrock',
            authMethod: 'AWS_SIGV4',
            aws: { region: 'eu-central-1', profile: 'bedrock' },
            defaultModel: 'eu.amazon.nova-micro-v1:0',
            models: [{ id: 'eu.amazon.nova-micro-v1:0', name: 'Nova Micro', capabilities: ['text-generation'] }],
          },
        ],
      })
    );
    savedHome = process.env.HOME;
    process.env.HOME = dir;
    mockTestConnection.mockReset();
  });

  afterEach(() => {
    process.env.HOME = savedHome;
    removeDir(dir);
  });

  const newService = (user = makeUser()) => new ReactorProviderService({} as any, makeContext(user));

  it('routes a bedrock-typed provider to the bedrock service and adapter', async () => {
    const service = newService();
    expect(await service.resolveServiceType('Bedrock-EU')).toBe('bedrock');
    expect(await service.resolveServiceType('bedrock-eu')).toBe('bedrock');
    expect(await service.resolveServiceType('amazon-bedrock')).toBe('bedrock');
    const adapter = await service.getAdapter('bedrock-eu');
    expect(adapter).toBe(await service.getAdapter('bedrock'));
    expect(adapter.adaptResponse({ choices: [{ message: { role: 'assistant', content: 'hi' } }] })).toMatchObject({
      __typename: 'ReactorChatMessage',
      content: 'hi',
    });
  });

  it('keeps the aws settings on the provider', async () => {
    const provider = await newService().getProvider('Bedrock-EU');
    expect(provider?.authMethod).toBe('AWS_SIGV4');
    expect(provider?.aws).toEqual({ region: 'eu-central-1', profile: 'bedrock' });
  });

  it('resolves to the server credentials, ignoring chat-only keys', async () => {
    const service = newService();
    expect(await service.resolveProviderCredentials('Bedrock-EU', { apiKey: 'persona-key' }, { apiKey: 'override' })).toEqual({
      source: 'aws',
    });
  });

  it('reports the provider as configured, with nothing to enter', async () => {
    const [status] = (await newService().getUserProviderAuth()).filter((s: any) => s.provider === 'Bedrock-EU');
    expect(status).toMatchObject({ authMethod: 'AWS_SIGV4', configured: true, source: 'aws', storedSecretFields: [] });
  });

  it('stores only the default flag, and refuses keys and app defaults', async () => {
    const user = makeUser();
    const service = newService(user);
    await expect(
      service.saveProviderAuth({ providerId: 'Bedrock-EU', credentials: { awsAccessKeyId: 'AKIA' } })
    ).rejects.toThrow(/does not take keys/);
    await expect(
      service.saveProviderAuth({ providerId: 'Bedrock-EU', credentials: {}, setAsAppDefault: true })
    ).rejects.toThrow(/nothing to set as the app default/);

    const status = await service.saveProviderAuth({ providerId: 'Bedrock-EU', credentials: {}, setAsAccountDefault: true });
    expect(status).toMatchObject({ configured: true, isDefault: true, source: 'aws' });
    expect(user.authentications).toEqual([
      expect.objectContaining({ provider: 'ai-provider:Bedrock-EU', props: { authMethod: 'AWS_SIGV4', isDefault: true } }),
    ]);
  });

  it('tests the connection through AWS with the default model', async () => {
    mockTestConnection.mockResolvedValue({ success: true, latencyMs: 12, message: 'ok' });
    const result = await newService().testProviderConnection('Bedrock-EU');
    expect(result).toEqual({ success: true, latencyMs: 12, message: 'ok' });
    expect(mockTestConnection).toHaveBeenCalledWith(
      { region: 'eu-central-1', profile: 'bedrock' },
      'eu.amazon.nova-micro-v1:0'
    );
  });
});
