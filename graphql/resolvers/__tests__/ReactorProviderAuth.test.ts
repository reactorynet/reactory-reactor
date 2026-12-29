import ReactorProviderAuthResolver from '../ReactorProviderAuth';

describe('ReactorProviderAuthResolver sign-in mutations', () => {
  const challenge = {
    providerId: 'gateway',
    userCode: 'ABCD-EFGH',
    verificationUri: 'https://idp.example.com/activate',
    expiresAt: new Date('2026-12-01T10:10:00Z'),
    intervalSeconds: 5,
  };
  let service: Record<string, jest.Mock>;
  let context: Reactory.Server.IReactoryContext;
  let resolver: ReactorProviderAuthResolver;

  beforeEach(() => {
    service = {
      startProviderSignIn: jest.fn().mockResolvedValue(challenge),
      pollProviderSignIn: jest.fn().mockResolvedValue({ state: 'PENDING' }),
      signOutProvider: jest.fn().mockResolvedValue(true),
      removeProviderAuth: jest.fn().mockResolvedValue(true),
    };
    context = {
      user: { _id: 'user-1' },
      getService: jest.fn().mockReturnValue(service),
    } as unknown as Reactory.Server.IReactoryContext;
    resolver = new ReactorProviderAuthResolver();
  });

  it('starts a sign-in for the provider', async () => {
    await expect(resolver.ReactorStartProviderSignIn({}, { providerId: 'gateway' }, context)).resolves.toBe(challenge);
    expect(service.startProviderSignIn).toHaveBeenCalledWith('gateway');
  });

  it('polls a sign-in', async () => {
    await expect(resolver.ReactorPollProviderSignIn({}, { providerId: 'gateway' }, context)).resolves.toEqual({ state: 'PENDING' });
    expect(service.pollProviderSignIn).toHaveBeenCalledWith('gateway');
  });

  it('signs out', async () => {
    await expect(resolver.ReactorProviderSignOut({}, { providerId: 'gateway' }, context)).resolves.toBe(true);
    expect(service.signOutProvider).toHaveBeenCalledWith('gateway');
  });

  it('requires a signed-in Reactory user', async () => {
    const anonymous = { user: null, getService: jest.fn() } as unknown as Reactory.Server.IReactoryContext;
    await expect(resolver.ReactorStartProviderSignIn({}, { providerId: 'gateway' }, anonymous)).rejects.toThrow('Authentication required');
    await expect(resolver.ReactorPollProviderSignIn({}, { providerId: 'gateway' }, anonymous)).rejects.toThrow('Authentication required');
    await expect(resolver.ReactorProviderSignOut({}, { providerId: 'gateway' }, anonymous)).rejects.toThrow('Authentication required');
  });

  describe('app-wide keys and keys of one\'s own', () => {
    const { default: ReactorProviderService } = jest.requireActual('../../../services/reactor/ReactorProviderService');
    /** The real service behind the resolver, so that the role checks are part of the test. */
    const contextWith = (...roles: string[]) => {
      const context: any = {
        user: { _id: 'user-1', authentications: [] },
        partner: { auth_config: [{ provider: 'ai-provider:openai', enabled: true, properties: { organization: 'org-1' } }], save: jest.fn(async () => true) },
        hasRole: (role: string) => roles.includes(role),
        log: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(),
      };
      const provider = new ReactorProviderService({}, context);
      context.getService = jest.fn(() => provider);
      return context;
    };
    const args = { providerId: 'openai' };

    it('says who may keep their own key', async () => {
      const ask = (context: any) => resolver.ReactorCanStoreUserProviderKey({}, {}, context);
      await expect(ask({ user: null, getService: jest.fn() })).resolves.toBe(false);
      await expect(ask(contextWith('USER', 'ADMIN'))).resolves.toBe(false);
      await expect(ask(contextWith('AI_ALLOW_PROVIDER_USER_KEY'))).resolves.toBe(true);
    });

    it('shows and removes the app key only for an ADMIN', async () => {
      const anonymous: any = { user: null, getService: jest.fn() };
      await expect(resolver.ReactorAppProviderAuth({}, args, anonymous)).rejects.toThrow('Authentication required');
      await expect(resolver.ReactorRemoveAppProviderAuth({}, args, anonymous)).rejects.toThrow('Authentication required');
      expect(anonymous.getService).not.toHaveBeenCalled();

      const user = contextWith('USER', 'AI_ALLOW_PROVIDER_USER_KEY');
      await expect(resolver.ReactorAppProviderAuth({}, args, user)).rejects.toThrow(/ADMIN/);
      await expect(resolver.ReactorRemoveAppProviderAuth({}, args, user)).rejects.toThrow(/ADMIN/);
      expect(user.partner.auth_config).toHaveLength(1);

      const admin = contextWith('ADMIN');
      await expect(resolver.ReactorAppProviderAuth({}, args, admin)).resolves.toMatchObject({ provider: 'openai', isAppDefault: true });
      await expect(resolver.ReactorRemoveAppProviderAuth({}, args, admin)).resolves.toBe(true);
      expect(admin.partner.auth_config).toHaveLength(0);
    });
  });

  it('registers the three mutations', () => {
    const mutations = (resolver as unknown as { resolver: { Mutation: Record<string, unknown> } }).resolver.Mutation;
    expect(Object.keys(mutations)).toEqual(
      expect.arrayContaining(['ReactorStartProviderSignIn', 'ReactorPollProviderSignIn', 'ReactorProviderSignOut'])
    );
  });
});
