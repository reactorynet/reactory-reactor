import {
  ACCESS_TOKEN_MIN_REMAINING_MS,
  AuthenticationOwner,
  StoredAuthentication,
  createAccessTokenProvider,
  decodeJwtPayloadUnverified,
  discoverAuthorizationServer,
  hasPendingSignIn,
  pollDeviceSignIn,
  readStoredSignIn,
  resetProviderDeviceAuthState,
  signOutDeviceSignIn,
  startDeviceSignIn,
} from '../ProviderDeviceAuth';

/** The global fetch, typed for assignment (the server's Node typings predate global fetch). */
const fetchHost = globalThis as unknown as { fetch: typeof fetch };

const ISSUER = 'https://idp.example.com/oauth2/default';
const AS_METADATA = `${ISSUER}/.well-known/oauth-authorization-server`;
const OIDC_METADATA = `${ISSUER}/.well-known/openid-configuration`;
const DEVICE_ENDPOINT = `${ISSUER}/v1/device/authorize`;
const TOKEN_ENDPOINT = `${ISSUER}/v1/token`;
const REVOKE_ENDPOINT = `${ISSUER}/v1/revoke`;

const PROVIDER = {
  id: 'gateway',
  name: 'Example Gateway',
  oauth: { issuer: ISSUER, clientId: 'example-client-id', scopes: ['openid', 'email', 'offline_access', 'gateway'] },
};
const USER_ID = 'user-1';
const T0 = new Date('2026-12-01T10:00:00Z').getTime();

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const metadataBody = (overrides: Record<string, unknown> = {}) => ({
  issuer: ISSUER,
  device_authorization_endpoint: DEVICE_ENDPOINT,
  token_endpoint: TOKEN_ENDPOINT,
  revocation_endpoint: REVOKE_ENDPOINT,
  ...overrides,
});

const jwt = (claims: Record<string, unknown>): string =>
  `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

type Route = (init: RequestInit | undefined) => Response | Promise<Response>;

/** A fetch mock routed by URL; records every call with its form body. */
const installFetch = (routes: Record<string, Route | Route[]>) => {
  const calls: Array<{ url: string; form: URLSearchParams }> = [];
  const queues: Record<string, Route[]> = {};
  for (const [url, route] of Object.entries(routes)) queues[url] = Array.isArray(route) ? [...route] : [route];
  const mock = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, form: new URLSearchParams(typeof init?.body === 'string' ? init.body : '') });
    const queue = queues[url];
    if (!queue || queue.length === 0) return json({ error: 'not_found' }, 404);
    const route = queue.length > 1 ? queue.shift()! : queue[0];
    return route(init);
  });
  fetchHost.fetch = mock as unknown as typeof fetch;
  return { mock, calls, callsTo: (url: string) => calls.filter((call) => call.url === url) };
};

const makeUser = (authentications: StoredAuthentication[] = []) => {
  const user: AuthenticationOwner & { authentications: StoredAuthentication[]; save: jest.Mock } = {
    _id: USER_ID,
    authentications,
    setAuthentication: jest.fn(async (auth) => {
      user.authentications.push({ provider: auth.provider, props: auth.props, lastLogin: auth.lastLogin });
      return true;
    }),
    removeAuthentication: jest.fn(async (provider: string) => {
      user.authentications = user.authentications.filter((a) => a.provider !== provider);
      return true;
    }),
    save: jest.fn(async () => user),
  };
  return user;
};

/** A user holding a stored sign-in, written through the real code path. */
const signedInUser = async (tokens: Record<string, unknown>): Promise<ReturnType<typeof makeUser>> => {
  const user = makeUser();
  installFetch({
    [AS_METADATA]: () => json(metadataBody()),
    [DEVICE_ENDPOINT]: () => json({ device_code: 'dc-1', user_code: 'ABCD-EFGH', verification_uri: 'https://idp.example.com/activate', interval: 5, expires_in: 600 }),
    [TOKEN_ENDPOINT]: () => json(tokens),
  });
  await startDeviceSignIn({ userId: USER_ID, provider: PROVIDER });
  jest.setSystemTime(Date.now() + 5_000);
  const outcome = await pollDeviceSignIn({ userId: USER_ID, provider: PROVIDER, user });
  expect(outcome.state).toBe('COMPLETE');
  return user;
};

describe('ProviderDeviceAuth', () => {
  const savedFetch = fetchHost.fetch;
  const savedKey = process.env.REACTORY_CREDENTIAL_KEY;

  beforeAll(() => {
    process.env.REACTORY_CREDENTIAL_KEY = 'test-credential-key-0123456789-test';
  });

  afterAll(() => {
    fetchHost.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.REACTORY_CREDENTIAL_KEY;
    else process.env.REACTORY_CREDENTIAL_KEY = savedKey;
  });

  beforeEach(() => {
    jest.useFakeTimers({ now: T0, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    resetProviderDeviceAuthState();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('discovery', () => {
    it('reads the OAuth authorization server metadata', async () => {
      const { callsTo } = installFetch({ [AS_METADATA]: () => json(metadataBody()) });
      await expect(discoverAuthorizationServer(`${ISSUER}/`)).resolves.toEqual({
        deviceAuthorizationEndpoint: DEVICE_ENDPOINT,
        tokenEndpoint: TOKEN_ENDPOINT,
        revocationEndpoint: REVOKE_ENDPOINT,
      });
      expect(callsTo(OIDC_METADATA)).toHaveLength(0);
    });

    it('falls back to the OpenID configuration', async () => {
      const { callsTo } = installFetch({
        [AS_METADATA]: () => json({ error: 'not_found' }, 404),
        [OIDC_METADATA]: () => json(metadataBody({ revocation_endpoint: undefined })),
      });
      const metadata = await discoverAuthorizationServer(ISSUER);
      expect(metadata.deviceAuthorizationEndpoint).toBe(DEVICE_ENDPOINT);
      expect(metadata.revocationEndpoint).toBeUndefined();
      expect(callsTo(AS_METADATA)).toHaveLength(1);
      expect(callsTo(OIDC_METADATA)).toHaveLength(1);
    });

    it('falls back when the first document lacks the device endpoint', async () => {
      installFetch({
        [AS_METADATA]: () => json(metadataBody({ device_authorization_endpoint: undefined })),
        [OIDC_METADATA]: () => json(metadataBody()),
      });
      await expect(discoverAuthorizationServer(ISSUER)).resolves.toMatchObject({ deviceAuthorizationEndpoint: DEVICE_ENDPOINT });
    });

    it('fails readably when no document offers device sign-in', async () => {
      installFetch({
        [AS_METADATA]: () => json(metadataBody({ device_authorization_endpoint: undefined })),
        [OIDC_METADATA]: () => json(metadataBody({ device_authorization_endpoint: undefined })),
      });
      await expect(discoverAuthorizationServer(ISSUER)).rejects.toThrow(/does not support device sign-in/);
    });

    it('fails readably when the issuer cannot be read', async () => {
      fetchHost.fetch = jest.fn(async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch;
      await expect(discoverAuthorizationServer(ISSUER)).rejects.toThrow(/Could not read the sign-in service settings/);
    });

    it('caches per issuer until the TTL passes', async () => {
      const { callsTo } = installFetch({ [AS_METADATA]: () => json(metadataBody()) });
      await discoverAuthorizationServer(ISSUER);
      await discoverAuthorizationServer(ISSUER);
      expect(callsTo(AS_METADATA)).toHaveLength(1);

      jest.setSystemTime(T0 + 60 * 60 * 1000 + 1);
      await discoverAuthorizationServer(ISSUER);
      expect(callsTo(AS_METADATA)).toHaveLength(2);
    });
  });

  describe('start', () => {
    it('posts the client, scopes and audience form-encoded, keeps the device code and returns the challenge', async () => {
      const { callsTo, mock } = installFetch({
        [AS_METADATA]: () => json(metadataBody()),
        [DEVICE_ENDPOINT]: () =>
          json({
            device_code: 'secret-device-code',
            user_code: 'ABCD-EFGH',
            verification_uri: 'https://idp.example.com/activate',
            verification_uri_complete: 'https://idp.example.com/activate?user_code=ABCD-EFGH',
            expires_in: 600,
            interval: 7,
          }),
      });

      const challenge = await startDeviceSignIn({
        userId: USER_ID,
        provider: { ...PROVIDER, oauth: { ...PROVIDER.oauth, audience: 'api://gateway' } },
      });

      expect(challenge).toEqual({
        providerId: 'gateway',
        userCode: 'ABCD-EFGH',
        verificationUri: 'https://idp.example.com/activate',
        verificationUriComplete: 'https://idp.example.com/activate?user_code=ABCD-EFGH',
        expiresAt: new Date(T0 + 600_000),
        intervalSeconds: 7,
      });
      expect(JSON.stringify(challenge)).not.toContain('secret-device-code');
      expect(hasPendingSignIn(USER_ID, 'gateway')).toBe(true);

      const [call] = callsTo(DEVICE_ENDPOINT);
      expect(call.form.get('client_id')).toBe('example-client-id');
      expect(call.form.get('scope')).toBe('openid email offline_access gateway');
      expect(call.form.get('audience')).toBe('api://gateway');
      const init = mock.mock.calls.find(([url]) => String(url) === DEVICE_ENDPOINT)?.[1];
      expect(init?.method).toBe('POST');
      expect((init?.headers as Record<string, string>)['Content-Type']).toBe('application/x-www-form-urlencoded');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    });

    it('fails readably when the IdP refuses', async () => {
      installFetch({
        [AS_METADATA]: () => json(metadataBody()),
        [DEVICE_ENDPOINT]: () => json({ error: 'invalid_client', error_description: 'Client not allowed' }, 401),
      });
      await expect(startDeviceSignIn({ userId: USER_ID, provider: PROVIDER })).rejects.toThrow(
        'Could not start sign-in to Example Gateway: Client not allowed (invalid_client).'
      );
      expect(hasPendingSignIn(USER_ID, 'gateway')).toBe(false);
    });

    it('replaces an older pending sign-in', async () => {
      const { callsTo } = installFetch({
        [AS_METADATA]: () => json(metadataBody()),
        [DEVICE_ENDPOINT]: [
          () => json({ device_code: 'first', user_code: 'AAAA', verification_uri: 'https://idp.example.com/activate' }),
          () => json({ device_code: 'second', user_code: 'BBBB', verification_uri: 'https://idp.example.com/activate' }),
        ],
        [TOKEN_ENDPOINT]: () => json({ error: 'authorization_pending' }, 400),
      });
      await startDeviceSignIn({ userId: USER_ID, provider: PROVIDER });
      await startDeviceSignIn({ userId: USER_ID, provider: PROVIDER });
      jest.setSystemTime(T0 + 5_000);
      await pollDeviceSignIn({ userId: USER_ID, provider: PROVIDER, user: makeUser() });
      expect(callsTo(TOKEN_ENDPOINT)[0].form.get('device_code')).toBe('second');
    });
  });

  describe('poll', () => {
    const start = async (tokenRoutes: Route | Route[]) => {
      const fetchMock = installFetch({
        [AS_METADATA]: () => json(metadataBody()),
        [DEVICE_ENDPOINT]: () =>
          json({ device_code: 'dc-1', user_code: 'ABCD', verification_uri: 'https://idp.example.com/activate', interval: 5, expires_in: 300 }),
        [TOKEN_ENDPOINT]: tokenRoutes,
      });
      await startDeviceSignIn({ userId: USER_ID, provider: PROVIDER });
      return fetchMock;
    };
    const poll = (user = makeUser()) => pollDeviceSignIn({ userId: USER_ID, provider: PROVIDER, user });

    it('sends the device_code grant and maps authorization_pending to PENDING', async () => {
      const { callsTo } = await start(() => json({ error: 'authorization_pending' }, 400));
      jest.setSystemTime(T0 + 5_000);
      await expect(poll()).resolves.toEqual({ state: 'PENDING' });
      const form = callsTo(TOKEN_ENDPOINT)[0].form;
      expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
      expect(form.get('device_code')).toBe('dc-1');
      expect(form.get('client_id')).toBe('example-client-id');
    });

    it('returns SLOW_DOWN without calling the IdP when polled before the interval', async () => {
      const { callsTo } = await start(() => json({ error: 'authorization_pending' }, 400));
      jest.setSystemTime(T0 + 4_000);
      await expect(poll()).resolves.toMatchObject({ state: 'SLOW_DOWN' });
      expect(callsTo(TOKEN_ENDPOINT)).toHaveLength(0);

      jest.setSystemTime(T0 + 5_000);
      await expect(poll()).resolves.toEqual({ state: 'PENDING' });
      jest.setSystemTime(T0 + 6_000);
      await expect(poll()).resolves.toMatchObject({ state: 'SLOW_DOWN' });
      expect(callsTo(TOKEN_ENDPOINT)).toHaveLength(1);
    });

    it('maps slow_down to SLOW_DOWN and raises the interval by 5s', async () => {
      const { callsTo } = await start([
        () => json({ error: 'slow_down' }, 400),
        () => json({ error: 'authorization_pending' }, 400),
      ]);
      jest.setSystemTime(T0 + 5_000);
      await expect(poll()).resolves.toMatchObject({ state: 'SLOW_DOWN', message: expect.stringContaining('10 seconds') });

      jest.setSystemTime(T0 + 5_000 + 9_000);
      await expect(poll()).resolves.toMatchObject({ state: 'SLOW_DOWN' });
      expect(callsTo(TOKEN_ENDPOINT)).toHaveLength(1);

      jest.setSystemTime(T0 + 5_000 + 10_000);
      await expect(poll()).resolves.toEqual({ state: 'PENDING' });
      expect(callsTo(TOKEN_ENDPOINT)).toHaveLength(2);
    });

    it.each([
      ['expired_token', 'EXPIRED', /expired/],
      ['access_denied', 'DENIED', /declined/],
    ])('maps %s to %s and ends the sign-in', async (error, state, message) => {
      await start(() => json({ error }, 400));
      jest.setSystemTime(T0 + 5_000);
      const outcome = await poll();
      expect(outcome.state).toBe(state);
      expect(outcome.message).toMatch(message);
      expect(hasPendingSignIn(USER_ID, 'gateway')).toBe(false);
    });

    it('maps any other error to ERROR with a readable message', async () => {
      await start(() => json({ error: 'invalid_client', error_description: 'Client authentication failed' }, 401));
      jest.setSystemTime(T0 + 5_000);
      await expect(poll()).resolves.toEqual({
        state: 'ERROR',
        message: 'Sign-in to Example Gateway failed: Client authentication failed (invalid_client).',
      });
      expect(hasPendingSignIn(USER_ID, 'gateway')).toBe(false);
    });

    it('maps a network failure to ERROR', async () => {
      await start(() => {
        throw new TypeError('fetch failed');
      });
      jest.setSystemTime(T0 + 5_000);
      await expect(poll()).resolves.toMatchObject({ state: 'ERROR', message: expect.stringMatching(/Could not reach/) });
    });

    it('returns EXPIRED once the device code lifetime has passed, without calling the IdP', async () => {
      const { callsTo } = await start(() => json({ error: 'authorization_pending' }, 400));
      jest.setSystemTime(T0 + 300_000);
      await expect(poll()).resolves.toMatchObject({ state: 'EXPIRED' });
      expect(callsTo(TOKEN_ENDPOINT)).toHaveLength(0);
    });

    it('returns ERROR when nothing is pending', async () => {
      installFetch({});
      await expect(poll()).resolves.toMatchObject({ state: 'ERROR', message: expect.stringMatching(/Start the sign-in again/) });
    });

    it('stores the tokens encrypted on COMPLETE and clears the pending entry', async () => {
      await start(() =>
        json({
          access_token: 'access-token-1',
          refresh_token: 'refresh-token-1',
          expires_in: 3600,
          refresh_token_expires_in: 86400,
          id_token: jwt({ sub: 'subject-1', email: 'user@example.com' }),
        })
      );
      const user = makeUser([{ provider: 'ai-provider:gateway', props: { apiKey: 'enc:old', isDefault: true } }]);
      jest.setSystemTime(T0 + 5_000);
      await expect(poll(user)).resolves.toEqual({ state: 'COMPLETE' });
      expect(hasPendingSignIn(USER_ID, 'gateway')).toBe(false);

      const entry = user.authentications.find((a) => a.provider === 'ai-provider:gateway');
      const props = entry?.props as Record<string, unknown>;
      expect(props.authMethod).toBe('OAUTH_DEVICE');
      expect(props.refreshToken).toMatch(/^enc:/);
      expect(props.accessToken).toMatch(/^enc:/);
      expect(props.signedInAs).toMatch(/^enc:/);
      expect(props).not.toHaveProperty('apiKey');
      expect(props.isDefault).toBe(true);
      expect(JSON.stringify(user.authentications)).not.toMatch(/access-token-1|refresh-token-1|user@example\.com/);

      expect(readStoredSignIn(user, 'gateway')).toEqual({
        refreshToken: 'refresh-token-1',
        accessToken: 'access-token-1',
        accessTokenExpiresAt: T0 + 5_000 + 3_600_000,
        signedInAs: 'user@example.com',
        refreshExpiresAt: T0 + 5_000 + 86_400_000,
        isDefault: true,
      });
    });

    it('uses the access token subject when there is no id_token email', async () => {
      await start(() => json({ access_token: jwt({ sub: 'subject-2' }), refresh_token: 'refresh', expires_in: 3600 }));
      const user = makeUser();
      jest.setSystemTime(T0 + 5_000);
      await poll(user);
      expect(readStoredSignIn(user, 'gateway')?.signedInAs).toBe('subject-2');
      expect(readStoredSignIn(user, 'gateway')?.refreshExpiresAt).toBeUndefined();
    });

    it('refuses a sign-in without a refresh token', async () => {
      await start(() => json({ access_token: 'only-access', expires_in: 3600 }));
      const user = makeUser();
      jest.setSystemTime(T0 + 5_000);
      await expect(poll(user)).resolves.toMatchObject({ state: 'ERROR', message: expect.stringMatching(/offline_access/) });
      expect(user.authentications).toHaveLength(0);
    });
  });

  describe('access token provider', () => {
    const tokens = (accessToken: string, refreshToken?: string, expiresIn = 3600) => ({
      access_token: accessToken,
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
      expires_in: expiresIn,
    });

    it('returns the cached access token while it has more than 60s left', async () => {
      const user = await signedInUser(tokens('access-1', 'refresh-1'));
      const { callsTo } = installFetch({ [AS_METADATA]: () => json(metadataBody()) });
      const getKey = createAccessTokenProvider({
        userId: USER_ID,
        provider: PROVIDER,
        loadUser: async () => user,
        stored: readStoredSignIn(user, 'gateway'),
      });

      await expect(getKey()).resolves.toBe('access-1');
      jest.setSystemTime(T0 + 5_000 + 3_600_000 - ACCESS_TOKEN_MIN_REMAINING_MS - 1_000);
      await expect(getKey()).resolves.toBe('access-1');
      expect(callsTo(TOKEN_ENDPOINT)).toHaveLength(0);
    });

    it('refreshes near expiry and persists a rotated refresh token, encrypted', async () => {
      const user = await signedInUser(tokens('access-1', 'refresh-1'));
      const { callsTo } = installFetch({
        [AS_METADATA]: () => json(metadataBody()),
        [TOKEN_ENDPOINT]: () => json(tokens('access-2', 'refresh-2')),
      });
      const loadUser = jest.fn(async () => user);
      const getKey = createAccessTokenProvider({ userId: USER_ID, provider: PROVIDER, loadUser, stored: readStoredSignIn(user, 'gateway') });

      jest.setSystemTime(T0 + 5_000 + 3_600_000 - 30_000);
      await expect(getKey()).resolves.toBe('access-2');

      const [refresh] = callsTo(TOKEN_ENDPOINT);
      expect(refresh.form.get('grant_type')).toBe('refresh_token');
      expect(refresh.form.get('refresh_token')).toBe('refresh-1');
      expect(refresh.form.get('client_id')).toBe('example-client-id');
      expect(loadUser).toHaveBeenCalled();

      const stored = readStoredSignIn(user, 'gateway');
      expect(stored).toMatchObject({ refreshToken: 'refresh-2', accessToken: 'access-2' });
      expect(JSON.stringify(user.authentications)).not.toMatch(/access-2|refresh-2/);

      // The new token is cached.
      await expect(getKey()).resolves.toBe('access-2');
      expect(callsTo(TOKEN_ENDPOINT)).toHaveLength(1);
    });

    it('keeps the old refresh token when the IdP does not rotate it', async () => {
      const user = await signedInUser(tokens('access-1', 'refresh-1', 30));
      installFetch({
        [AS_METADATA]: () => json(metadataBody()),
        [TOKEN_ENDPOINT]: () => json(tokens('access-2')),
      });
      const getKey = createAccessTokenProvider({ userId: USER_ID, provider: PROVIDER, loadUser: async () => user });
      await expect(getKey()).resolves.toBe('access-2');
      expect(readStoredSignIn(user, 'gateway')?.refreshToken).toBe('refresh-1');
    });

    it('refreshes once for concurrent callers (single flight)', async () => {
      const user = await signedInUser(tokens('access-1', 'refresh-1', 30));
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { callsTo } = installFetch({
        [AS_METADATA]: () => json(metadataBody()),
        [TOKEN_ENDPOINT]: async () => {
          await gate;
          return json(tokens('access-2', 'refresh-2'));
        },
      });
      const a = createAccessTokenProvider({ userId: USER_ID, provider: PROVIDER, loadUser: async () => user });
      const b = createAccessTokenProvider({ userId: USER_ID, provider: PROVIDER, loadUser: async () => user });

      const results = Promise.all([a(), b(), a()]);
      await new Promise((resolve) => setImmediate(resolve));
      release();
      await expect(results).resolves.toEqual(['access-2', 'access-2', 'access-2']);
      expect(callsTo(TOKEN_ENDPOINT)).toHaveLength(1);
    });

    it('signs the user out on invalid_grant and asks them to sign in again', async () => {
      const user = await signedInUser(tokens('access-1', 'refresh-1', 30));
      installFetch({
        [AS_METADATA]: () => json(metadataBody()),
        [TOKEN_ENDPOINT]: () => json({ error: 'invalid_grant', error_description: 'Refresh token expired' }, 400),
      });
      const getKey = createAccessTokenProvider({ userId: USER_ID, provider: PROVIDER, loadUser: async () => user });

      await expect(getKey()).rejects.toThrow('Sign in to Example Gateway again.');
      expect(user.removeAuthentication).toHaveBeenCalledWith('ai-provider:gateway');
      expect(readStoredSignIn(user, 'gateway')).toBeNull();
    });

    it('asks for a new sign-in when nothing is stored', async () => {
      installFetch({});
      const getKey = createAccessTokenProvider({ userId: USER_ID, provider: PROVIDER, loadUser: async () => makeUser() });
      await expect(getKey()).rejects.toThrow('Sign in to Example Gateway again.');
    });

    it('keeps the sign-in on other refresh errors', async () => {
      const user = await signedInUser(tokens('access-1', 'refresh-1', 30));
      installFetch({
        [AS_METADATA]: () => json(metadataBody()),
        [TOKEN_ENDPOINT]: () => json({ error: 'temporarily_unavailable' }, 503),
      });
      const getKey = createAccessTokenProvider({ userId: USER_ID, provider: PROVIDER, loadUser: async () => user });
      await expect(getKey()).rejects.toThrow(/Could not renew the sign-in to Example Gateway/);
      expect(readStoredSignIn(user, 'gateway')?.refreshToken).toBe('refresh-1');
    });
  });

  describe('sign out', () => {
    it('revokes the refresh token, removes the sign-in and clears the cache', async () => {
      const user = await signedInUser({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 });
      const { callsTo } = installFetch({
        [AS_METADATA]: () => json(metadataBody()),
        [REVOKE_ENDPOINT]: () => new Response(null, { status: 200 }),
        [TOKEN_ENDPOINT]: () => json({ error: 'invalid_grant' }, 400),
      });

      await expect(signOutDeviceSignIn({ userId: USER_ID, provider: PROVIDER, user })).resolves.toBe(true);
      const [revoke] = callsTo(REVOKE_ENDPOINT);
      expect(revoke.form.get('token')).toBe('refresh-1');
      expect(revoke.form.get('token_type_hint')).toBe('refresh_token');
      expect(revoke.form.get('client_id')).toBe('example-client-id');
      expect(user.authentications).toHaveLength(0);

      // The cached access token is gone too: a key source now has to refresh, and fails.
      const getKey = createAccessTokenProvider({ userId: USER_ID, provider: PROVIDER, loadUser: async () => user });
      await expect(getKey()).rejects.toThrow(/Sign in to Example Gateway again/);
    });

    /** A token endpoint that answers only once `release` is called. */
    const gatedTokens = (body: Record<string, unknown>) => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return {
        route: async () => {
          await gate;
          return json(body);
        },
        release: () => release(),
      };
    };
    const tick = () => new Promise((resolve) => setImmediate(resolve));

    it('does not put back a sign-in that a sign-out removed while a refresh was out', async () => {
      const user = await signedInUser({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 30 });
      const token = gatedTokens({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 });
      installFetch({
        [AS_METADATA]: () => json(metadataBody()),
        [TOKEN_ENDPOINT]: token.route,
        [REVOKE_ENDPOINT]: () => new Response(null, { status: 200 }),
      });
      const getKey = createAccessTokenProvider({ userId: USER_ID, provider: PROVIDER, loadUser: async () => user });

      const refreshing = getKey();
      await tick();
      await expect(signOutDeviceSignIn({ userId: USER_ID, provider: PROVIDER, user })).resolves.toBe(true);
      token.release();

      await expect(refreshing).rejects.toThrow('Sign in to Example Gateway again.');
      expect(readStoredSignIn(user, 'gateway')).toBeNull();
      expect(JSON.stringify(user.authentications)).not.toContain('ai-provider:gateway');
      // Nothing was cached either: the next request has to refresh, and cannot.
      installFetch({ [AS_METADATA]: () => json(metadataBody()) });
      await expect(getKey()).rejects.toThrow('Sign in to Example Gateway again.');
    });

    it('does not put back a sign-in removed elsewhere (another server instance) while a refresh was out', async () => {
      const user = await signedInUser({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 30 });
      const token = gatedTokens({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 });
      installFetch({ [AS_METADATA]: () => json(metadataBody()), [TOKEN_ENDPOINT]: token.route });
      const getKey = createAccessTokenProvider({ userId: USER_ID, provider: PROVIDER, loadUser: async () => user });

      const refreshing = getKey();
      await tick();
      // Removed in the database by another process: no in-process sign-out ran.
      user.authentications = [];
      token.release();

      await expect(refreshing).rejects.toThrow('Sign in to Example Gateway again.');
      expect(user.authentications).toHaveLength(0);
      expect(user.save).not.toHaveBeenCalled();
    });

    it('keeps a newer sign-in stored elsewhere while a refresh was out', async () => {
      // What another instance stored: a sign-in with a current access token.
      const newer = (await signedInUser({ access_token: 'access-9', refresh_token: 'refresh-9', expires_in: 3600 })).authentications;
      // This instance's view: an access token about to expire, so the next request refreshes.
      const user = await signedInUser({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 30 });
      const token = gatedTokens({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 });
      installFetch({ [AS_METADATA]: () => json(metadataBody()), [TOKEN_ENDPOINT]: token.route });
      const getKey = createAccessTokenProvider({ userId: USER_ID, provider: PROVIDER, loadUser: async () => user });

      const refreshing = getKey();
      await tick();
      user.authentications = newer;
      token.release();

      await expect(refreshing).resolves.toBe('access-9');
      expect(readStoredSignIn(user, 'gateway')).toMatchObject({ refreshToken: 'refresh-9', accessToken: 'access-9' });
    });

    it('does not store a device sign-in that a sign-out cancelled while the poll was out', async () => {
      const user = makeUser();
      const token = gatedTokens({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 });
      installFetch({
        [AS_METADATA]: () => json(metadataBody()),
        [DEVICE_ENDPOINT]: () => json({ device_code: 'dc-1', user_code: 'ABCD-EFGH', verification_uri: 'https://idp.example.com/activate', interval: 5, expires_in: 600 }),
        [TOKEN_ENDPOINT]: token.route,
      });
      await startDeviceSignIn({ userId: USER_ID, provider: PROVIDER });
      jest.setSystemTime(Date.now() + 5_000);

      const polling = pollDeviceSignIn({ userId: USER_ID, provider: PROVIDER, user });
      await tick();
      await expect(signOutDeviceSignIn({ userId: USER_ID, provider: PROVIDER, user })).resolves.toBe(true);
      token.release();

      await expect(polling).resolves.toMatchObject({ state: 'ERROR', message: expect.stringContaining('was cancelled') });
      expect(user.setAuthentication).not.toHaveBeenCalled();
      expect(user.authentications).toHaveLength(0);
      const getKey = createAccessTokenProvider({ userId: USER_ID, provider: PROVIDER, loadUser: async () => user });
      await expect(getKey()).rejects.toThrow('Sign in to Example Gateway again.');
    });

    it('still signs out when revocation fails', async () => {
      const user = await signedInUser({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 });
      installFetch({
        [AS_METADATA]: () => json(metadataBody()),
        [REVOKE_ENDPOINT]: () => {
          throw new TypeError('fetch failed');
        },
      });
      await expect(signOutDeviceSignIn({ userId: USER_ID, provider: PROVIDER, user })).resolves.toBe(true);
      expect(user.authentications).toHaveLength(0);
    });
  });

  it('decodes a JWT payload for display only', () => {
    expect(decodeJwtPayloadUnverified(jwt({ email: 'user@example.com' }))).toEqual({ email: 'user@example.com' });
    expect(decodeJwtPayloadUnverified('not-a-jwt')).toBeNull();
    expect(decodeJwtPayloadUnverified(undefined)).toBeNull();
  });
});
