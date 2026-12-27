import { describe, it, expect } from '@jest/globals';
import {
  evaluateToolPolicy,
  evaluateMacroPolicy,
  filterToolsForPolicy,
  filterMacrosForPolicy,
  hasRequiredRole,
  normaliseRoles,
  toolNameOf,
  buildToolMacroIndex,
  toolPolicyFromContext,
} from '../../services/reactor/sessionToolPolicy';
import { ToolEnvironment } from '../../ai/tool-environment';

const tool = (overrides: any = {}) => ({
  type: 'function' as const,
  function: { name: 'sample', parameters: {} },
  ...overrides,
} as any);

describe('sessionToolPolicy', () => {
  it('allows a tool with no roles and no environment restriction', () => {
    expect(evaluateToolPolicy(tool(), { hasAnyRole: () => false }).allowed).toBe(true);
  });

  it('refuses a tool when the caller lacks every listed role', () => {
    const subject = tool({ roles: ['ADMIN', 'HTTP_TOOL_GET'] });
    expect(evaluateToolPolicy(subject, { hasAnyRole: (roles) => roles.includes('ADMIN') }).allowed).toBe(true);
    expect(evaluateToolPolicy(subject, { hasAnyRole: () => false })).toEqual({ allowed: false, reason: 'role' });
  });

  it('inherits roles and environment from the owning macro when the tool declares none', () => {
    const macro = {
      name: 'web',
      roles: ['HTTP_TOOL_GET'],
      environment: ToolEnvironment.LOCAL,
      tools: [{ type: 'function', function: { name: 'get', parameters: {} } }],
    } as any;
    const subject = tool({ function: { name: 'get', parameters: {} } });

    const denied = evaluateToolPolicy(subject, {
      runtimeEnvironment: ToolEnvironment.CLOUD,
      hasAnyRole: () => true,
      macros: [macro],
    });
    expect(denied).toEqual({ allowed: false, reason: 'environment' });

    const roleDenied = evaluateToolPolicy(subject, {
      runtimeEnvironment: ToolEnvironment.LOCAL,
      hasAnyRole: () => false,
      macros: [macro],
    });
    expect(roleDenied).toEqual({ allowed: false, reason: 'role' });
  });

  it('drops LOCAL tools on a CLOUD runtime and CLOUD tools on a LOCAL runtime', () => {
    expect(evaluateToolPolicy(tool({ environment: ToolEnvironment.LOCAL }), { runtimeEnvironment: ToolEnvironment.CLOUD }).reason)
      .toBe('environment');
    expect(evaluateToolPolicy(tool({ environment: ToolEnvironment.CLOUD }), { runtimeEnvironment: ToolEnvironment.LOCAL }).reason)
      .toBe('environment');
    expect(evaluateToolPolicy(tool({ environment: ToolEnvironment.BOTH }), { runtimeEnvironment: ToolEnvironment.LOCAL }).allowed)
      .toBe(true);
  });

  it('treats a disabled tool as refused', () => {
    expect(evaluateToolPolicy(tool({ enabled: false }))).toEqual({ allowed: false, reason: 'disabled' });
  });

  it('filters tools and records why each was dropped', () => {
    const dropped: { name?: string; reason: 'environment' | 'role' | 'disabled' }[] = [];
    const kept = filterToolsForPolicy(
      [
        tool({ function: { name: 'ok', parameters: {} } }),
        tool({ function: { name: 'role-gated', parameters: {} }, roles: ['ADMIN'] }),
        tool({ function: { name: 'disabled', parameters: {} }, enabled: false }),
      ],
      { hasAnyRole: () => false },
      dropped,
    );

    expect(kept.map((t) => t.function.name)).toEqual(['ok']);
    expect(dropped).toEqual([
      { name: 'role-gated', reason: 'role' },
      { name: 'disabled', reason: 'disabled' },
    ]);
  });

  it('evaluates macros by their own environment and roles', () => {
    expect(evaluateMacroPolicy({ name: 'm', roles: ['ADMIN'] } as any, { hasAnyRole: () => false }).reason).toBe('role');
    expect(evaluateMacroPolicy({ name: 'm', environment: ToolEnvironment.LOCAL } as any, { runtimeEnvironment: ToolEnvironment.CLOUD }).reason).toBe('environment');
    expect(filterMacrosForPolicy([{ name: 'ok' } as any], {}).length).toBe(1);
  });

  it('fails closed when the context role checker throws', () => {
    expect(hasRequiredRole(['ADMIN'], () => { throw new Error('anon'); })).toBe(false);
    const policy = toolPolicyFromContext({ hasAnyRole: () => { throw new Error('anon'); } });
    expect(evaluateToolPolicy(tool({ roles: ['ADMIN'] }), policy).allowed).toBe(false);
  });

  it('fails closed when no role checker is supplied for a role-gated tool', () => {
    // T6: a missing checker is a refusal, not a pass.
    expect(evaluateToolPolicy(tool({ roles: ['ADMIN'] }), {})).toEqual({ allowed: false, reason: 'role' });
    // ...but a tool with no roles needs no checker.
    expect(evaluateToolPolicy(tool(), {}).allowed).toBe(true);
    expect(hasRequiredRole(undefined, undefined)).toBe(true);
    expect(hasRequiredRole(['ADMIN'], undefined)).toBe(false);
  });

  it('denies every role-gated tool when the context has no role checker', () => {
    const policy = toolPolicyFromContext({});
    expect(evaluateToolPolicy(tool({ roles: ['ADMIN'] }), policy).allowed).toBe(false);
  });

  it('treats a role list with non-string or blank entries as no restriction only when empty', () => {
    expect(normaliseRoles(['ADMIN', 42 as any, '  '])).toEqual(['ADMIN']);
    expect(normaliseRoles([42 as any, null as any])).toBeUndefined();
    // no role names left → no restriction
    expect(evaluateToolPolicy(tool({ roles: [42 as any] }), {}).allowed).toBe(true);
  });

  it('evaluates a nameless tool (no roles anywhere) as allowed', () => {
    expect(evaluateToolPolicy({ type: 'function' } as any, {}).allowed).toBe(true);
    expect(toolNameOf({ type: 'function' } as any)).toBeUndefined();
  });

  it('buildToolMacroIndex keeps the first macro that declares a tool name', () => {
    const first = { name: 'first', tools: [{ function: { name: 'shared' } }] } as any;
    const second = { name: 'second', tools: [{ function: { name: 'shared' } }] } as any;
    const index = buildToolMacroIndex([first, second]);
    expect(index.get('shared')?.name).toBe('first');
    expect(buildToolMacroIndex(undefined).size).toBe(0);
  });
});
