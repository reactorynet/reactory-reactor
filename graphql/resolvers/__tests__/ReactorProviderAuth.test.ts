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

  it('registers the three mutations', () => {
    const mutations = (resolver as unknown as { resolver: { Mutation: Record<string, unknown> } }).resolver.Mutation;
    expect(Object.keys(mutations)).toEqual(
      expect.arrayContaining(['ReactorStartProviderSignIn', 'ReactorPollProviderSignIn', 'ReactorProviderSignOut'])
    );
  });
});
