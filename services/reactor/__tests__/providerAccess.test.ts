import {
  accessRolesOf,
  denyModel,
  denyProvider,
  isProviderAccessError,
  normalizeAccessRoles,
  ProviderAccessError,
  requiredRoles,
  usableProviders,
} from '../providerAccess';

/**
 * Who may use which provider and model: an administrator sets `GOOGLE_GEMINI` on a provider
 * and `GOOGLE_GEMINI_NEON` on one of its models, or turns either off.
 */
const as = (...roles: string[]): any => ({ user: { _id: 'u1', roles }, hasRole: (role: string) => roles.includes(role) });

const provider = (overrides: Record<string, unknown> = {}): any => ({
  id: 'google',
  name: 'Google Gemini',
  isEnabled: true,
  roles: ['GOOGLE_GEMINI'],
  defaultModel: 'gemini-neon',
  models: [
    { id: 'gemini-neon', name: 'Gemini Neon', isEnabled: true, roles: ['GOOGLE_GEMINI_NEON'] },
    { id: 'gemini-flash', name: 'Gemini Flash', isEnabled: true, roles: [] },
    { id: 'gemini-old', name: 'Gemini Old', isEnabled: false, roles: [] },
  ],
  ...overrides,
});

const open = provider({ roles: ['USER'], models: [{ id: 'gemini-flash', name: 'Gemini Flash' }], defaultModel: 'gemini-flash' });

describe('role names', () => {
  it('treats USER as no limit, alone or beside a role that limits', () => {
    expect(requiredRoles({ roles: ['USER'] })).toEqual([]);
    expect(requiredRoles({ roles: [] })).toEqual([]);
    expect(requiredRoles(undefined)).toEqual([]);
    // Adding a role in the form leaves the default USER beside it. That must still limit.
    expect(requiredRoles({ roles: ['USER', 'GOOGLE_GEMINI'] })).toEqual(['GOOGLE_GEMINI']);
  });

  it('cleans what an administrator types', () => {
    expect(normalizeAccessRoles([' google gemini ', 'GOOGLE-GEMINI', 'USER'])).toEqual(['GOOGLE_GEMINI']);
    expect(normalizeAccessRoles(['user'])).toEqual(['USER']);
    expect(normalizeAccessRoles(undefined)).toEqual([]);
  });

  it('refuses what cannot be a role, rather than store a limit nobody can meet', () => {
    expect(() => normalizeAccessRoles(['GOOGLE GEMINI!'])).toThrow(/is not a role name/);
    expect(() => normalizeAccessRoles(['1ST'])).toThrow(/is not a role name/);
    expect(() => normalizeAccessRoles('GOOGLE_GEMINI')).toThrow(/list of role names/);
  });
});

describe('providers', () => {
  it('is open to everyone without a limit', () => {
    expect(denyProvider(as(), open)).toBeNull();
    expect(denyProvider({ user: null }, open)).toBeNull();
  });

  it('is for holders of the role only, with no exception for administrators', () => {
    expect(denyProvider(as('USER', 'GOOGLE_GEMINI'), provider())).toBeNull();
    for (const context of [as('USER'), as('USER', 'ADMIN'), as('USER', 'GOOGLE_GEMINI_NEON'), { user: null }]) {
      expect(denyProvider(context, provider())).toMatchObject({ reason: 'PROVIDER_ROLE', requiredRoles: ['GOOGLE_GEMINI'] });
    }
  });

  it('needs any one of several roles', () => {
    const shared = provider({ roles: ['GOOGLE_GEMINI', 'AI_ALL'] });
    expect(denyProvider(as('AI_ALL'), shared)).toBeNull();
    expect(denyProvider(as('OTHER'), shared)).not.toBeNull();
  });

  it('is off for everyone when disabled, including the role holders, administrators and the server', () => {
    const off = provider({ isEnabled: false });
    for (const context of [as('GOOGLE_GEMINI'), as('ADMIN'), as('SYSTEM')]) {
      expect(denyProvider(context, off)).toMatchObject({ reason: 'PROVIDER_DISABLED' });
    }
  });

  it("lets the server's own background identity past a role limit", () => {
    expect(denyProvider(as('SYSTEM'), provider())).toBeNull();
  });

  it('refuses a provider that is not registered', () => {
    expect(denyProvider(as('ADMIN'), undefined, 'openai2')).toMatchObject({ reason: 'PROVIDER_UNKNOWN', providerId: 'openai2' });
  });

  it('survives the anonymous user, whose hasRole throws', () => {
    const anonymous = { user: { id: 'anon', _id: null }, hasRole: () => { throw new Error('Function not implemented.'); } };
    expect(denyProvider(anonymous, provider())).toMatchObject({ reason: 'PROVIDER_ROLE' });
  });

  it('does not tell the user which role they lack', () => {
    expect(denyProvider(as('USER'), provider())?.message).toBe(
      'You do not have access to Google Gemini. Choose another model, or ask an administrator for access.',
    );
  });
});

describe('models', () => {
  it("needs the model's role on top of the provider's", () => {
    expect(denyModel(as('GOOGLE_GEMINI', 'GOOGLE_GEMINI_NEON'), provider(), 'gemini-neon')).toBeNull();
    expect(denyModel(as('GOOGLE_GEMINI'), provider(), 'gemini-neon')).toMatchObject({ reason: 'MODEL_ROLE' });
    expect(denyModel(as('GOOGLE_GEMINI_NEON'), provider(), 'gemini-neon')).toMatchObject({ reason: 'PROVIDER_ROLE' });
    expect(denyModel(as('GOOGLE_GEMINI'), provider(), 'gemini-flash')).toBeNull();
  });

  it('is off for everyone when disabled', () => {
    expect(denyModel(as('GOOGLE_GEMINI', 'ADMIN'), provider(), 'gemini-old')).toMatchObject({ reason: 'MODEL_DISABLED' });
  });

  it('refuses a name the registry does not list once a model is restricted: it could be an alias', () => {
    expect(denyModel(as('GOOGLE_GEMINI'), provider(), 'gemini-neon-latest')).toMatchObject({ reason: 'MODEL_UNKNOWN' });
    expect(denyModel(as('GOOGLE_GEMINI'), provider(), undefined)).toMatchObject({ reason: 'MODEL_UNKNOWN' });
    // Nothing is restricted here, so there is nothing to get around.
    expect(denyModel(as('USER'), open, 'gemini-neon-latest')).toBeNull();
    expect(denyModel(as('USER'), open, undefined)).toBeNull();
  });
});

describe('what a user is offered', () => {
  it('leaves out what they may not use, without changing the shared registry', () => {
    const registry = [provider(), open];
    const before = JSON.stringify(registry);
    const [google] = usableProviders(as('GOOGLE_GEMINI'), registry);
    expect(google.models.map((model) => model.id)).toEqual(['gemini-flash']);
    // The default was the limited model; they are offered one they can use.
    expect(google.defaultModel).toBe('gemini-flash');
    expect(usableProviders(as('USER'), registry)).toHaveLength(1);
    expect(JSON.stringify(registry)).toBe(before);
  });

  it('leaves out a provider whose every model is out of reach, and keeps one that has none', () => {
    const neonOnly = provider({ models: [provider().models[0]] });
    expect(usableProviders(as('GOOGLE_GEMINI'), [neonOnly])).toEqual([]);
    expect(usableProviders(as('GOOGLE_GEMINI'), [provider({ models: [] })])).toHaveLength(1);
  });

  it('lists every role that limits something', () => {
    expect(accessRolesOf([provider(), open])).toEqual(['GOOGLE_GEMINI', 'GOOGLE_GEMINI_NEON']);
  });
});

describe('ProviderAccessError', () => {
  it('is recognised by code and carries no role', () => {
    const error = new ProviderAccessError(denyProvider(as('USER'), provider())!);
    expect(isProviderAccessError(error)).toBe(true);
    expect(isProviderAccessError(new Error('You do not have access'))).toBe(false);
    expect((error as any).meta).toEqual({ providerAccess: { reason: 'PROVIDER_ROLE', providerId: 'google', modelId: null } });
    expect(JSON.stringify((error as any).meta)).not.toContain('GOOGLE_GEMINI');
  });
});
