import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';

import PersonaLoaderService from '../../ai/persona/loader/persona-loader';
import ReactorMacroService from '../../services/reactor/providers/ReactorMacroService';
import ReactorChatResolver from '../../graphql/resolvers/ReactorChat';
import { TOOL_ENVIRONMENT_ENV_KEY, ToolEnvironment } from '../../ai/tool-environment';

/**
 * Enforcement points of the tool policy, beyond the pure `sessionToolPolicy`
 * functions:
 *
 *  - `PersonaLoaderService.resolveTools` / `resolveMacros` drop a tool that is
 *    disabled or not available in this environment (overrides applied).
 *  - `ReactorMacroService.listMacros` / `getMacro` honour role, environment and
 *    enabled; `executeTool` — the MCP `tools/call` and provider-loop path —
 *    refuses a role-gated tool for an under-privileged caller (T5).
 *  - the GraphQL `ReactorChatState.tools` / `.macros` projectors apply the same
 *    policy so the UI matches the model's view.
 */

const tool = (name: string, extra: Record<string, any> = {}) => ({
  type: 'function' as const,
  function: { name, description: `tool ${name}`, parameters: {} },
  ...extra,
});

const macro = (name: string, tools: any[], extra: Record<string, any> = {}) => ({
  name,
  nameSpace: 'reactor-macros',
  version: '1.0.0',
  component: async () => ({ ok: true }),
  tools,
  ...extra,
});

/** Fake ToolConfigService applying per-name overrides (as the real one would). */
const makeToolConfig = (overrides: { tools?: Record<string, any>; macros?: Record<string, any> } = {}) => ({
  getEffectiveTool: (subject: any) => {
    const override = overrides.tools?.[subject?.function?.name];
    if (!override) return subject;
    return { ...subject, ...override, function: { ...subject.function } };
  },
  getEffectiveMacro: (subject: any) => {
    const override = overrides.macros?.[subject?.name];
    return override ? { ...subject, ...override } : subject;
  },
});

const baseMacros = () => [
  macro('file', [tool('readFile'), tool('writeFile')]),
  macro('shell', [tool('shell')]),
  macro('bus', [tool('busSend')]),
];

describe('PersonaLoaderService — configuration and environment filter', () => {
  const originalEnv = process.env[TOOL_ENVIRONMENT_ENV_KEY];

  const makeLoader = (overrides: any, macros = baseMacros()) => {
    const toolConfig = makeToolConfig(overrides);
    const context: any = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      colors: { green: (value: string) => value },
      getService: jest.fn((id: string) =>
        (id === 'reactor.ToolConfigService@1.0.0' ? toolConfig : undefined)),
    };
    const loader = new PersonaLoaderService({} as any, context);
    loader.setMacroService({ listAllMacros: () => macros } as any);
    loader.populateRegistries();
    return { loader, context };
  };

  beforeEach(() => {
    delete process.env[TOOL_ENVIRONMENT_ENV_KEY];
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env[TOOL_ENVIRONMENT_ENV_KEY];
    else process.env[TOOL_ENVIRONMENT_ENV_KEY] = originalEnv;
  });

  it('drops a tool that is disabled by an override', () => {
    const { loader } = makeLoader({ tools: { shell: { enabled: false } } });

    const names = loader.resolveTools({ includes: ['readFile', 'shell'] }).map((t: any) => t.function.name);
    expect(names).toEqual(['readFile']);
  });

  it('drops a LOCAL tool on a CLOUD runtime and keeps it on a LOCAL runtime', () => {
    process.env[TOOL_ENVIRONMENT_ENV_KEY] = 'CLOUD';
    const { loader } = makeLoader({ tools: { shell: { environment: ToolEnvironment.LOCAL } } });
    expect(loader.resolveTools({ includes: ['readFile', 'shell'] }).map((t: any) => t.function.name))
      .toEqual(['readFile']);

    process.env[TOOL_ENVIRONMENT_ENV_KEY] = 'LOCAL';
    expect(loader.resolveTools({ includes: ['readFile', 'shell'] }).map((t: any) => t.function.name))
      .toEqual(['readFile', 'shell']);
  });

  it('inherits the macro environment for a tool that declares none', () => {
    process.env[TOOL_ENVIRONMENT_ENV_KEY] = 'CLOUD';
    const { loader } = makeLoader({ macros: { bus: { environment: ToolEnvironment.LOCAL } } });

    const names = loader.resolveTools({ includes: ['readFile', 'busSend'] }).map((t: any) => t.function.name);
    expect(names).toEqual(['readFile']);
  });

  it('drops a macro whose environment does not match, and keeps the rest', () => {
    process.env[TOOL_ENVIRONMENT_ENV_KEY] = 'CLOUD';
    const { loader } = makeLoader({ macros: { bus: { environment: ToolEnvironment.LOCAL } } });

    const names = loader.resolveMacros({ includes: ['readFile', 'busSend'] }).map((m: any) => m.name);
    expect(names).toContain('file');
    expect(names).not.toContain('bus');
  });
});

describe('ReactorMacroService — list / get / execute enforcement', () => {
  const makeService = (userRoles: string[], overrides: any = {}) => {
    const toolConfig = makeToolConfig(overrides);
    const context: any = {
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      modules: [],
      hasAnyRole: (roles: string[]) => roles.some((role) => userRoles.includes(role)),
      getService: jest.fn((id: string) =>
        (id === 'reactor.ToolConfigService@1.0.0' ? toolConfig : undefined)),
    };
    const service = new ReactorMacroService({} as any, context);
    service.addMacro(macro('secure', [tool('secure_tool', { roles: ['ADMIN'] })], { roles: ['ADMIN'] }) as any);
    service.addMacro(macro('open', [tool('open_tool')], { roles: ['USER'] }) as any);
    service.addMacro(macro('unlocked', [tool('unlocked_tool')]) as any);
    return { service, context };
  };

  it('a macro that declares no roles is neither listed nor run, for anyone', async () => {
    const { service } = makeService(['USER', 'ADMIN']);
    expect(service.listMacros().some((m: any) => m.name === 'unlocked')).toBe(false);
    expect(service.getMacro('unlocked')).toBeUndefined();
    await expect(service.executeTool('unlocked_tool', {}, { context: { hasAnyRole: () => true } } as any))
      .rejects.toThrow(/declares no roles/);
  });

  it('listMacros omits a role-gated macro for a caller without the role', () => {
    const { service } = makeService(['USER']);
    expect(service.listMacros().some((m: any) => m.name === 'secure')).toBe(false);
    expect(service.listMacros().some((m: any) => m.name === 'open')).toBe(true);
  });

  it('listMacros omits a disabled macro from an override', () => {
    const { service } = makeService(['ADMIN'], { macros: { open: { enabled: false } } });
    expect(service.listMacros().some((m: any) => m.name === 'open')).toBe(false);
  });

  it('getMacro refuses a disabled macro', () => {
    const { service } = makeService(['ADMIN'], { macros: { open: { enabled: false } } });
    expect(service.getMacro('open')).toBeUndefined();
  });

  it('getMacro enforces the macro roles', () => {
    const { service: denied } = makeService(['USER']);
    expect(denied.getMacro('secure')).toBeUndefined();
    const { service: allowed } = makeService(['ADMIN']);
    expect(typeof allowed.getMacro('secure')).toBe('function');
  });

  describe('executeTool (T5 — MCP tools/call and provider loops)', () => {
    const chatState = (hasRole: boolean) => ({
      id: 'session-1',
      vars: {},
      context: {
        hasAnyRole: () => hasRole,
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
    }) as any;

    it('refuses a role-gated tool when the caller does not hold the role', async () => {
      const { service } = makeService(['ADMIN']);

      await expect(service.executeTool('secure_tool', {}, chatState(false)))
        .rejects.toThrow(/does not have permission/);
    });

    it('allows the same tool when the caller holds the role', async () => {
      const { service } = makeService(['ADMIN']);
      const result = await service.executeTool('secure_tool', {}, chatState(true));
      expect(result).toBeTruthy();
    });

    it('refuses a disabled tool', async () => {
      const { service } = makeService(['ADMIN'], { tools: { open_tool: { enabled: false } } });
      await expect(service.executeTool('open_tool', {}, chatState(true))).rejects.toThrow(/disabled/);
    });

    it('refuses a tool that is not available in this environment', async () => {
      const originalEnv = process.env[TOOL_ENVIRONMENT_ENV_KEY];
      process.env[TOOL_ENVIRONMENT_ENV_KEY] = 'CLOUD';
      try {
        const { service } = makeService(['ADMIN'], { tools: { open_tool: { environment: ToolEnvironment.LOCAL } } });
        await expect(service.executeTool('open_tool', {}, chatState(true))).rejects.toThrow(/only available/);
      } finally {
        if (originalEnv === undefined) delete process.env[TOOL_ENVIRONMENT_ENV_KEY];
        else process.env[TOOL_ENVIRONMENT_ENV_KEY] = originalEnv;
      }
    });
  });
});

describe('ReactorChat state projectors', () => {
  const root = (): any => (ReactorChatResolver as any).prototype.resolver;
  const toolsProjector = (): any => root().ReactorChatState.tools;
  const macrosProjector = (): any => root().ReactorChatState.macros;

  const context = (roles: string[]) => ({
    hasAnyRole: (required: string[]) => required.some((role) => roles.includes(role)),
  }) as any;

  it('drops a role-gated tool from the projected tool list', async () => {
    const chatState: any = {
      tools: [tool('open_tool'), tool('admin_tool', { roles: ['ADMIN'] })],
      macros: [],
    };

    const asUser = await toolsProjector()(chatState, {}, context(['USER']));
    expect(asUser.map((t: any) => t.function.name)).toEqual(['open_tool']);

    const asAdmin = await toolsProjector()(chatState, {}, context(['ADMIN']));
    expect(asAdmin.map((t: any) => t.function.name)).toEqual(['open_tool', 'admin_tool']);
  });

  it('drops a role-gated macro from the projected macro list', async () => {
    const chatState: any = {
      tools: [],
      macros: [macro('open', []), macro('secure', [], { roles: ['ADMIN'] })],
    };

    const asUser = await macrosProjector()(chatState, {}, context(['USER']));
    expect(asUser.map((m: any) => m.name)).toEqual(['open']);
  });
});

describe('the tool configuration file is a filter', () => {
  const { resolveToolOverride, applyToolOverride, applyMacroOverride } = require('../../ai/tools/tool-config');
  const code = { type: 'function', function: { name: 'x' }, enabled: false, environment: 'LOCAL', safeForAutoExecution: false, modes: ['prompt'], roles: ['ADMIN'] };
  const fromFile = (entry: any) => resolveToolOverride('x', 'tool', { tools: { x: entry }, macros: {} }, {});

  it('keeps access fields from the file apart from the database layer', () => {
    const file = { tools: { shell: { roles: ['USER'], environment: 'LOCAL', description: 'from file' } }, macros: {} };
    expect(resolveToolOverride('shell', 'tool', file, {})).toEqual({ description: 'from file', fileFilter: { roles: ['USER'], environment: 'LOCAL' } });
    expect(resolveToolOverride('shell', 'tool', file, { 'tool:shell': { roles: ['ADMIN'] } }))
      .toEqual({ description: 'from file', roles: ['ADMIN'], fileFilter: { roles: ['USER'], environment: 'LOCAL' } });
  });

  it('cannot enable, allow auto execution, add modes or clear roles', () => {
    const next = applyToolOverride(code, fromFile({ enabled: true, environment: 'BOTH', safeForAutoExecution: true, modes: ['auto', 'prompt'], roles: [] }));
    expect(next.enabled).toBe(false);
    expect(next.environment).toBe('LOCAL');
    expect(next.safeForAutoExecution).toBe(false);
    expect(next.modes).toEqual(['prompt']);
    expect(next.roles).toEqual(['ADMIN']);
  });

  it('can disable and narrow', () => {
    const open = { type: 'function', function: { name: 'x' }, modes: ['auto', 'prompt'], safeForAutoExecution: true };
    const next = applyToolOverride(open, fromFile({ enabled: false, environment: 'CLOUD', modes: ['prompt'], safeForAutoExecution: false }));
    expect(next.enabled).toBe(false);
    expect(next.fileFilter.environment).toBe('CLOUD');
    expect(next.modes).toEqual(['prompt']);
    expect(next.safeForAutoExecution).toBe(false);
  });

  it('never produces an empty modes list: no mode left turns the tool off', () => {
    const next = applyToolOverride({ ...code, enabled: true }, fromFile({ modes: ['auto'] }));
    expect(next.modes).toEqual(['prompt']);
    expect(next.enabled).toBe(false);
    // An empty list from any source is ignored.
    expect(resolveToolOverride('x', 'tool', { tools: {}, macros: {} }, {})).toBeUndefined();
    const { sanitiseToolOverride } = require('../../ai/tools/tool-config');
    expect(sanitiseToolOverride({ modes: [] }, 'x').override.modes).toBeUndefined();
  });

  it('the administrator\'s configuration (database) may widen; the file may not', () => {
    const next = applyToolOverride(code, resolveToolOverride('x', 'tool', { tools: {}, macros: {} }, { 'tool:x': { enabled: true } }));
    expect(next.enabled).toBe(true);
    const macro = applyMacroOverride({ name: 'm', enabled: false }, resolveToolOverride('m', 'macro', { tools: {}, macros: { m: { enabled: true } } }, {}));
    expect(macro.enabled).toBe(false);
  });
});

describe('ToolConfigService readability', () => {
  const ToolConfigService = require('../../services/reactor/ToolConfigService').default;
  const { resolveToolConfig } = require('../../services/reactor/macroAccess');
  const fresh = (read: () => Promise<any>) => {
    const service: any = Object.create(ToolConfigService.prototype);
    service.fileOverrides = { tools: {}, macros: {} };
    service.databaseOverrides = {};
    service.fileWarnings = [];
    service.databaseWarnings = [];
    service.lastYamlStatAt = Date.now();
    service.databaseReadOk = false;
    service.readSequence = 0;
    service.appliedSequence = 0;
    service.context = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
    service.readDatabaseOverrides = jest.fn(read);
    return service;
  };

  it('a save reads after its write: a read in flight from before it neither answers it nor overwrites it later', async () => {
    let finishOld: (value: any) => void = () => undefined;
    const reads = [
      () => new Promise((resolve) => { finishOld = resolve; }),
      async () => ({ overrides: { 'tool:x': { roles: ['ADMIN'] } }, ok: true, warnings: [] }),
    ];
    const service = fresh(async () => undefined);
    service.readDatabaseOverrides = jest.fn(() => reads.shift()!());
    service.loadFileLayer = jest.fn();
    const inFlight = service.refreshDatabase();
    await service.refresh();
    expect(service.readDatabaseOverrides).toHaveBeenCalledTimes(2);
    expect(service.getDatabaseOverrides()).toEqual({ 'tool:x': { roles: ['ADMIN'] } });
    finishOld({ overrides: {}, ok: true, warnings: [] });
    await inFlight;
    expect(service.getDatabaseOverrides()).toEqual({ 'tool:x': { roles: ['ADMIN'] } });
    service.stopRefreshTimer();
  });

  it('a read that never settles fails after the timeout, is logged, and the next read starts afresh', async () => {
    jest.useFakeTimers();
    try {
      const service = fresh(() => new Promise(() => undefined));
      const first = service.refreshDatabase();
      await jest.advanceTimersByTimeAsync(10_000);
      await expect(first).resolves.toBe(false);
      expect(service.context.error).toHaveBeenCalled();
      service.readDatabaseOverrides = jest.fn(async () => ({ overrides: {}, ok: true, warnings: [] }));
      await expect(service.refreshDatabase()).resolves.toBe(true);
      expect(service.readDatabaseOverrides).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('is not readable before the first database read; the first decision waits for it', async () => {
    const service = fresh(async () => ({ overrides: { 'tool:x': { enabled: false } }, ok: true, warnings: [] }));
    expect(service.isReadable()).toBe(false);
    expect(resolveToolConfig({ getService: () => service }).ok).toBe(false);
    await expect(service.whenReadable(1000)).resolves.toBe(true);
    expect(service.isReadable()).toBe(true);
    expect(service.getDatabaseOverrides()).toEqual({ 'tool:x': { enabled: false } });
  });

  it('a failed first read refuses; a failed later read keeps the last good layer and refuses nothing', async () => {
    let ok = false;
    const service = fresh(async () => (ok
      ? { overrides: { 'tool:x': { enabled: false } }, ok: true, warnings: [] }
      : { overrides: {}, ok: false, warnings: [] }));
    await expect(service.whenReadable(1000)).resolves.toBe(false);
    ok = true;
    await service.refreshDatabase();
    ok = false;
    await service.refreshDatabase();
    expect(service.isReadable()).toBe(true);
    expect(service.getDatabaseOverrides()).toEqual({ 'tool:x': { enabled: false } });
    expect(service.getStoreInfo().databaseDegraded).toBe(true);
  });

  it('an instance that never ran onStartup starts its own timer and first read when it is used', async () => {
    const service = fresh(async () => ({ overrides: { 'tool:x': { enabled: false } }, ok: true, warnings: [] }));
    expect(service.refreshTimer).toBeUndefined();
    expect(service.isReadable()).toBe(false);
    expect(service.refreshTimer).toBeDefined();
    expect(service.readDatabaseOverrides).toHaveBeenCalledTimes(1);
    await service.whenReadable(1000);
    expect(service.isReadable()).toBe(true);
    expect(service.readDatabaseOverrides).toHaveBeenCalledTimes(1);
    service.stopRefreshTimer();
  });

  it('the first decision waits at most the bound', async () => {
    const service = fresh(() => new Promise(() => undefined));
    const started = Date.now();
    await expect(service.whenReadable(50)).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('refreshes the database layer on a timer that does not hold the process open', async () => {
    jest.useFakeTimers();
    try {
      const service = fresh(async () => ({ overrides: {}, ok: true, warnings: [] }));
      service.startRefreshTimer();
      expect(service.refreshTimer?.hasRef?.()).toBe(false);
      for (let tick = 0; tick < 3; tick += 1) await jest.advanceTimersByTimeAsync(15_000);
      expect(service.readDatabaseOverrides).toHaveBeenCalledTimes(3);
      service.stopRefreshTimer();
    } finally {
      jest.useRealTimers();
    }
  });

  it('a file that cannot be parsed keeps the last good layer and refuses nothing; warnings stay bounded', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-config-'));
    const file = path.join(dir, 'tools.yaml');
    const previous = process.env.REACTOR_TOOL_CONFIG_PATH;
    process.env.REACTOR_TOOL_CONFIG_PATH = file;
    try {
      const service = fresh(async () => ({ overrides: {}, ok: true, warnings: [] }));
      service.databaseReadOk = true;
      fs.writeFileSync(file, 'tools:\n  x:\n    enabled: false\n');
      service.loadFileLayer();
      expect(service.getFileOverrides().tools.x).toEqual({ enabled: false });
      fs.writeFileSync(file, 'tools: [unclosed\n');
      service.loadFileLayer();
      expect(service.getFileOverrides().tools.x).toEqual({ enabled: false });
      expect(service.isReadable()).toBe(true);
      expect(service.getStoreInfo().warnings.join(' ')).toMatch(/last good file layer/);
      // A field of the wrong type and unknown keys are shown, the rest applies.
      const many = Array.from({ length: 200 }, (_, n) => `unknown${n}: 1`).join('\n');
      fs.writeFileSync(file, `${many}\ntools:\n  x:\n    enabled: "no"\n    category: c\n`);
      service.loadFileLayer();
      // The warning is logged when it is stored, once.
      expect(service.context.warn).toHaveBeenCalledWith(expect.stringMatching(/warning\(s\)/), null, 'reactor.ToolConfigService');
      const logged = service.context.warn.mock.calls.length;
      service.loadFileLayer();
      expect(service.context.warn.mock.calls.length).toBe(logged);
      expect(service.getFileOverrides().tools.x).toEqual({ category: 'c' });
      expect(service.isReadable()).toBe(true);
      expect(service.getStoreInfo().warnings.length).toBeLessThanOrEqual(50);
    } finally {
      if (previous === undefined) delete process.env.REACTOR_TOOL_CONFIG_PATH; else process.env.REACTOR_TOOL_CONFIG_PATH = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

