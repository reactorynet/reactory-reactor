import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * `ToolConfigService` — the effective tool configuration and its override layers.
 *
 * Covers the review findings that had no tests:
 *  - T2: a tool and a macro that share a name (http, get, post, …) each keep
 *    their own database record; resetting one does not touch the other.
 *  - T4: a database read failure keeps the last known good overrides and marks
 *    the store degraded — it never silently drops kill switches.
 *  - T7: unknown role names in an override are refused.
 *  - T8: the store info never leaks the absolute server path.
 *  - T9: the YAML stat is behind a TTL, not executed on every read.
 *  - T10: an empty registry is logged rather than returning a silent [].
 */

// In-memory fake of the mongoose model. The mock factory defines the state and
// exposes it on the model itself so each test can reset it.
jest.mock('../../models/ToolConfiguration', () => {
  const state: { docs: any[]; failFind: boolean } = { docs: [], failFind: false };
  const model: any = {
    __state: state,
    find: jest.fn(() => ({
      lean: async () => {
        if (state.failFind) throw new Error('mongo down');
        return state.docs.map((doc) => ({ ...doc }));
      },
    })),
    findOneAndUpdate: jest.fn(async (filter: any, update: any) => {
      let doc = state.docs.find((d) => d.name === filter.name && d.kind === filter.kind);
      if (!doc) {
        doc = { name: filter.name, kind: filter.kind };
        state.docs.push(doc);
      }
      Object.assign(doc, update.$set || {});
      for (const key of Object.keys(update.$unset || {})) delete doc[key];
      return doc;
    }),
    deleteOne: jest.fn(async (filter: any) => {
      const index = state.docs.findIndex(
        (d) => d.name === filter.name && (filter.kind === undefined || d.kind === filter.kind),
      );
      if (index >= 0) state.docs.splice(index, 1);
      return { deletedCount: index >= 0 ? 1 : 0 };
    }),
    deleteMany: jest.fn(async () => {
      const count = state.docs.length;
      state.docs.length = 0;
      return { deletedCount: count };
    }),
  };
  return { __esModule: true, default: model };
});

import ToolConfigService from '../../services/reactor/ToolConfigService';
import ToolConfigurationModel from '../../models/ToolConfiguration';
import { ToolEnvironment, TOOL_ENVIRONMENT_ENV_KEY } from '../../ai/tool-environment';

const modelState = (ToolConfigurationModel as any).__state as { docs: any[]; failFind: boolean };

const shellTool = () => ({
  type: 'function' as const,
  roles: ['ADMIN'],
  category: 'system',
  function: { name: 'shell', description: 'original shell', parameters: {}, icon: 'orig' },
});

const shellMacro = () => ({
  name: 'shell',
  nameSpace: 'reactor-macros',
  version: '1.0.0',
  roles: ['ADMIN'],
  description: 'original macro',
  tools: [shellTool()],
});

const playwrightMacro = () => ({
  name: 'playwright',
  nameSpace: 'reactor-macros',
  version: '1.0.0',
  roles: ['DEVELOPER'],
  description: 'browser',
  tools: [{ type: 'function' as const, function: { name: 'playwright_click', parameters: {} } }],
});

const makeLoader = (tools = [shellTool()], macros: any[] = [shellMacro(), playwrightMacro()]) => {
  const toolMap = new Map<string, any>();
  const macroMap = new Map<string, any>();
  for (const tool of tools) toolMap.set(tool.function.name, tool);
  for (const macro of macros) macroMap.set(macro.name, macro);
  return {
    getRegisteredTools: () => toolMap,
    getRegisteredMacros: () => macroMap,
    populateRegistries: jest.fn(),
  };
};

let yamlPath = '';
let tempDir = '';
let service: ToolConfigService;
let loader: ReturnType<typeof makeLoader>;
let context: any;

const writeYaml = (content: string) => fs.writeFileSync(yamlPath, content, 'utf8');

const makeContext = (loaderLike: any, extras: Record<string, any> = {}) => ({
  log: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  modules: [] as any[],
  getService: jest.fn((id: string) => (id === 'reactor.PersonaLoaderService@1.0.0' ? loaderLike : undefined)),
  hasAnyRole: () => true,
  ...extras,
});

describe('ToolConfigService', () => {
  const originalPath = process.env.REACTOR_TOOL_CONFIG_PATH;
  const originalEnv = process.env[TOOL_ENVIRONMENT_ENV_KEY];

  beforeEach(() => {
    modelState.docs.length = 0;
    modelState.failFind = false;
    delete process.env[TOOL_ENVIRONMENT_ENV_KEY];
    // mkdtempSync creates a unique, private (0700) directory — a fixed name under
    // os.tmpdir() would be a predictable path another user could pre-create.
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reactor-tools-test-'));
    yamlPath = path.join(tempDir, 'tools.yaml');
    process.env.REACTOR_TOOL_CONFIG_PATH = yamlPath;
    loader = makeLoader();
    context = makeContext(loader);
    service = new ToolConfigService({} as any, context);
  });

  afterEach(() => {
    try { if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
    tempDir = '';
    if (originalPath === undefined) delete process.env.REACTOR_TOOL_CONFIG_PATH;
    else process.env.REACTOR_TOOL_CONFIG_PATH = originalPath;
    if (originalEnv === undefined) delete process.env[TOOL_ENVIRONMENT_ENV_KEY];
    else process.env[TOOL_ENVIRONMENT_ENV_KEY] = originalEnv;
  });

  describe('layer precedence', () => {
    it('merges file defaults → file entry → database (database wins)', async () => {
      writeYaml(`version: 1
defaults:
  category: default-cat
tools:
  shell:
    category: yaml-cat
    description: yaml shell
    environment: LOCAL
`);
      modelState.docs.push({ name: 'shell', kind: 'tool', category: 'db-cat' });

      await service.refresh();

      const override = service.getOverride('shell', 'tool');
      expect(override?.category).toBe('db-cat');
      expect(override?.description).toBe('yaml shell');
      // Access fields from the file filter the result rather than replace it.
      expect(override?.fileFilter?.environment).toBe(ToolEnvironment.LOCAL);
    });

    it('applies the effective override to a tool definition without mutating it', async () => {
      writeYaml(`version: 1
tools:
  shell:
    enabled: false
    roles: [SHELL-EXEC]
    description: overridden
`);
      await service.refresh();

      const original = shellTool();
      const effective = service.getEffectiveTool(original as any);

      expect(effective).not.toBe(original);
      expect(effective.enabled).toBe(false);
      expect((effective as any).fileFilter?.roles).toEqual(['SHELL-EXEC']);
      expect(effective.function.description).toBe('overridden');
      expect(original.function.description).toBe('original shell');
    });

    it('keeps tool and macro overrides distinct when they share a name', async () => {
      modelState.docs.push({ name: 'shell', kind: 'tool', enabled: false });
      modelState.docs.push({ name: 'shell', kind: 'macro', description: 'macro only' });

      await service.refresh();

      expect(service.getOverride('shell', 'tool')?.enabled).toBe(false);
      expect(service.getOverride('shell', 'macro')?.description).toBe('macro only');
      expect(service.getOverride('shell', 'macro')?.enabled).toBeUndefined();
    });
  });

  describe('getConfigurations', () => {
    it('lists tools and macros with effective values and source attribution', async () => {
      writeYaml(`version: 1
tools:
  shell:
    description: yaml description
`);
      modelState.docs.push({ name: 'playwright', kind: 'macro', enabled: false });

      await service.refresh();
      const views = await service.getConfigurations();

      const shellView = views.find((v) => v.name === 'shell' && v.kind === 'tool');
      expect(shellView).toBeDefined();
      expect(shellView?.description).toBe('yaml description');
      expect(shellView?.macro).toBe('shell');
      expect(shellView?.source).toBe('yaml');
      expect(shellView?.overriddenFields).toContain('description');

      const macroView = views.find((v) => v.name === 'playwright');
      expect(macroView?.kind).toBe('macro');
      expect(macroView?.enabled).toBe(false);
      expect(macroView?.source).toBe('database');

      const defaultView = views.find((v) => v.name === 'shell' && v.kind === 'macro');
      expect(defaultView?.source).toBe('default');
    });

    it('computes available from the environment and enabled', async () => {
      modelState.docs.push({ name: 'shell', kind: 'tool', environment: 'LOCAL' });
      process.env[TOOL_ENVIRONMENT_ENV_KEY] = 'CLOUD';

      await service.refresh();
      const views = await service.getConfigurations();
      const shellView = views.find((v) => v.name === 'shell' && v.kind === 'tool');

      expect(shellView?.environment).toBe(ToolEnvironment.LOCAL);
      expect(shellView?.defaultEnvironment).toBe(ToolEnvironment.BOTH);
      expect(shellView?.available).toBe(false);
    });

    it('warns when the registries are empty (loader not populated yet)', async () => {
      const emptyLoader = makeLoader([], []);
      context = makeContext(emptyLoader);
      service = new ToolConfigService({} as any, context);

      const views = await service.getConfigurations();
      expect(views).toEqual([]);
      expect(context.warn).toHaveBeenCalled();
    });
  });

  describe('updateConfiguration', () => {
    it('writes a database record, refreshes and repopulates the registries', async () => {
      await service.refresh();

      const view = await service.updateConfiguration({
        name: 'shell',
        kind: 'tool',
        input: { description: 'admin override', roles: ['SHELL-EXEC'] },
        updatedBy: 'admin-1',
      });

      expect(view.source).toBe('database');
      expect(view.description).toBe('admin override');
      expect(modelState.docs).toHaveLength(1);
      expect(modelState.docs[0]).toMatchObject({
        name: 'shell',
        kind: 'tool',
        description: 'admin override',
        roles: ['SHELL-EXEC'],
        updatedBy: 'admin-1',
      });
      expect(loader.populateRegistries).toHaveBeenCalled();
    });

    it('replaces the record for the same (name, kind) instead of duplicating', async () => {
      await service.refresh();
      await service.updateConfiguration({ name: 'shell', kind: 'tool', input: { enabled: false } });
      await service.updateConfiguration({ name: 'shell', kind: 'tool', input: { description: 'second' } });

      expect(modelState.docs).toHaveLength(1);
      expect(modelState.docs[0].description).toBe('second');
      // fields dropped from the new input are unset (not left stale) except enabled.
      expect(modelState.docs[0].enabled).toBeUndefined();
    });

    it('refuses a target that is not a registered tool or macro', async () => {
      await service.refresh();
      await expect(
        service.updateConfiguration({ name: 'not-a-tool', kind: 'tool', input: { enabled: false } }),
      ).rejects.toThrow(/not a registered tool or macro/);
    });

    it('refuses an update with no valid override fields', async () => {
      await service.refresh();
      await expect(
        service.updateConfiguration({ name: 'shell', kind: 'tool', input: {} as any }),
      ).rejects.toThrow(/No valid override fields/);
    });

    it('refuses unknown role names when a role catalogue is available', async () => {
      context = makeContext(loader, {
        modules: [{ id: 'reactory-reactor', nameSpace: 'reactor', name: 'reactor', version: '1.0.0', roles: ['SHELL-EXEC'] }],
      });
      context.getService = jest.fn((id: string) =>
        (id === 'reactor.PersonaLoaderService@1.0.0' ? loader : undefined));
      service = new ToolConfigService({} as any, context);
      await service.refresh();

      await expect(
        service.updateConfiguration({ name: 'shell', kind: 'tool', input: { roles: ['NOT_A_ROLE'] } }),
      ).rejects.toThrow(/Unknown role/);

      const accepted = await service.updateConfiguration({ name: 'shell', kind: 'tool', input: { roles: ['SHELL-EXEC'] } });
      expect(accepted.roles).toEqual(['SHELL-EXEC']);
    });
  });

  describe('reset', () => {
    it('removes only the requested (name, kind) record', async () => {
      modelState.docs.push({ name: 'shell', kind: 'tool', enabled: false });
      modelState.docs.push({ name: 'shell', kind: 'macro', enabled: false });
      await service.refresh();

      await service.resetConfiguration('shell', 'tool');

      expect(modelState.docs).toHaveLength(1);
      expect(modelState.docs[0].kind).toBe('macro');
      expect(service.getOverride('shell', 'tool')).toBeUndefined();
      expect(service.getOverride('shell', 'macro')?.enabled).toBe(false);
    });

    it('removes every record on resetAllConfigurations and returns the count', async () => {
      modelState.docs.push({ name: 'shell', kind: 'tool', enabled: false });
      modelState.docs.push({ name: 'shell', kind: 'macro', enabled: false });
      await service.refresh();

      const removed = await service.resetAllConfigurations();
      expect(removed).toBe(2);
      expect(modelState.docs).toHaveLength(0);
    });
  });

  describe('database failure (T4)', () => {
    it('keeps the last known good overrides when a read fails and marks the store degraded', async () => {
      modelState.docs.push({ name: 'shell', kind: 'tool', enabled: false });
      await service.refresh();
      expect(service.getOverride('shell', 'tool')?.enabled).toBe(false);

      modelState.failFind = true;
      await service.refresh();

      // kill switch still applies
      expect(service.getOverride('shell', 'tool')?.enabled).toBe(false);
      expect(service.getStoreInfo().databaseDegraded).toBe(true);
      expect(service.getStoreInfo().databaseDegradedReason).toBeTruthy();

      modelState.failFind = false;
      await service.refresh();
      expect(service.getStoreInfo().databaseDegraded).toBe(false);
    });
  });

  describe('store info (T8)', () => {
    it('never returns the absolute server path', async () => {
      process.env.REACTOR_TOOL_CONFIG_PATH = yamlPath;
      writeYaml('version: 1\n');
      await service.refresh();

      const info = service.getStoreInfo();
      expect(info.yamlPath).toBe(path.basename(yamlPath));
      expect(info.yamlPath).not.toContain(os.tmpdir());
    });
  });

  describe('YAML stat TTL (T9)', () => {
    it('does not re-read the file within the TTL window', async () => {
      writeYaml('version: 1\ntools:\n  shell:\n    description: first\n');
      await service.refresh();
      expect(service.getOverride('shell', 'tool')?.description).toBe('first');

      // The file changes, but read paths inside the TTL reuse the snapshot
      // instead of doing a synchronous stat per tool.
      writeYaml('version: 1\ntools:\n  shell:\n    description: second\n');
      expect(service.getOverride('shell', 'tool')?.description).toBe('first');
      expect(service.getEffectiveTool(shellTool() as any).function.description).toBe('first');

      // An explicit refresh (startup / admin save) picks the file up.
      await service.refresh();
      expect(service.getOverride('shell', 'tool')?.description).toBe('second');
    });
  });
});
