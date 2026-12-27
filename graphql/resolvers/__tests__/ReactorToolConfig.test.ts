import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import ReactorToolConfigResolver from '../ReactorToolConfig';
import { getRuntimeEnvironment } from '../../../ai/tool-environment';

/**
 * `ReactorToolConfig` — permission matrix of the tool configuration surface.
 *
 * Reads are signed-in only; every mutation is ADMIN/SUPERADMIN only. Each
 * operation delegates to `reactor.ToolConfigService@1.0.0`.
 */

const TOOL_CONFIG_SERVICE_ID = 'reactor.ToolConfigService@1.0.0';

const emptyView = (name = 'shell', kind = 'tool') => ({
  name,
  kind,
  defaultEnvironment: 'BOTH',
  environment: 'BOTH',
  defaultRoles: [] as string[],
  roles: [] as string[],
  defaultEnabled: true,
  enabled: true,
  available: true,
  overriddenFields: [] as string[],
  source: 'default',
  override: {},
});

const makeService = () => ({
  getConfigurations: jest.fn(async () => [emptyView('shell', 'tool'), emptyView('shell', 'macro')]),
  getConfiguration: jest.fn(async (name: string, kind?: string) => emptyView(name, kind || 'tool')),
  updateConfiguration: jest.fn(async (args: any) => ({ ...emptyView(args.name, args.kind), source: 'database' })),
  resetConfiguration: jest.fn(async (name: string, kind?: string) => emptyView(name, kind || 'tool')),
  resetAllConfigurations: jest.fn(async () => 2),
  getStoreInfo: jest.fn(() => ({
    yamlPath: '~/.reactor/tools.yaml',
    yamlExists: false,
    databaseCollection: 'reactor_tool_configurations',
    databaseCount: 0,
    databaseDegraded: false,
    runtimeEnvironment: getRuntimeEnvironment(),
    warnings: [],
  })),
});

let service: ReturnType<typeof makeService>;

const makeContext = (user: any = null, serviceLike: any = service) => ({
  user,
  hasRole: (role: string): boolean => (user?.roles || []).includes(role),
  hasAnyRole: (roles: string[]): boolean => roles.some((role) => (user?.roles || []).includes(role)),
  getService: jest.fn((id: string) => (id === TOOL_CONFIG_SERVICE_ID ? serviceLike : undefined)),
}) as any;

const ADMIN = { _id: 'user-1', email: 'admin@example.com', roles: ['ADMIN'] };
const USER = { _id: 'user-2', email: 'user@example.com', roles: ['USER'] };
const ANON = { anon: true, id: -1 };

const resolverRoot = (): any => (ReactorToolConfigResolver as any).prototype.resolver;
const query = (name: string): any => resolverRoot().Query[name];
const mutation = (name: string): any => resolverRoot().Mutation[name];

describe('ReactorToolConfig resolver', () => {
  beforeEach(() => {
    service = makeService();
  });

  describe('queries', () => {
    it('lists tools and macros for a signed-in user', async () => {
      const result = await query('ReactorTools')({}, {}, makeContext(USER));
      expect(result).toHaveLength(2);
      expect(service.getConfigurations).toHaveBeenCalled();
    });

    it('filters by search and by environment', async () => {
      service.getConfigurations.mockResolvedValue([
        { ...emptyView('shell', 'tool'), description: 'Host shell', environment: 'LOCAL' },
        { ...emptyView('get', 'tool'), description: 'HTTP GET', environment: 'BOTH' },
      ] as any);

      const bySearch = await query('ReactorTools')({}, { search: 'shell' }, makeContext(USER));
      expect(bySearch.map((v: any) => v.name)).toEqual(['shell']);

      const byEnvironment = await query('ReactorTools')({}, { environment: 'LOCAL' }, makeContext(USER));
      expect(byEnvironment.map((v: any) => v.name)).toEqual(['shell']);
    });

    it('rejects anonymous callers on ReactorTools', async () => {
      await expect(query('ReactorTools')({}, {}, makeContext(ANON))).rejects.toThrow(/Authentication required/);
    });

    it('rejects anonymous callers on ReactorToolConfiguration', async () => {
      await expect(query('ReactorToolConfiguration')({}, { name: 'shell' }, makeContext(ANON))).rejects.toThrow(/Authentication required/);
    });

    it('rejects anonymous callers on ReactorToolConfigInfo', async () => {
      await expect(query('ReactorToolConfigInfo')({}, {}, makeContext(ANON))).rejects.toThrow(/Authentication required/);
    });

    it('rejects anonymous callers on ReactorToolRuntimeEnvironment', async () => {
      await expect(query('ReactorToolRuntimeEnvironment')({}, {}, makeContext(ANON))).rejects.toThrow(/Authentication required/);
    });

    it('returns one configuration and rejects an unknown kind', async () => {
      const view = await query('ReactorToolConfiguration')({}, { name: 'shell', kind: 'macro' }, makeContext(USER));
      expect(view.kind).toBe('macro');
      expect(service.getConfiguration).toHaveBeenCalledWith('shell', 'macro');

      await expect(
        query('ReactorToolConfiguration')({}, { name: 'shell', kind: 'bogus' }, makeContext(USER)),
      ).rejects.toThrow(/Unknown tool configuration kind/);
    });

    it('returns the runtime environment and store info for a signed-in user', async () => {
      const env = await query('ReactorToolRuntimeEnvironment')({}, {}, makeContext(USER));
      expect(env).toBe(getRuntimeEnvironment());

      const info = await query('ReactorToolConfigInfo')({}, {}, makeContext(USER));
      expect(info.databaseCollection).toBe('reactor_tool_configurations');
    });
  });

  describe('mutations', () => {
    it('refuses anonymous and non-admin callers', async () => {
      const args = { name: 'shell', input: { enabled: false } };
      await expect(mutation('ReactorUpdateToolConfiguration')({}, args, makeContext(ANON))).rejects.toThrow(/Authentication required/);
      await expect(mutation('ReactorUpdateToolConfiguration')({}, args, makeContext(USER))).rejects.toThrow(/needs the ADMIN role/);
      await expect(mutation('ReactorResetToolConfiguration')({}, { name: 'shell' }, makeContext(USER))).rejects.toThrow(/needs the ADMIN role/);
      await expect(mutation('ReactorResetAllToolConfigurations')({}, {}, makeContext(USER))).rejects.toThrow(/needs the ADMIN role/);
      expect(service.updateConfiguration).not.toHaveBeenCalled();
      expect(service.resetConfiguration).not.toHaveBeenCalled();
      expect(service.resetAllConfigurations).not.toHaveBeenCalled();
    });

    it('lets an ADMIN update a tool configuration and passes the caller id', async () => {
      const view = await mutation('ReactorUpdateToolConfiguration')(
        {},
        { name: 'shell', input: { enabled: false } },
        makeContext(ADMIN),
      );

      expect(view.source).toBe('database');
      expect(service.updateConfiguration).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'shell',
          kind: 'tool',
          input: { enabled: false },
          updatedBy: ADMIN._id,
        }),
      );
    });

    it('lets an ADMIN update a macro configuration', async () => {
      await mutation('ReactorUpdateToolConfiguration')(
        {},
        { name: 'playwright', kind: 'macro', input: { enabled: false } },
        makeContext(ADMIN),
      );
      expect(service.updateConfiguration).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'playwright', kind: 'macro' }),
      );
    });

    it('lets an ADMIN reset one configuration and all configurations', async () => {
      await mutation('ReactorResetToolConfiguration')({}, { name: 'shell', kind: 'tool' }, makeContext(ADMIN));
      expect(service.resetConfiguration).toHaveBeenCalledWith('shell', 'tool');

      const removed = await mutation('ReactorResetAllToolConfigurations')({}, {}, makeContext(ADMIN));
      expect(removed).toBe(2);
      expect(service.resetAllConfigurations).toHaveBeenCalled();
    });

    it('throws when the tool configuration service is unavailable', async () => {
      const context: any = {
        user: ADMIN,
        hasRole: () => true,
        hasAnyRole: () => true,
        getService: () => undefined,
      };
      await expect(
        query('ReactorTools')({}, {}, context),
      ).rejects.toThrow(/ToolConfigService is not available/);
    });
  });
});
