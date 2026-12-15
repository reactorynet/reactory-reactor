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
const mockClearClients = jest.fn();
jest.mock('../providers/bedrockClient', () => {
  const actual = jest.requireActual('../providers/bedrockClient');
  return {
    ...actual,
    testBedrockConnection: (...args: any[]) => mockTestConnection(...args),
    clearBedrockRuntimeClients: (...args: any[]) => mockClearClients(...args),
  };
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

const makeContext = (user = makeUser(), admin = false) =>
  ({
    user: Object.assign(user, { _id: user._id ?? 'user-1' }),
    partner: { auth_config: [], save: jest.fn() },
    hasRole: (role: string) => admin && role === 'ADMIN',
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

  const newService = (user = makeUser(), admin = false) => new ReactorProviderService({} as any, makeContext(user, admin));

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
  describe('AWS SSO sign-in', () => {
    const realFetch = global.fetch;

    beforeEach(() => {
      fs.mkdirSync(path.join(dir, '.aws'));
      fs.writeFileSync(
        path.join(dir, '.aws', 'config'),
        [
          '[profile bedrock]',
          'role_arn = arn:aws:iam::111122223333:role/bedrock-access',
          'source_profile = standard',
          '[profile standard]',
          'sso_session = corp',
          '[sso-session corp]',
          'sso_start_url = https://corp.awsapps.com/start',
          'sso_region = eu-central-1',
        ].join('\n')
      );
      mockClearClients.mockReset();
      global.fetch = jest.fn(async (url: any) => {
        const route = new URL(String(url)).pathname;
        const body =
          route === '/client/register'
            ? { clientId: 'c', clientSecret: 's', clientSecretExpiresAt: Math.floor(Date.now() / 1000) + 90 * 86400 }
            : route === '/device_authorization'
              ? { deviceCode: 'd', userCode: 'WXYZ-1234', verificationUri: 'https://device.sso.eu-central-1.amazonaws.com/', expiresIn: 600, interval: 1 }
              : { accessToken: 'a', expiresIn: 3600, refreshToken: 'r' };
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) } as any;
      }) as any;
    });

    afterEach(() => {
      global.fetch = realFetch;
      jest.restoreAllMocks();
    });

    const status = async (service: any) =>
      (await service.getUserProviderAuth()).find((entry: any) => entry.provider === 'Bedrock-EU');

    it('reports that a sign-in is possible and that the server is not signed in', async () => {
      expect(await status(newService())).toMatchObject({
        authMethod: 'AWS_SIGV4',
        configured: true,
        signInSupported: true,
        signedIn: false,
      });
    });

    it('lets only an administrator sign the server in', async () => {
      await expect(newService().startProviderSignIn('Bedrock-EU')).rejects.toThrow(/only an administrator can do it/);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('signs the server in through AWS SSO and reloads the cached clients', async () => {
      const service = newService(makeUser(), true);
      const challenge = await service.startProviderSignIn('Bedrock-EU');
      expect(challenge).toMatchObject({ providerId: 'Bedrock-EU', userCode: 'WXYZ-1234' });

      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
      const result = await service.pollProviderSignIn('Bedrock-EU');

      expect(result.state).toBe('COMPLETE');
      expect(result.auth).toMatchObject({ provider: 'Bedrock-EU', signInSupported: true, signedIn: true });
      expect(mockClearClients).toHaveBeenCalledTimes(1);
      expect(await status(newService())).toMatchObject({ signedIn: true });
    });

    it('has nothing to sign in to when the profile does not use SSO', async () => {
      fs.writeFileSync(path.join(dir, '.aws', 'config'), '[profile bedrock]\naws_access_key_id = AKIAEXAMPLE\n');
      expect(await status(newService())).toMatchObject({ signInSupported: false, signedIn: false });
      await expect(newService(makeUser(), true).startProviderSignIn('Bedrock-EU')).rejects.toThrow(/nothing to sign in to/);
    });
  });
});
