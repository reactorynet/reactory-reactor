import ReactorProviderService from '../ReactorProviderService';
import { encryptCredentials, decryptCredentials } from '../../../utils/credential-encryption';
import { resetProviderDeviceAuthState } from '../oauth/ProviderDeviceAuth';
import type { ProviderConfig } from '../../../ai/providers/provider-loader';

/** The global fetch, typed for assignment (the server's Node typings predate global fetch). */
const fetchHost = globalThis as unknown as { fetch: typeof fetch };

const AUTH_KEY_PREFIX = 'ai-provider:';

const makeUser = (authentications: any[] = []) => {
  const user: any = {
    authentications,
    setAuthentication: jest.fn(async function (this: any, auth: any) {
      const existing = this.authentications.find((a: any) => a.provider === auth.provider);
      if (existing) {
        existing.props = { ...(existing.props.toObject ? existing.props.toObject() : existing.props), ...auth.props };
        if (auth.lastLogin) existing.lastLogin = auth.lastLogin;
      } else {
        this.authentications.push({ _id: `id-${auth.provider}`, ...auth });
      }
      await this.save();
      return true;
    }),
    removeAuthentication: jest.fn(async function (this: any, provider: string) {
      const found = this.authentications.find((a: any) => a.provider === provider);
      if (found) {
        this.authentications = this.authentications.filter((a: any) => a.provider !== provider);
        await this.save();
        return true;
      }
      return false;
    }),
    save: jest.fn(async function () { return this; }),
  };
  return user;
};

const makeAuth = (providerId: string, props: Record<string, any>) => ({
  _id: `id-${providerId}`,
  provider: `${AUTH_KEY_PREFIX}${providerId}`,
  props,
  lastLogin: new Date(),
});

const makeContext = (overrides: Partial<Reactory.Server.IReactoryContext> & { user?: any; partner?: any; hasRole?: (r: string) => boolean } = {}) => {
  return {
    user: overrides.user ?? makeUser(),
    partner: overrides.partner ?? { auth_config: [], save: jest.fn(async () => true) },
    // Keeping a key on the account needs AI_ALLOW_PROVIDER_USER_KEY; these tests are about
    // what happens once it is allowed. ReactorProviderService.userKeyRole.test.ts covers the gate.
    hasRole: overrides.hasRole ?? ((r: string) => r === 'AI_ALLOW_PROVIDER_USER_KEY'),
    error: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    getService: jest.fn(),
  } as unknown as Reactory.Server.IReactoryContext;
};

describe('ReactorProviderService auth', () => {
  let originalCredentialKey: string | undefined;

  beforeAll(() => {
    originalCredentialKey = process.env.REACTORY_CREDENTIAL_KEY;
    process.env.REACTORY_CREDENTIAL_KEY = 'test-credential-key-0123456789-test';
  });

  afterAll(() => {
    if (originalCredentialKey === undefined) {
      delete process.env.REACTORY_CREDENTIAL_KEY;
    } else {
      process.env.REACTORY_CREDENTIAL_KEY = originalCredentialKey;
    }
  });

  describe('saveProviderAuth + resolveProviderCredentials roundtrip', () => {
    it('encrypts credentials on save and decrypts on resolve (source: user)', async () => {
      const user = makeUser();
      const context = makeContext({ user });
      const service = new ReactorProviderService({} as any, context);

      const plaintext = { apiKey: 'sk-test-1234567890', endpoint: 'https://api.test', organization: 'org-1' };
      await service.saveProviderAuth({ providerId: 'openai', credentials: plaintext, setAsAccountDefault: true });

      // Stored props on the user must be encrypted (apiKey prefixed with 'enc:')
      const stored = user.authentications.find((a: any) => a.provider === `${AUTH_KEY_PREFIX}openai`);
      expect(stored).toBeDefined();
      const storedApiKey = stored.props.toObject ? stored.props.toObject().apiKey : stored.props.apiKey;
      expect(storedApiKey).toMatch(/^enc:/);
      expect(storedApiKey).not.toContain('sk-test-1234567890');

      const resolved = await service.resolveProviderCredentials('openai');
      expect(resolved.source).toBe('user');
      expect(resolved.apiKey).toBe('sk-test-1234567890');
      expect(resolved.endpoint).toBe('https://api.test');
      expect(resolved.organization).toBe('org-1');
    });
  });

  describe('setAsAccountDefault clears isDefault on other providers', () => {
    it('clears isDefault on every other ai-provider:* auth the user holds', async () => {
      const user = makeUser([
        makeAuth('anthropic', { apiKey: 'sk-ant-1', isDefault: true }),
      ]);
      const context = makeContext({ user });
      const service = new ReactorProviderService({} as any, context);

      await service.saveProviderAuth({
        providerId: 'openai',
        credentials: { apiKey: 'sk-openai-1' },
        setAsAccountDefault: true,
      });

      const anthropicAuth = user.authentications.find((a: any) => a.provider === `${AUTH_KEY_PREFIX}anthropic`);
      const anthropicProps = anthropicAuth.props.toObject ? anthropicAuth.props.toObject() : anthropicAuth.props;
      expect(anthropicProps.isDefault).toBe(false);

      const openaiAuth = user.authentications.find((a: any) => a.provider === `${AUTH_KEY_PREFIX}openai`);
      const openaiProps = openaiAuth.props.toObject ? openaiAuth.props.toObject() : openaiAuth.props;
      expect(openaiProps.isDefault).toBe(true);
    });
  });

  describe('setAsAppDefault ADMIN enforcement', () => {
    it('throws when a non-ADMIN user sets setAsAppDefault', async () => {
      const context = makeContext({ hasRole: () => false });
      const service = new ReactorProviderService({} as any, context);

      await expect(
        service.saveProviderAuth({
          providerId: 'openai',
          credentials: { apiKey: 'sk-x' },
          setAsAppDefault: true,
        })
      ).rejects.toThrow(/ADMIN/);
    });

    it('updates partner.auth_config when an ADMIN sets setAsAppDefault', async () => {
      const partner: any = { auth_config: [], save: jest.fn(async () => true) };
      const context = makeContext({ partner, hasRole: (r: string) => r === 'ADMIN' });
      const service = new ReactorProviderService({} as any, context);

      await service.saveProviderAuth({
        providerId: 'openai',
        credentials: { apiKey: 'sk-x' },
        setAsAppDefault: true,
      });

      expect(partner.auth_config.length).toBe(1);
      expect(partner.auth_config[0].provider).toBe(`${AUTH_KEY_PREFIX}openai`);
      expect(partner.auth_config[0].enabled).toBe(true);
      expect(partner.save).toHaveBeenCalled();
    });
  });

  describe('getUserProviderAuth maskedKeyHint is masked, not raw', () => {
    it('returns a masked hint that does not contain the raw key', async () => {
      const user = makeUser();
      const context = makeContext({ user });
      const service = new ReactorProviderService({} as any, context);

      await service.saveProviderAuth({
        providerId: 'openai',
        credentials: { apiKey: 'sk-abcdefghij1234567890' },
      });

      const statuses = await service.getUserProviderAuth();
      const openai = statuses.find((s) => s.provider === 'openai');
      expect(openai).toBeDefined();
      expect(openai!.configured).toBe(true);
      expect(openai!.maskedKeyHint).toBeDefined();
      expect(openai!.maskedKeyHint).not.toContain('abcdefghij1234567890');
      expect(openai!.maskedKeyHint).toMatch(/…/);
    });
  });

  describe('sessionOverride priority', () => {
    it('sessionOverride wins over user-stored credentials', async () => {
      const user = makeUser();
      const context = makeContext({ user });
      const service = new ReactorProviderService({} as any, context);

      await service.saveProviderAuth({
        providerId: 'openai',
        credentials: { apiKey: 'sk-user-key', endpoint: 'https://user.api' },
      });

      const resolved = await service.resolveProviderCredentials('openai', undefined, {
        apiKey: 'sk-session-key',
        endpoint: 'https://session.api',
      });

      expect(resolved.source).toBe('session');
      expect(resolved.apiKey).toBe('sk-session-key');
      expect(resolved.endpoint).toBe('https://session.api');
    });

    it('falls back to user auth when sessionOverride has no credential values', async () => {
      const user = makeUser();
      const context = makeContext({ user });
      const service = new ReactorProviderService({} as any, context);

      await service.saveProviderAuth({
        providerId: 'openai',
        credentials: { apiKey: 'sk-user-key' },
      });

      const resolved = await service.resolveProviderCredentials('openai', undefined, {
        apiKey: undefined,
        endpoint: '',
        organization: null,
      });

      expect(resolved.source).toBe('user');
      expect(resolved.apiKey).toBe('sk-user-key');
    });
  });

  describe('removeProviderAuth', () => {
    it('removes the user authentication entry', async () => {
      const user = makeUser();
      const context = makeContext({ user });
      const service = new ReactorProviderService({} as any, context);

      await service.saveProviderAuth({
        providerId: 'openai',
        credentials: { apiKey: 'sk-x' },
      });
      expect(user.authentications.length).toBe(1);

      const result = await service.removeProviderAuth('openai');
      expect(result).toBe(true);
      expect(user.authentications.length).toBe(0);
    });
  });

  describe('encryption utility parity', () => {
    it('decryptCredentials reverses encryptCredentials', () => {
      const plaintext = { apiKey: 'sk-roundtrip', organization: 'org-x' };
      const encrypted = encryptCredentials(plaintext);
      expect(encrypted.apiKey).toMatch(/^enc:/);
      const decrypted = decryptCredentials(encrypted);
      expect(decrypted.apiKey).toBe('sk-roundtrip');
      expect(decrypted.organization).toBe('org-x');
    });
  });

  describe('generic gateway provider credentials', () => {
    const ENV = ['GATEWAY_API_KEY', 'GATEWAY_URL'];
    const saved: Record<string, string | undefined> = {};

    beforeEach(() => {
      for (const name of ENV) saved[name] = process.env[name];
    });

    afterEach(() => {
      for (const name of ENV) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    });

    it('resolves apiKey and endpoint from credentialEnvVars, with no key provider', async () => {
      process.env.GATEWAY_API_KEY = 'sk-gateway-env';
      process.env.GATEWAY_URL = 'https://gateway.example.com/v1';
      const service = new ReactorProviderService({} as Reactory.Service.IReactoryServiceProps, makeContext());
      await service.registerProvider({
        id: 'gateway',
        name: 'Example Gateway',
        providerType: 'openai',
        models: [],
        capabilities: [],
        credentialEnvVars: { apiKey: 'GATEWAY_API_KEY', endpoint: 'GATEWAY_URL' },
        status: { available: true, lastChecked: new Date(), uptime: 99.9, responseTime: 0, errorRate: 0 },
      });

      const resolved = await service.resolveProviderCredentials('gateway');

      expect(resolved).toEqual({
        apiKey: 'sk-gateway-env',
        endpoint: 'https://gateway.example.com/v1',
        source: 'environment',
      });
      expect(resolved.apiKeyProvider).toBeUndefined();
    });
  });
  describe('OAUTH_DEVICE providers', () => {
    const ISSUER = 'https://idp.example.com/oauth2/default';
    const GATEWAY: ProviderConfig = {
      id: 'gateway',
      name: 'Example Gateway',
      providerType: 'openai',
      endpointUrl: 'https://gateway.example.com/v1',
      authMethod: 'OAUTH_DEVICE',
      oauth: { issuer: ISSUER, clientId: 'example-client-id', scopes: ['openid', 'email', 'offline_access', 'gateway'] },
      credentialRequirements: ['apiKey'],
      credentialEnvVars: { apiKey: 'GATEWAY_OAUTH_TEST_KEY' },
      models: [],
      capabilities: [],
      status: { available: true, lastChecked: new Date(), uptime: 99.9, responseTime: 0, errorRate: 0 },
    };
    const NOW = Date.now();
    const savedFetch = fetchHost.fetch;

    const json = (body: unknown, status = 200): Response =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    const metadata = {
      device_authorization_endpoint: `${ISSUER}/v1/device/authorize`,
      token_endpoint: `${ISSUER}/v1/token`,
      revocation_endpoint: `${ISSUER}/v1/revoke`,
    };

    /** Props as a completed device sign-in stores them. */
    const signedInProps = (overrides: Record<string, unknown> = {}) => ({
      authMethod: 'OAUTH_DEVICE',
      ...encryptCredentials({ refreshToken: 'refresh-1', accessToken: 'access-1', signedInAs: 'user@example.com' }),
      accessTokenExpiresAt: NOW + 3_600_000,
      refreshExpiresAt: NOW + 86_400_000,
      ...overrides,
    });

    type TestPartner = { auth_config: Array<Record<string, unknown>>; save: jest.Mock };
    const setup = async (
      options: { signedIn?: boolean; partner?: TestPartner; authentications?: Array<ReturnType<typeof makeAuth>> } = {}
    ) => {
      const authentications = options.authentications ?? (options.signedIn ? [makeAuth('gateway', signedInProps())] : []);
      const user = makeUser(authentications);
      user._id = 'user-1';
      const partner = options.partner ?? { auth_config: [], save: jest.fn(async () => true) };
      const context = makeContext({
        user,
        partner: partner as unknown as Reactory.Models.IReactoryClientDocument,
        hasRole: () => true,
      });
      const service = new ReactorProviderService({} as Reactory.Service.IReactoryServiceProps, context);
      await service.registerProvider({ ...GATEWAY });
      return { service, user, partner, context };
    };

    beforeEach(() => {
      resetProviderDeviceAuthState();
    });

    afterEach(() => {
      fetchHost.fetch = savedFetch;
      delete process.env.GATEWAY_OAUTH_TEST_KEY;
    });

    it('uses only the user sign-in: no session, app, persona or environment credentials', async () => {
      process.env.GATEWAY_OAUTH_TEST_KEY = 'sk-env';
      const partner = {
        auth_config: [{ provider: 'ai-provider:gateway', enabled: true, properties: encryptCredentials({ apiKey: 'sk-app' }) }],
        save: jest.fn(),
      };
      const { service } = await setup({ signedIn: true, partner });
      fetchHost.fetch = jest.fn() as unknown as typeof fetch;

      const resolved = await service.resolveProviderCredentials(
        'gateway',
        { apiKey: 'sk-persona', apiBaseURL: 'https://persona.example.com' },
        { apiKey: 'sk-session', endpoint: 'https://session.example.com' }
      );

      expect(resolved.source).toBe('oauth');
      expect(resolved.apiKey).toBeUndefined();
      expect(resolved.endpoint).toBeUndefined();
      expect(typeof resolved.apiKeyProvider).toBe('function');
      await expect(resolved.apiKeyProvider!()).resolves.toBe('access-1');
      expect(fetchHost.fetch).not.toHaveBeenCalled();
    });

    it('resolves to none when the user is not signed in, whatever else is configured', async () => {
      process.env.GATEWAY_OAUTH_TEST_KEY = 'sk-env';
      const partner = {
        auth_config: [{ provider: 'ai-provider:gateway', enabled: true, properties: encryptCredentials({ apiKey: 'sk-app' }) }],
        save: jest.fn(),
      };
      const { service } = await setup({ partner });
      const resolved = await service.resolveProviderCredentials('gateway', { apiKey: 'sk-persona' }, { apiKey: 'sk-session' });
      expect(resolved).toEqual({ source: 'none' });
    });

    it('rejects setAsAppDefault with a clear error', async () => {
      const { service, partner } = await setup({ signedIn: true });
      await expect(
        service.saveProviderAuth({ providerId: 'gateway', credentials: {}, setAsAppDefault: true })
      ).rejects.toThrow('Example Gateway uses per-user sign-in, so it cannot be the app default');
      expect(partner.save).not.toHaveBeenCalled();
    });

    it('rejects saving credentials for a sign-in provider', async () => {
      const { service, user } = await setup();
      await expect(
        service.saveProviderAuth({ providerId: 'gateway', credentials: { apiKey: 'sk-x' } })
      ).rejects.toThrow(/uses sign-in instead of saved credentials/);
      expect(user.authentications).toHaveLength(0);
    });

    it('reports the sign-in in the status: configured = signedIn, no app default, no secrets', async () => {
      const partner = {
        auth_config: [{ provider: 'ai-provider:gateway', enabled: true, properties: encryptCredentials({ apiKey: 'sk-app' }) }],
        save: jest.fn(),
      };
      const { service } = await setup({ signedIn: true, partner });
      const status = (await service.getUserProviderAuth()).find((s) => s.provider === 'gateway');

      expect(status).toEqual({
        provider: 'gateway',
        authMethod: 'OAUTH_DEVICE',
        configured: true,
        signedIn: true,
        signedInAs: 'user@example.com',
        sessionExpiresAt: new Date(NOW + 86_400_000),
        isDefault: false,
        isAppDefault: false,
        source: 'oauth',
        storedSecretFields: [],
        fieldValues: null,
        signInSupported: true,
      });
      expect(JSON.stringify(status)).not.toMatch(/access-1|refresh-1/);
    });

    it('reports a signed-out user, and a sign-in without a known expiry', async () => {
      const signedOut = await setup();
      const status = (await signedOut.service.getUserProviderAuth()).find((s) => s.provider === 'gateway');
      expect(status).toMatchObject({ configured: false, signedIn: false, signedInAs: null, sessionExpiresAt: null, source: 'none' });

      const noExpiry = await setup({ authentications: [makeAuth('gateway', signedInProps({ refreshExpiresAt: undefined }))] });
      const status2 = (await noExpiry.service.getUserProviderAuth()).find((s) => s.provider === 'gateway');
      expect(status2).toMatchObject({ signedIn: true, sessionExpiresAt: null });
    });

    it('ReactorRemoveProviderAuth signs out: revokes the refresh token and removes the sign-in', async () => {
      const { service, user } = await setup({ signedIn: true });
      const calls: Array<{ url: string; body: string }> = [];
      fetchHost.fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), body: String(init?.body ?? '') });
        if (String(url).endsWith('/.well-known/oauth-authorization-server')) return json(metadata);
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch;

      await expect(service.removeProviderAuth('gateway')).resolves.toBe(true);

      const revoke = calls.find((call) => call.url === metadata.revocation_endpoint);
      expect(new URLSearchParams(revoke?.body).get('token')).toBe('refresh-1');
      expect(new URLSearchParams(revoke?.body).get('token_type_hint')).toBe('refresh_token');
      expect(user.authentications).toHaveLength(0);
    });

    it('starts and completes a sign-in through the service', async () => {
      const { service, user } = await setup();
      fetchHost.fetch = jest.fn(async (url: string | URL | Request) => {
        const target = String(url);
        if (target.endsWith('/.well-known/oauth-authorization-server')) return json(metadata);
        if (target === metadata.device_authorization_endpoint) {
          return json({ device_code: 'device-code-1', user_code: 'WXYZ-1234', verification_uri: 'https://idp.example.com/activate', interval: 1 });
        }
        return json({ access_token: 'access-9', refresh_token: 'refresh-9', expires_in: 3600 });
      }) as unknown as typeof fetch;

      const challenge = await service.startProviderSignIn('gateway');
      expect(challenge).toMatchObject({ providerId: 'gateway', userCode: 'WXYZ-1234', intervalSeconds: 1 });
      expect(JSON.stringify(challenge)).not.toContain('device-code-1');

      const early = await service.pollProviderSignIn('gateway');
      expect(early.state).toBe('SLOW_DOWN');

      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_000);
      try {
        const result = await service.pollProviderSignIn('gateway');
        expect(result.state).toBe('COMPLETE');
        expect(result.auth).toMatchObject({ provider: 'gateway', authMethod: 'OAUTH_DEVICE', signedIn: true, configured: true });
        expect(JSON.stringify(result)).not.toMatch(/access-9|refresh-9/);
      } finally {
        jest.restoreAllMocks();
      }
      expect(user.authentications).toHaveLength(1);
    });

    it('says credential encryption is not configured when REACTORY_CREDENTIAL_KEY is missing', async () => {
      const { service, user } = await setup();
      fetchHost.fetch = jest.fn(async (url: string | URL | Request) => {
        const target = String(url);
        if (target.endsWith('/.well-known/oauth-authorization-server')) return json(metadata);
        if (target === metadata.device_authorization_endpoint) {
          return json({ device_code: 'device-code-2', user_code: 'ABCD-5678', verification_uri: 'https://idp.example.com/activate', interval: 1 });
        }
        return json({ access_token: 'access-10', refresh_token: 'refresh-10', expires_in: 3600 });
      }) as unknown as typeof fetch;
      await service.startProviderSignIn('gateway');

      const savedKey = process.env.REACTORY_CREDENTIAL_KEY;
      delete process.env.REACTORY_CREDENTIAL_KEY;
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_000);
      try {
        const result = await service.pollProviderSignIn('gateway');
        expect(result.state).toBe('ERROR');
        expect(result.message).toMatch(/REACTORY_CREDENTIAL_KEY/);
        expect(JSON.stringify(result)).not.toMatch(/access-10|refresh-10/);
      } finally {
        process.env.REACTORY_CREDENTIAL_KEY = savedKey;
        jest.restoreAllMocks();
      }
      expect(user.authentications).toHaveLength(0);
    });

    it('refuses to start a sign-in for an API-key provider', async () => {
      const { service } = await setup();
      await expect(service.startProviderSignIn('openai')).rejects.toThrow(/does not use sign-in/);
    });

    it('tests the connection with the signed-in user access token', async () => {
      const { service } = await setup({ signedIn: true });
      const fetchMock = jest.fn(async () => new Response('{}', { status: 200 }));
      fetchHost.fetch = fetchMock as unknown as typeof fetch;

      const result = await service.testProviderConnection('gateway');

      expect(result.success).toBe(true);
      expect(result.details?.source).toBe('oauth');
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('https://gateway.example.com/v1');
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer access-1');
    });

    it('asks to sign in first when testing without a sign-in', async () => {
      const { service } = await setup();
      const result = await service.testProviderConnection('gateway');
      expect(result).toMatchObject({ success: false, message: 'Sign in to Example Gateway first.' });
    });
  });

  describe('API_KEY status and partial saves', () => {
    it('lists stored secret names and non-secret values, never secret values', async () => {
      const user = makeUser();
      const service = new ReactorProviderService({} as Reactory.Service.IReactoryServiceProps, makeContext({ user }));
      await service.saveProviderAuth({
        providerId: 'openai',
        credentials: { apiKey: 'sk-abcdefghij1234567890', endpoint: 'https://gateway.example.com/v1', organization: 'org-1' },
      });

      const status = (await service.getUserProviderAuth()).find((s) => s.provider === 'openai');
      expect(status).toMatchObject({
        authMethod: 'API_KEY',
        configured: true,
        signedIn: false,
        signedInAs: null,
        sessionExpiresAt: null,
        storedSecretFields: ['apiKey'],
        fieldValues: { endpoint: 'https://gateway.example.com/v1', organization: 'org-1' },
      });
      expect(JSON.stringify(status)).not.toContain('abcdefghij1234567890');
    });

    it('reports no stored fields for a provider the user has not configured', async () => {
      const service = new ReactorProviderService({} as Reactory.Service.IReactoryServiceProps, makeContext());
      const status = (await service.getUserProviderAuth()).find((s) => s.provider === 'openai');
      expect(status).toMatchObject({ authMethod: 'API_KEY', configured: false, storedSecretFields: [], fieldValues: null, signedIn: false });
    });

    it.each([
      ['blank', { apiKey: '', endpoint: 'https://new.example.com/v1' }],
      ['omitted', { endpoint: 'https://new.example.com/v1' }],
      ['whitespace', { apiKey: '   ', endpoint: 'https://new.example.com/v1' }],
    ])('keeps the stored secret when a save leaves it %s', async (_label, credentials) => {
      const user = makeUser();
      const service = new ReactorProviderService({} as Reactory.Service.IReactoryServiceProps, makeContext({ user }));
      await service.saveProviderAuth({
        providerId: 'openai',
        credentials: { apiKey: 'sk-keep-me-1234567890', endpoint: 'https://old.example.com/v1' },
      });

      const status = await service.saveProviderAuth({ providerId: 'openai', credentials });

      const resolved = await service.resolveProviderCredentials('openai');
      expect(resolved.apiKey).toBe('sk-keep-me-1234567890');
      expect(resolved.endpoint).toBe('https://new.example.com/v1');
      expect(status.storedSecretFields).toEqual(['apiKey']);
      expect(status.maskedKeyHint).toMatch(/…7890$/);
      const stored = user.authentications[0].props;
      expect(stored.apiKey).toMatch(/^enc:/);
    });

    it('replaces the stored secret when a new value is sent', async () => {
      const user = makeUser();
      const service = new ReactorProviderService({} as Reactory.Service.IReactoryServiceProps, makeContext({ user }));
      await service.saveProviderAuth({ providerId: 'openai', credentials: { apiKey: 'sk-old-1234567890' } });
      await service.saveProviderAuth({ providerId: 'openai', credentials: { apiKey: 'sk-new-0987654321' } });
      expect((await service.resolveProviderCredentials('openai')).apiKey).toBe('sk-new-0987654321');
    });
  });
});
