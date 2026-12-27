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
    service.addMacro(macro('open', [tool('open_tool')]) as any);
    return { service, context };
  };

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
