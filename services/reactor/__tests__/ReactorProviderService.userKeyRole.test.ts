import ReactorProviderService from '../ReactorProviderService';
import { normalizeCredentialEnvVars, credentialEnvVarList } from '../../../ai/providers/provider-auth';

/**
 * Who may keep their own provider key (AI_ALLOW_PROVIDER_USER_KEY), the app-wide key an
 * administrator sets, and the environment variable mapping.
 *
 * Key-like strings are built from parts so a secret scanner does not flag the fixtures.
 */
const KEY = (tail: string) => ['sk', 'fixture', tail].join('-');

const makeUser = () => {
  const user: any = {
    authentications: [] as any[],
    setAuthentication: jest.fn(async function (this: any, auth: any) {
      const existing = this.authentications.find((a: any) => a.provider === auth.provider);
      if (existing) existing.props = { ...existing.props, ...auth.props };
      else this.authentications.push({ ...auth });
      return true;
    }),
    removeAuthentication: jest.fn(async () => true),
    save: jest.fn(async function (this: any) { return this; }),
  };
  return user;
};

const makePartner = () => ({ auth_config: [] as any[], save: jest.fn(async () => true), markModified: jest.fn() });

const makeContext = (opts: { user?: any; partner?: any; hasRole?: (role: string) => boolean } = {}) =>
  ({
    user: opts.user ?? makeUser(),
    partner: opts.partner ?? makePartner(),
    hasRole: opts.hasRole ?? (() => false),
    error: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    getService: jest.fn(),
  }) as unknown as Reactory.Server.IReactoryContext;

const ADMIN = (role: string) => role === 'ADMIN';
const USER_KEY = (role: string) => role === 'AI_ALLOW_PROVIDER_USER_KEY';

describe('ReactorProviderService: user keys, app key and environment variables', () => {
  let originalKey: string | undefined;
  beforeAll(() => {
    originalKey = process.env.REACTORY_CREDENTIAL_KEY;
    process.env.REACTORY_CREDENTIAL_KEY = 'test-credential-key-0123456789-test';
  });
  afterAll(() => {
    if (originalKey === undefined) delete process.env.REACTORY_CREDENTIAL_KEY;
    else process.env.REACTORY_CREDENTIAL_KEY = originalKey;
  });

  describe('AI_ALLOW_PROVIDER_USER_KEY', () => {
    it('refuses to store a key on the account without the role, and names the role', async () => {
      const user = makeUser();
      const service = new ReactorProviderService({} as any, makeContext({ user }));

      expect(service.canStoreUserProviderKey()).toBe(false);
      await expect(
        service.saveProviderAuth({ providerId: 'openai', credentials: { apiKey: KEY('a1') } })
      ).rejects.toThrow(/AI_ALLOW_PROVIDER_USER_KEY/);
      expect(user.setAuthentication).not.toHaveBeenCalled();
    });

    it('does not let ADMIN alone stand in for the role', async () => {
      const service = new ReactorProviderService({} as any, makeContext({ hasRole: ADMIN }));
      expect(service.canStoreUserProviderKey()).toBe(false);
      await expect(
        service.saveProviderAuth({ providerId: 'openai', credentials: { apiKey: KEY('a2') } })
      ).rejects.toThrow(/AI_ALLOW_PROVIDER_USER_KEY/);
    });

    it('treats a hasRole that throws (the anonymous user) as no role', () => {
      const service = new ReactorProviderService({} as any, makeContext({ hasRole: () => { throw new Error('anon'); } }));
      expect(service.canStoreUserProviderKey()).toBe(false);
    });

    it('stores the key with the role', async () => {
      const user = makeUser();
      const service = new ReactorProviderService({} as any, makeContext({ user, hasRole: USER_KEY }));
      expect(service.canStoreUserProviderKey()).toBe(true);
      await service.saveProviderAuth({ providerId: 'openai', credentials: { apiKey: KEY('a3') } });
      expect((await service.resolveProviderCredentials('openai')).apiKey).toBe(KEY('a3'));
    });

    it('still resolves a key stored before the role was taken away', async () => {
      // The role limits storing a key, not using one: a key already on the account keeps
      // working until it is removed.
      const user = makeUser();
      await new ReactorProviderService({} as any, makeContext({ user, hasRole: USER_KEY })).saveProviderAuth({
        providerId: 'openai',
        credentials: { apiKey: KEY('a4') },
      });
      const withoutRole = new ReactorProviderService({} as any, makeContext({ user }));
      expect((await withoutRole.resolveProviderCredentials('openai')).apiKey).toBe(KEY('a4'));
    });
  });

  describe('app-wide key', () => {
    it('needs no AI_ALLOW_PROVIDER_USER_KEY and stores nothing on the admin account', async () => {
      const user = makeUser();
      const partner = makePartner();
      const service = new ReactorProviderService({} as any, makeContext({ user, partner, hasRole: ADMIN }));

      const status = await service.saveProviderAuth({
        providerId: 'openai',
        credentials: { apiKey: KEY('app1'), organization: 'org-app' },
        setAsAppDefault: true,
      });

      expect(user.setAuthentication).not.toHaveBeenCalled();
      expect(user.authentications).toHaveLength(0);
      expect(partner.auth_config).toHaveLength(1);
      expect(partner.auth_config[0].properties.apiKey).toMatch(/^enc:/);
      expect(status).toMatchObject({ configured: true, isAppDefault: true, source: 'app', storedSecretFields: ['apiKey'] });
      expect(status.fieldValues).toEqual({ organization: 'org-app' });
      expect(JSON.stringify(status)).not.toContain(KEY('app1'));

      // Someone without a key of their own now uses the app key.
      const someone = new ReactorProviderService({} as any, makeContext({ partner }));
      expect(await someone.resolveProviderCredentials('openai')).toMatchObject({ apiKey: KEY('app1'), source: 'app' });
    });

    it('keeps the stored app key when a later app save leaves it blank', async () => {
      const partner = makePartner();
      const service = new ReactorProviderService({} as any, makeContext({ partner, hasRole: ADMIN }));
      await service.saveProviderAuth({ providerId: 'openai', credentials: { apiKey: KEY('app2') }, setAsAppDefault: true });
      await service.saveProviderAuth({
        providerId: 'openai',
        credentials: { apiKey: '', organization: 'org-2' },
        setAsAppDefault: true,
      });

      const someone = new ReactorProviderService({} as any, makeContext({ partner }));
      expect(await someone.resolveProviderCredentials('openai')).toMatchObject({ apiKey: KEY('app2'), organization: 'org-2' });
    });

    it('refuses a non-admin before anything is stored', async () => {
      const user = makeUser();
      const partner = makePartner();
      const service = new ReactorProviderService({} as any, makeContext({ user, partner, hasRole: USER_KEY }));
      await expect(
        service.saveProviderAuth({ providerId: 'openai', credentials: { apiKey: KEY('app3') }, setAsAppDefault: true })
      ).rejects.toThrow(/ADMIN/);
      expect(user.setAuthentication).not.toHaveBeenCalled();
      expect(partner.save).not.toHaveBeenCalled();
    });

    it('reports the app key status to admins only, and removes it', async () => {
      const partner = makePartner();
      const service = new ReactorProviderService({} as any, makeContext({ partner, hasRole: ADMIN }));
      expect(await service.getAppProviderAuth('openai')).toMatchObject({ configured: false, storedSecretFields: [] });

      await service.saveProviderAuth({ providerId: 'openai', credentials: { apiKey: KEY('app4-7890') }, setAsAppDefault: true });
      const status = await service.getAppProviderAuth('openai');
      expect(status).toMatchObject({ configured: true, isAppDefault: true, storedSecretFields: ['apiKey'] });
      expect(status.maskedKeyHint).toMatch(/7890$/);
      expect(JSON.stringify(status)).not.toContain(KEY('app4-7890'));

      const someone = new ReactorProviderService({} as any, makeContext({ partner }));
      await expect(someone.getAppProviderAuth('openai')).rejects.toThrow(/ADMIN/);
      await expect(someone.removeAppProviderAuth('openai')).rejects.toThrow(/ADMIN/);

      expect(await service.removeAppProviderAuth('openai')).toBe(true);
      expect(partner.auth_config).toHaveLength(0);
      expect(await service.removeAppProviderAuth('openai')).toBe(false);
    });
  });

  describe('credential environment variables', () => {
    it('accepts the GraphQL list and the stored object, and drops blank rows', () => {
      expect(
        normalizeCredentialEnvVars([
          { field: 'apiKey', envVar: 'WERNER_AI_KEY' },
          { field: ' endpoint ', envVar: ' WERNER_AI_URL ' },
          { field: '', envVar: '' },
        ])
      ).toEqual({ apiKey: 'WERNER_AI_KEY', endpoint: 'WERNER_AI_URL' });
      expect(normalizeCredentialEnvVars({ apiKey: 'OPENAI_API_KEY' })).toEqual({ apiKey: 'OPENAI_API_KEY' });
      expect(normalizeCredentialEnvVars(undefined)).toEqual({});
      expect(normalizeCredentialEnvVars([])).toEqual({});
    });

    it('rejects a value pasted where a variable name belongs, and names the field', () => {
      expect(() => normalizeCredentialEnvVars([{ field: 'apiKey', envVar: KEY('pasted') }])).toThrow(
        /apiKey must be a variable name/
      );
      expect(() => normalizeCredentialEnvVars([{ field: 'apiKey', envVar: '1ABC' }])).toThrow(/variable name/);
    });

    it('rejects a bad field name and a field mapped twice', () => {
      expect(() => normalizeCredentialEnvVars([{ field: 'api key', envVar: 'X' }])).toThrow(/credential field name/);
      expect(() =>
        normalizeCredentialEnvVars([
          { field: 'apiKey', envVar: 'A' },
          { field: 'apiKey', envVar: 'B' },
        ])
      ).toThrow(/more than one/);
    });

    it('lists the stored mapping for GraphQL', () => {
      expect(credentialEnvVarList({ apiKey: 'OPENAI_API_KEY' })).toEqual([{ field: 'apiKey', envVar: 'OPENAI_API_KEY' }]);
      expect(credentialEnvVarList(null)).toEqual([]);
    });

    it('stores the mapping on update and resolves the key from that variable', async () => {
      const service = new ReactorProviderService({} as any, makeContext({ hasRole: ADMIN }));
      const saved = process.env.TEST_WERNER_AI_KEY;
      process.env.TEST_WERNER_AI_KEY = KEY('env1');
      try {
        await service.updateProvider('openai', { credentialEnvVars: [{ field: 'apiKey', envVar: 'TEST_WERNER_AI_KEY' }] });
        expect((await service.getProvider('openai'))?.credentialEnvVars).toEqual({ apiKey: 'TEST_WERNER_AI_KEY' });
        expect(await service.resolveProviderCredentials('openai')).toMatchObject({
          apiKey: KEY('env1'),
          source: 'environment',
        });
      } finally {
        if (saved === undefined) delete process.env.TEST_WERNER_AI_KEY;
        else process.env.TEST_WERNER_AI_KEY = saved;
      }
    });
  });
});
