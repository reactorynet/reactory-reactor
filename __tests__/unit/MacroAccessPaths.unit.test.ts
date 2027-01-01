/**
 * One decision on who may run a macro or tool (`services/reactor/macroAccess.ts`),
 * and every path that runs one goes through it.
 *
 * For each path: a caller with the role runs it, a caller without it is refused
 * and nothing runs, and a name with no registered definition is refused. A last
 * test scans the module's source for code that calls a macro's function directly,
 * so a new path that skips the decision fails this suite.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { ObjectId } from 'mongodb';

import {
  authorizeMacroRun,
  decideMacroRun,
  findMacroDefinition,
} from '../../services/reactor/macroAccess';
import ReactorMacroService from '../../services/reactor/providers/ReactorMacroService';
import ReactorConversationService from '../../services/reactor/ReactorConversationService';
import ReactorConversationModel from '../../models/ReactorChatState';
import ReactorToolResolver from '../../graphql/resolvers/ReactorTool';
import ReactorMacroResolver from '../../graphql/resolvers/ReactorMacro';
import toolsCall from '../../middleware/mcp/handlers/toolsCall';
import { RunWorkflow } from '../../ai/macro/workflow/macro';
import { executeMacro, getMacro, handleUserResponse } from '../../ai/macro';
import { ToolEnvironment } from '../../ai/tool-environment';

const PROBE_ROLE = 'PROBE_RUNNER';

/** A registry macro that records whether it ran. */
const probe = (name: string, extra: Record<string, any> = {}, toolExtra: Record<string, any> = {}) => {
  const component: any = jest.fn(async () => ({ ran: name }));
  return {
    name,
    nameSpace: 'test-macros',
    version: '1.0.0',
    description: name,
    component,
    roles: [PROBE_ROLE],
    tools: [{ type: 'function', function: { name: `${name}Tool`, description: name, parameters: { type: 'object', properties: {} } }, ...toolExtra }],
    ...extra,
  } as any;
};

let locked: any;
let noRoles: any;
let toolLocked: any;

const callerWith = (roles: string[]): any => ({
  user: { _id: new ObjectId(), email: 'caller@example.test' },
  partner: { key: 'client-a' },
  hasAnyRole: (required: string[]) => required.some((role) => roles.includes(role)),
  hasRole: (role: string) => roles.includes(role),
  log: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  modules: [{ name: 'test-module', reactor: { macros: [locked, noRoles, toolLocked] } }],
  getService: jest.fn(() => undefined),
});

beforeEach(() => {
  locked = probe('lockedProbe');
  noRoles = probe('unlockedProbe', { roles: [] });
  // The macro allows USER; its tool narrows that to PROBE_ROLE.
  toolLocked = probe('narrowProbe', { roles: ['USER'] }, { roles: [PROBE_ROLE] });
});

// ── the decision ─────────────────────────────────────────────────────────────

describe('decideMacroRun', () => {
  const registry = () => [locked, noRoles, toolLocked];

  it('allows a caller who holds a declared role, and hands back the registry function', () => {
    const decision: any = decideMacroRun(registry(), 'lockedProbe', callerWith([PROBE_ROLE]));
    expect(decision.allowed).toBe(true);
    expect(decision.component).toBe(locked.component);
  });

  it('refuses a caller without the role', () => {
    expect(decideMacroRun(registry(), 'lockedProbe', callerWith(['USER']))).toMatchObject({ allowed: false, reason: 'role' });
  });

  it('refuses a definition that declares no roles, for everyone', () => {
    expect(decideMacroRun(registry(), 'unlockedProbe', callerWith([PROBE_ROLE, 'USER', 'ADMIN']))).toMatchObject({ allowed: false, reason: 'no_roles' });
  });

  it('refuses a name with no definition', () => {
    expect(decideMacroRun(registry(), 'noSuchMacro', callerWith([PROBE_ROLE]))).toMatchObject({ allowed: false, reason: 'not_found' });
  });

  it('uses the tool\'s roles when it declares any, else the macro\'s', () => {
    expect(decideMacroRun(registry(), 'narrowProbeTool', callerWith(['USER']), { kind: 'tool' }).allowed).toBe(false);
    expect(decideMacroRun(registry(), 'narrowProbeTool', callerWith([PROBE_ROLE]), { kind: 'tool' }).allowed).toBe(true);
    expect(decideMacroRun(registry(), 'lockedProbeTool', callerWith([PROBE_ROLE]), { kind: 'tool' }).allowed).toBe(true);
  });

  it('applies configuration overrides: disabled, environment, and roles', () => {
    const toolConfig = (macroOverride: any) => ({ getEffectiveMacro: (m: any) => ({ ...m, ...macroOverride }), getEffectiveTool: (t: any) => t });
    expect(decideMacroRun(registry(), 'lockedProbe', callerWith([PROBE_ROLE]), { toolConfig: toolConfig({ enabled: false }) })).toMatchObject({ reason: 'disabled' });
    expect(decideMacroRun(registry(), 'lockedProbe', callerWith([PROBE_ROLE]), {
      toolConfig: toolConfig({ environment: ToolEnvironment.LOCAL }),
      runtimeEnvironment: ToolEnvironment.CLOUD,
    })).toMatchObject({ reason: 'environment' });
    expect(decideMacroRun(registry(), 'lockedProbe', callerWith([PROBE_ROLE]), { toolConfig: toolConfig({ roles: ['ADMIN'] }) })).toMatchObject({ reason: 'role' });
  });

  /** The real layering: database entries replace, the file filters the result. */
  const layers = (file: any, database: Record<string, any> = {}) => {
    const { applyMacroOverride, applyToolOverride, resolveToolOverride } = require('../../ai/tools/tool-config');
    const fileLayer = { tools: {}, macros: {}, ...file };
    return {
      getEffectiveMacro: (m: any) => applyMacroOverride(m, resolveToolOverride(m.name, 'macro', fileLayer, database)),
      getEffectiveTool: (t: any) => applyToolOverride(t, resolveToolOverride(t.function.name, 'tool', fileLayer, database)),
    };
  };

  it('roles from the tool configuration file only narrow, never add', () => {
    const fromFile = (roles: string[]) => layers({ macros: { lockedProbe: { roles } } });
    // The file names USER, which the definition does not: USER is not admitted.
    expect(decideMacroRun(registry(), 'lockedProbe', callerWith(['USER']), { toolConfig: fromFile(['USER', PROBE_ROLE]) }).allowed).toBe(false);
    expect(decideMacroRun(registry(), 'lockedProbe', callerWith([PROBE_ROLE]), { toolConfig: fromFile(['USER', PROBE_ROLE]) }).allowed).toBe(true);
    // Narrowed to nothing the definition declares: nobody.
    expect(decideMacroRun(registry(), 'lockedProbe', callerWith([PROBE_ROLE, 'ADMIN']), { toolConfig: fromFile(['ADMIN']) })).toMatchObject({ allowed: false, reason: 'role' });
    // An empty list in the file changes nothing.
    expect(decideMacroRun(registry(), 'lockedProbe', callerWith([PROBE_ROLE]), { toolConfig: fromFile([]) }).allowed).toBe(true);
  });

  it('roles from the administrator\'s configuration (database) replace the definition\'s', () => {
    const fromDatabase = layers({}, { 'macro:lockedProbe': { roles: ['USER'] } });
    expect(decideMacroRun(registry(), 'lockedProbe', callerWith(['USER']), { toolConfig: fromDatabase }).allowed).toBe(true);
  });

  it('a file entry on a tool does not undo the administrator\'s narrowing of its macro', () => {
    // The administrator narrows the macro to ADMIN; the file names USER on its tool.
    const config = layers({ tools: { lockedProbeTool: { roles: ['USER'] } } }, { 'macro:lockedProbe': { roles: ['ADMIN'] } });
    expect(decideMacroRun(registry(), 'lockedProbeTool', callerWith(['USER']), { kind: 'tool', toolConfig: config }).allowed).toBe(false);
    // The same for the environment and the switch.
    const local = layers({ tools: { lockedProbeTool: { environment: 'BOTH', enabled: true } } }, { 'macro:lockedProbe': { environment: 'LOCAL', enabled: false } });
    expect(decideMacroRun(registry(), 'lockedProbeTool', callerWith([PROBE_ROLE]), { kind: 'tool', toolConfig: local })).toMatchObject({ allowed: false, reason: 'disabled' });
    const localOnly = layers({ tools: { lockedProbeTool: { environment: 'BOTH' } } }, { 'macro:lockedProbe': { environment: 'LOCAL' } });
    expect(decideMacroRun(registry(), 'lockedProbeTool', callerWith([PROBE_ROLE]), { kind: 'tool', toolConfig: localOnly, runtimeEnvironment: ToolEnvironment.CLOUD })).toMatchObject({ allowed: false, reason: 'environment' });
    // Environments that do not overlap leave the tool nowhere.
    const apart = layers({ tools: { lockedProbeTool: { environment: 'CLOUD' } } }, { 'macro:lockedProbe': { environment: 'LOCAL' } });
    expect(decideMacroRun(registry(), 'lockedProbeTool', callerWith([PROBE_ROLE]), { kind: 'tool', toolConfig: apart, runtimeEnvironment: ToolEnvironment.LOCAL })).toMatchObject({ allowed: false, reason: 'environment' });
  });

  it('an empty roles list from the database on a tool leaves the macro\'s roles deciding', () => {
    const config = layers({}, { 'tool:narrowProbeTool': { roles: [] } });
    expect(decideMacroRun(registry(), 'narrowProbeTool', callerWith(['USER']), { kind: 'tool', toolConfig: config }).allowed).toBe(true);
  });

  it('the offer to a session gives the same result as the decision', () => {
    const { evaluateToolPolicy } = require('../../services/reactor/sessionToolPolicy');
    const cases = [
      layers({ tools: { lockedProbeTool: { roles: ['USER'] } } }, { 'macro:lockedProbe': { roles: ['ADMIN'] } }),
      layers({ macros: { lockedProbe: { roles: [PROBE_ROLE] } } }),
      layers({ macros: { lockedProbe: { enabled: false } } }),
      layers({ tools: { lockedProbeTool: { environment: 'CLOUD' } } }, { 'macro:lockedProbe': { environment: 'LOCAL' } }),
    ];
    for (const config of cases) {
      for (const roles of [['USER'], [PROBE_ROLE], ['ADMIN']]) {
        const caller = callerWith(roles);
        const macro = config.getEffectiveMacro(locked);
        const tool = config.getEffectiveTool(locked.tools[0]);
        const offered = evaluateToolPolicy(tool, { macros: [macro], runtimeEnvironment: ToolEnvironment.LOCAL, hasAnyRole: caller.hasAnyRole }).allowed;
        const runs = decideMacroRun(registry(), 'lockedProbeTool', caller, { kind: 'tool', toolConfig: config, runtimeEnvironment: ToolEnvironment.LOCAL }).allowed;
        expect(offered).toBe(runs);
      }
    }
  });

  it('refuses when the configuration cannot be read or applied', () => {
    const throwingLookup = { ...callerWith([PROBE_ROLE]), getService: () => { throw new Error('down'); } };
    expect(decideMacroRun(registry(), 'lockedProbe', throwingLookup)).toMatchObject({ allowed: false, reason: 'config' });
    const throwingApply = { getEffectiveMacro: () => { throw new Error('bad'); }, getEffectiveTool: (t: any) => t };
    expect(decideMacroRun(registry(), 'lockedProbe', callerWith([PROBE_ROLE]), { toolConfig: throwingApply })).toMatchObject({ allowed: false, reason: 'config' });
  });

  it('reads the configuration from the caller\'s context when none is passed', () => {
    const disabled = { getEffectiveMacro: (m: any) => ({ ...m, enabled: false }), getEffectiveTool: (t: any) => t };
    const caller = { ...callerWith([PROBE_ROLE]), getService: (id: string) => (id === 'reactor.ToolConfigService@1.0.0' ? disabled : undefined) };
    expect(decideMacroRun(registry(), 'lockedProbe', caller)).toMatchObject({ allowed: false, reason: 'disabled' });
  });

  it('runs the registry\'s function even when an override carries another', () => {
    const impostor = jest.fn();
    const decision: any = decideMacroRun(registry(), 'lockedProbe', callerWith([PROBE_ROLE]), {
      toolConfig: { getEffectiveMacro: (m: any) => ({ ...m, component: impostor }) },
    });
    expect(decision.component).toBe(locked.component);
  });

  it('refuses when the caller\'s role check throws or is missing', () => {
    expect(decideMacroRun(registry(), 'lockedProbe', { hasAnyRole: () => { throw new Error('anonymous'); } }).allowed).toBe(false);
    expect(decideMacroRun(registry(), 'lockedProbe', {}).allowed).toBe(false);
    expect(() => authorizeMacroRun(registry(), 'lockedProbe', undefined)).toThrow(/permission/);
  });

  it('finds by macro name, alias and tool name', () => {
    const aliased = { ...locked, alias: 'lp' };
    expect(findMacroDefinition([aliased], 'lp')?.macro).toBe(aliased);
    expect(findMacroDefinition([aliased], 'lockedProbeTool', 'tool')?.tool?.function?.name).toBe('lockedProbeTool');
  });
});

// ── ReactorMacroService: executeTool (provider loops), getMacro, executeMacro ─

describe('ReactorMacroService', () => {
  const serviceFor = (roles: string[]) => new ReactorMacroService({} as any, callerWith(roles));

  it('executeTool runs for a caller with the role', async () => {
    const service = serviceFor([PROBE_ROLE]);
    await service.executeTool('lockedProbeTool', {}, { context: callerWith([PROBE_ROLE]) } as any);
    expect(locked.component).toHaveBeenCalledTimes(1);
  });

  it('executeTool refuses a caller without the role, a macro with no roles, and an unknown tool', async () => {
    const service = serviceFor([PROBE_ROLE]);
    await expect(service.executeTool('lockedProbeTool', {}, { context: callerWith(['USER']) } as any)).rejects.toThrow(/permission/);
    await expect(service.executeTool('unlockedProbeTool', {}, { context: callerWith([PROBE_ROLE]) } as any)).rejects.toThrow(/declares no roles/);
    await expect(service.executeTool('noSuchTool', {}, { context: callerWith([PROBE_ROLE]) } as any)).rejects.toThrow(/not registered/);
    expect(locked.component).not.toHaveBeenCalled();
    expect(noRoles.component).not.toHaveBeenCalled();
  });

  it('getMacro and executeMacro decide for the caller', async () => {
    expect(serviceFor(['USER']).getMacro('lockedProbe')).toBeUndefined();
    expect(serviceFor([PROBE_ROLE]).getMacro('lockedProbe')).toBe(locked.component);
    expect(serviceFor([PROBE_ROLE]).getMacro('unlockedProbe')).toBeUndefined();
    await expect(serviceFor([PROBE_ROLE]).executeMacro('@lockedProbe(a)', { context: callerWith(['USER']) } as any)).rejects.toThrow(/permission/);
    await serviceFor([PROBE_ROLE]).executeMacro('@lockedProbe(a)', { context: callerWith([PROBE_ROLE]) } as any);
    expect(locked.component).toHaveBeenCalledTimes(1);
  });

  it('listMacros offers only what the caller may run', () => {
    const names = serviceFor([PROBE_ROLE]).listMacros().map((m: any) => m.name);
    expect(names).toContain('lockedProbe');
    expect(names).not.toContain('unlockedProbe');
    expect(serviceFor(['USER']).listMacros().map((m: any) => m.name)).not.toContain('lockedProbe');
  });
});

// ── MCP tools/call ───────────────────────────────────────────────────────────

describe('MCP tools/call', () => {
  const call = async (roles: string[], name: string) => {
    const context = callerWith(roles);
    const macroService = new ReactorMacroService({} as any, context);
    context.getService = jest.fn((id: string) => {
      if (id === 'reactor.ReactorMacroService@1.0.0') return macroService;
      if (id === 'reactor.ReactorConversationService@1.0.0') {
        return { getChatSession: async () => ({ _id: new ObjectId(), personaId: 'p1', history: [], vars: {}, macros: [] }) };
      }
      return undefined;
    });
    return toolsCall({ context, body: { id: 7, params: { name, arguments: {} } }, query: { sessionId: 's-1' } } as any, {} as any, new Map());
  };

  it('runs a tool for a caller with the role', async () => {
    const response: any = await call([PROBE_ROLE], 'lockedProbeTool');
    expect(JSON.stringify(response)).not.toMatch(/error/i);
    expect(locked.component).toHaveBeenCalledTimes(1);
  });

  it('refuses a caller without the role, a macro with no roles, and an unknown tool', async () => {
    for (const [roles, name] of [[['USER'], 'lockedProbeTool'], [[PROBE_ROLE], 'unlockedProbeTool'], [[PROBE_ROLE], 'noSuchTool']] as const) {
      const response: any = await call([...roles], name);
      expect(JSON.stringify(response)).toMatch(/error/i);
    }
    expect(locked.component).not.toHaveBeenCalled();
    expect(noRoles.component).not.toHaveBeenCalled();
  });
});

// ── conversation service executeMacro, and the GraphQL mutations over it ─────

describe('ReactorConversationService.executeMacro and the GraphQL tool/macro mutations', () => {
  const chatSessionId = new ObjectId().toString();
  let spies: any[] = [];

  const conversationService = (roles: string[], session: { macros?: any[]; tools?: any[] }) => {
    const context = callerWith(roles);
    const conversation = {
      _id: new ObjectId(chatSessionId),
      providerId: 'p',
      macros: session.macros || [],
      tools: session.tools || [],
      vars: {},
      maxTokens: null,
      tokenCount: 0,
    };
    spies.push(
      jest.spyOn(ReactorConversationModel, 'findOne').mockImplementation(() => ({ exec: async () => conversation }) as any),
      jest.spyOn(ReactorConversationModel, 'findOneAndUpdate').mockImplementation((() => ({ exec: async () => ({}) })) as any),
    );
    const service: any = Object.create(ReactorConversationService.prototype);
    service.context = context;
    context.getService = jest.fn((id: string) => {
      if (id === 'reactor.ReactorConversationService@1.0.0') return service;
      return { getPersona: async () => ({ id: 'p1' }) };
    });
    service.sessionLog = jest.fn();
    service.validateChatSessionId = jest.fn();
    service.resolveConversationProvider = jest.fn(async () => ({}));
    service.providerService = { getAdapter: jest.fn(async () => ({ adaptResponse: (m: any) => m })) };
    service.macroService = new ReactorMacroService({} as any, context);
    service.updateToolCallStatus = jest.fn(async () => undefined);
    service.updateTokenCountAndCheckLimits = jest.fn(async () => ({ currentTokens: 0, maxTokens: null }));
    service.chunkingService = { estimateTokenCount: jest.fn(async (text: string) => Math.ceil(text.length / 4)) };
    service.mirrorPersistedAppend = jest.fn(async () => undefined);
    service.getMessageStore = jest.fn(() => null);
    return service;
  };

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    spies = [];
  });

  const run = (service: any, macro: string) =>
    service.executeMacro({ macro, personaId: 'p1', chatSessionId, callId: 'c-1', args: {} });

  it('runs a session macro for a caller with the role', async () => {
    await run(conversationService([PROBE_ROLE], { macros: [{ name: 'lockedProbe', runat: 'server', roles: [] }] }), 'lockedProbe');
    expect(locked.component).toHaveBeenCalledTimes(1);
  });

  it('decides from the registry, not from roles the session copy carries', async () => {
    // The session says the macro has no roles; the registry says it needs PROBE_ROLE.
    const response: any = await run(conversationService(['USER'], { macros: [{ name: 'lockedProbe', runat: 'server', roles: [] }] }), 'lockedProbe');
    expect(locked.component).not.toHaveBeenCalled();
    expect(JSON.stringify(response)).toMatch(/permission/);
  });

  it('a tool the session lists but no macro covers is decided by the registry too (no stand-in)', async () => {
    const tools = [{ type: 'function', runat: 'server', function: { name: 'lockedProbeTool' } }];
    await run(conversationService(['USER'], { tools }), 'lockedProbeTool');
    expect(locked.component).not.toHaveBeenCalled();
    await run(conversationService([PROBE_ROLE], { tools }), 'lockedProbeTool');
    expect(locked.component).toHaveBeenCalledTimes(1);
  });

  it('refuses a session macro with no registered definition, and one that declares no roles', async () => {
    const unknown: any = await run(conversationService([PROBE_ROLE], { macros: [{ name: 'sessionOnlyMacro', runat: 'server', roles: [] }] }), 'sessionOnlyMacro');
    expect(JSON.stringify(unknown)).toMatch(/not registered/);
    await run(conversationService([PROBE_ROLE], { macros: [{ name: 'unlockedProbe', runat: 'server' }] }), 'unlockedProbe');
    expect(noRoles.component).not.toHaveBeenCalled();
  });

  it('ReactorExecuteTool and ReactorExecuteMacro go through the same decision', async () => {
    const denied = conversationService(['USER'], { macros: [{ name: 'lockedProbe', runat: 'server' }] });
    await new (ReactorToolResolver as any)().ReactorExecuteTool(null, { tool: 'lockedProbe', personaId: 'p1', chatSessionId }, denied.context);
    await new (ReactorMacroResolver as any)().ReactorExecuteMacro(null, { macroInput: { macro: 'lockedProbe', personaId: 'p1', calledBy: 'user', chatSessionId } }, denied.context);
    expect(locked.component).not.toHaveBeenCalled();

    const allowed = conversationService([PROBE_ROLE], { macros: [{ name: 'lockedProbe', runat: 'server' }] });
    await new (ReactorToolResolver as any)().ReactorExecuteTool(null, { tool: 'lockedProbe', personaId: 'p1', chatSessionId }, allowed.context);
    expect(locked.component).toHaveBeenCalledTimes(1);
  });
});

// ── the workflow macro's steps ───────────────────────────────────────────────

describe('workflow macro steps', () => {
  const runSteps = (roles: string[], macro: string, withService = true) => {
    const context = callerWith(roles);
    if (withService) {
      const macroService = new ReactorMacroService({} as any, context);
      context.getService = jest.fn((id: string) => (id === 'reactor.ReactorMacroService@1.0.0' ? macroService : undefined));
    }
    return RunWorkflow({ workflow: { name: 'w', steps: [{ id: 's1', macro, params: {} }] } } as any, { context, vars: {} } as any);
  };

  it('runs a step the caller may run', async () => {
    const result: any = await runSteps([PROBE_ROLE], 'lockedProbe');
    expect(result.success).toBe(true);
    expect(locked.component).toHaveBeenCalledTimes(1);
  });

  it('refuses a step without the role, one that declares no roles, and an unknown one', async () => {
    for (const [roles, macro] of [[['USER'], 'lockedProbe'], [[PROBE_ROLE], 'unlockedProbe'], [[PROBE_ROLE], 'noSuchMacro']] as const) {
      const result: any = await runSteps([...roles], macro);
      expect(result.success).toBe(false);
    }
    expect(locked.component).not.toHaveBeenCalled();
  });

  it('without the macro service, decides against the built-in registry', async () => {
    // readFile is a built-in for DEVELOPER and ADMIN.
    const result: any = await runSteps(['USER'], 'readFile', false);
    expect(result.success).toBe(false);
    expect(result.results[0].error).toMatch(/permission/);
  });
});

// ── module-level helpers ─────────────────────────────────────────────────────

describe('http and fetch', () => {
  it('decide on the verb\'s own tool and its configuration', async () => {
    const { HttpMacro } = require('../../ai/macro/web/macro');
    const postDisabled = { getEffectiveMacro: (m: any) => m, getEffectiveTool: (t: any) => (t?.function?.name === 'post' ? { ...t, enabled: false } : t) };
    const context: any = { ...callerWith(['ADMIN']), getService: (id: string) => (id === 'reactor.ToolConfigService@1.0.0' ? postDisabled : undefined) };
    const result: any = await HttpMacro({ url: 'https://example.test/x', method: 'POST' }, { context, vars: {} } as any, context);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/disabled/);
  });
});

describe('module-level getMacro, executeMacro and handleUserResponse', () => {
  it('apply the tool configuration from the caller\'s context', () => {
    const disabled = { getEffectiveMacro: (m: any) => (m.name === 'readFile' ? { ...m, enabled: false } : m), getEffectiveTool: (t: any) => t };
    const caller = { ...callerWith(['DEVELOPER']), getService: (id: string) => (id === 'reactor.ToolConfigService@1.0.0' ? disabled : undefined) };
    expect(getMacro('readFile', caller)).toBeUndefined();
  });

  it('getMacro answers only for a caller who may run the macro', () => {
    expect(getMacro('readFile', callerWith(['USER']))).toBeUndefined();
    expect(typeof getMacro('readFile', callerWith(['DEVELOPER']))).toBe('function');
    expect(getMacro('noSuchMacro', callerWith(['DEVELOPER']))).toBeUndefined();
  });

  it('executeMacro refuses a caller without the role', async () => {
    const result = await executeMacro('@readFile(/etc/hosts)', { context: callerWith(['USER']), vars: {} } as any);
    expect(result.error).toMatch(/permission/);
    expect(result.value).toBeNull();
  });

  it('handleUserResponse leaves a macro the caller may not run unexpanded', async () => {
    const text = 'see @ls(/)';
    expect(await handleUserResponse(text, { context: callerWith(['USER']), vars: {} } as any)).toBe(text);
  });
});

// ── no path runs a macro function without the decision ───────────────────────

describe('source guard', () => {
  const ROOT = path.resolve(__dirname, '../..');
  const SKIP = new Set(['node_modules', 'build', 'dist', '__tests__', '.git', 'coverage']);

  const sourceFiles = (dir: string, out: string[] = []): string[] => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) sourceFiles(full, out);
      else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) out.push(full);
    }
    return out;
  };

  /**
   * A macro's function is reached only through what the decision returns (a value
   * named `decision`/`grant`). The other allowed lines mention a definition's
   * `component` without running it: copying a
   * client macro's descriptor, stripping functions from persona lists, the
   * registration check, and unrelated `component` fields.
   */
  const ALLOWED = [
    // The function the decision hands back: a grant, or a decision already known to allow.
    /\b\w*(decision|Decision|grant|Grant)\.component\b/,
    // Finding which registry definition a short macro name points at (then decided).
    /\.component === inputMacros\[/,
    /delete \w+\.component;/,
    /component: \(?macro( as any\))?\)?\.component,/,
    /macro && macro\.name && macro\.component\)/,
    /component: options\.component,/,
    /message\?\.component|row\.component/,
    /^\s*(\*|\/\/)/,
  ];

  it('finds no direct call of a macro function outside the decision', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(ROOT)) {
      const relative = path.relative(ROOT, file);
      if (relative === path.join('services', 'reactor', 'macroAccess.ts')) continue;
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, index) => {
        const mentions = /\.component\b/.test(line) || /\b(inputMacros|outputMacros)\[[^\]]+\]\s*\(/.test(line);
        if (mentions && !ALLOWED.some((pattern) => pattern.test(line))) {
          offenders.push(`${relative}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('finds no macro function imported and called directly', () => {
    // The functions the registry runs, by name (ReadFile, WriteFile, ...).
    const { MacroRegistry } = require('../../ai/macro');
    const componentNames = new Set<string>(
      (MacroRegistry as any[])
        .map((m) => m?.component?.name)
        .filter((name: any) => typeof name === 'string' && name.length > 2 && name !== 'component'),
    );
    const offenders: string[] = [];
    for (const file of sourceFiles(ROOT)) {
      const relative = path.relative(ROOT, file);
      const text = fs.readFileSync(file, 'utf8');
      const imports = text.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]([^'"]*macro[^'"]*)['"]/g);
      for (const [, bindings] of imports) {
        for (const binding of bindings.split(',')) {
          const [original, alias] = binding.trim().split(/\s+as\s+/);
          if (!original || !componentNames.has(original.trim())) continue;
          const local = (alias || original).trim();
          if (new RegExp(`(^|[^.\\w])${local}\\s*\\(`).test(text.replace(/import\s*\{[^}]*\}\s*from[^;]*;/g, ''))) {
            offenders.push(`${relative}: calls ${original.trim()} directly`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  /**
   * Calls of a macro function from the same file, other than its definition.
   * Two kinds are allowed, each because the called function makes the same
   * decision for the same caller:
   *  - `HttpMacro` in `web/macro.ts`: the GET/POST/... tools are aliases of it,
   *    and it checks the verb's role itself (`authoriseHttpVerb`) before anything;
   *  - `ToolkitMacro` in `runtime/sessionTools.macro.ts`: `addToolsToSession` and
   *    `removeToolsFromSession` are aliases with the same roles (USER).
   */
  const SAME_FILE_ALLOWED: Record<string, string[]> = {
    [path.join('ai', 'macro', 'web', 'macro.ts')]: ['HttpMacro'],
    [path.join('ai', 'macro', 'runtime', 'sessionTools.macro.ts')]: ['ToolkitMacro'],
  };

  it('finds no macro function called from its own file outside the allowed aliases', () => {
    const { MacroRegistry } = require('../../ai/macro');
    const names = new Set<string>(
      (MacroRegistry as any[]).map((m) => m?.component?.name).filter((n: any) => typeof n === 'string' && n.length > 2 && n !== 'component'),
    );
    const offenders: string[] = [];
    for (const file of sourceFiles(ROOT)) {
      const relative = path.relative(ROOT, file);
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, index) => {
        if (/^\s*(\*|\/\/)/.test(line)) return;
        for (const name of names) {
          if (!new RegExp(`(\\bawait|\\breturn|=|\\?|:|,|\\()\\s*${name}\\s*\\(`).test(line)) continue;
          if (new RegExp(`(const|function|let|var)\\s+${name}\\b`).test(line)) continue;
          if ((SAME_FILE_ALLOWED[relative] || []).includes(name)) continue;
          offenders.push(`${relative}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('every known path asks the decision', () => {
    const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), 'utf8');
    expect(read('services/reactor/ReactorConversationService.ts')).toMatch(/this\.macroService\.authorizeMacroRun\(/);
    expect(read('services/reactor/providers/ReactorMacroService.ts')).toMatch(/const grant = this\.authorizeMacroRun<T>\(toolName/);
    expect(read('middleware/mcp/handlers/toolsCall.ts')).toMatch(/macroService\.executeTool\(/);
    expect(read('ai/macro/workflow/macro.ts')).toMatch(/decideMacroRun/);
    expect(read('ai/macro/index.ts')).toMatch(/decideMacroRun/);
    expect(read('ai/openai/chat/questions/factory.ts')).toMatch(/decideMacroRun\(MacroRegistry, toolName, state\?\.context, \{ kind: 'tool' \}\)/);
    expect(read('ai/macro/develop/review/macro.ts')).toMatch(/decideMacroRun/);
  });
});
