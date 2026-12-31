/**
 * Macro access: the one decision on whether a macro or tool may run for a caller.
 *
 * Every path that runs a server-side macro goes through `authorizeMacroRun`:
 * the conversation service (`executeMacro`, and so `executeTool` and the GraphQL
 * `ReactorExecuteTool` / `ReactorExecuteMacro` mutations), `ReactorMacroService`
 * (`executeTool`, used by the MCP `tools/call` handler and the provider tool
 * loops, `getMacro`, `executeMacro`), the module-level `getMacro` /
 * `executeMacro` / `handleUserResponse` helpers, the `workflow` macro's step
 * lookup, and macros that call other macros.
 *
 * The rule:
 *
 *  1. The definition is looked up in the server's registry, never taken from a
 *     chat session or a request. A name that matches no definition is refused.
 *  2. The effective configuration (`reactor.ToolConfigService@1.0.0`) applies on
 *     every path: a disabled definition is refused, and so is one whose
 *     execution environment is not this server's. When the configuration cannot
 *     be read, the run is refused.
 *  3. The caller must hold at least one role the definition declares: the tool's
 *     own roles when it declares any, otherwise its macro's. A definition that
 *     declares no roles runs for nobody. Roles set through the administrator's
 *     tool configuration (the database) replace the definition's roles.
 *  4. The tool configuration file is a filter on the result of 1–3: its roles
 *     are intersected with the roles decided by, `enabled: false` turns the
 *     definition off, and the narrower environment applies
 *     (`effectiveToolAccess`, which the offer to a session uses as well).
 *
 * `__tests__/unit/MacroAccessPaths.unit.test.ts` scans the module for code that
 * calls a macro component directly, so a new path that skips this decision
 * fails the suite.
 */
import type {
  Macro,
  MacroComponentDefinition,
  MacroToolDefinition,
} from '../../ai/openai/types/chat';
import {
  ToolEnvironment,
  getRuntimeEnvironment,
  isToolEnvironmentAllowed,
} from '../../ai/tool-environment';
import { effectiveToolAccess, toolNameOf } from './sessionToolPolicy';

export type MacroRefusalReason = 'not_found' | 'config' | 'disabled' | 'environment' | 'no_roles' | 'role';

/** How a name is looked up: as a tool function name first, or as a macro name first. */
export type MacroLookupKind = 'tool' | 'macro';

/** The parts of the tool configuration service this decision uses. */
export interface MacroConfigResolver {
  getEffectiveMacro?: (macro: any) => any;
  getEffectiveTool?: (tool: any) => any;
}

export interface MacroAccessOptions {
  /** How `name` is matched. Default `macro`. */
  kind?: MacroLookupKind;
  /**
   * Tool configuration overrides. When left out, the configuration service is
   * taken from the caller's context.
   */
  toolConfig?: MacroConfigResolver;
  /** Defaults to the server's runtime environment. */
  runtimeEnvironment?: ToolEnvironment;
}

export interface MacroAccessGrant<T = unknown> {
  allowed: true;
  /** The registry definition, with overrides applied. */
  macro: MacroComponentDefinition<unknown>;
  /** The tool the name matched, when it matched a tool. */
  tool?: MacroToolDefinition;
  /** The roles the decision checked. */
  roles: string[];
  /** The function to run: always the registry's own component. */
  component: Macro<T>;
}

export interface MacroAccessRefusal {
  allowed: false;
  reason: MacroRefusalReason;
  message: string;
}

export type MacroAccessDecision<T = unknown> = MacroAccessGrant<T> | MacroAccessRefusal;

/** Thrown by `authorizeMacroRun` when the decision refuses. */
export class MacroAccessDenied extends Error {
  readonly reason: MacroRefusalReason;
  readonly macroName: string;
  constructor(macroName: string, reason: MacroRefusalReason, message: string) {
    super(message);
    this.name = 'MacroAccessDenied';
    this.reason = reason;
    this.macroName = macroName;
  }
}

function sameName(a: unknown, b: string): boolean {
  return typeof a === 'string' && a.length > 0 && a === b;
}

/**
 * Finds a definition in the registry by macro name, alias or tool function name.
 * `kind: 'tool'` tries tool names first; `kind: 'macro'` tries names and aliases
 * first. The first registry match wins, as the registry lookups always did.
 */
export function findMacroDefinition(
  registry: ReadonlyArray<MacroComponentDefinition<unknown>> | null | undefined,
  name: string,
  kind: MacroLookupKind = 'macro',
): { macro: MacroComponentDefinition<unknown>; tool?: MacroToolDefinition } | undefined {
  if (!Array.isArray(registry) || typeof name !== 'string' || name.length === 0) return undefined;
  const byTool = () => {
    for (const macro of registry) {
      const tool = ((macro as any)?.tools || []).find((t: any) => sameName(toolNameOf(t), name));
      if (tool) return { macro, tool };
    }
    return undefined;
  };
  const byName = () => {
    const macro =
      registry.find((m: any) => sameName(m?.name, name)) ||
      registry.find((m: any) => sameName(m?.alias, name));
    if (!macro) return undefined;
    const tool = ((macro as any)?.tools || []).find((t: any) => sameName(toolNameOf(t), name));
    return { macro, tool };
  };
  return kind === 'tool' ? byTool() || byName() : byName() || byTool();
}

function callerHoldsAnyRole(context: any, roles: string[]): boolean {
  if (!context || typeof context.hasAnyRole !== 'function') return false;
  try {
    return context.hasAnyRole(roles) === true;
  } catch {
    // An anonymous context's role check can throw: that is a refusal.
    return false;
  }
}

export const TOOL_CONFIG_SERVICE_ID = 'reactor.ToolConfigService@1.0.0';

/**
 * The tool configuration for the caller's context. A context without a service
 * registry, or a server without the service, has no overrides; a lookup that
 * fails is not "no overrides".
 */
export function resolveToolConfig(context: any): { ok: true; config?: MacroConfigResolver } | { ok: false } {
  if (!context || typeof context.getService !== 'function') return { ok: true };
  try {
    const service = context.getService(TOOL_CONFIG_SERVICE_ID);
    if (!service || typeof service.getEffectiveMacro !== 'function') return { ok: true };
    // A configuration that cannot be read now is not "no overrides".
    if (typeof service.isReadable === 'function' && service.isReadable() !== true) return { ok: false };
    return { ok: true, config: service };
  } catch {
    return { ok: false };
  }
}

/**
 * For a run path that can wait: lets the first decision in a process wait,
 * bounded, for the tool configuration's first database read. Never throws;
 * the decision that follows refuses if the configuration is still not readable.
 */
export async function toolConfigReady(context: any): Promise<void> {
  try {
    const service = context?.getService?.(TOOL_CONFIG_SERVICE_ID);
    if (service && typeof service.whenReadable === 'function') await service.whenReadable();
  } catch {
    // The decision reports it.
  }
}

/** A configuration whose every lookup fails: the decision refuses. */
export const UNREADABLE_TOOL_CONFIG: MacroConfigResolver = {
  getEffectiveMacro: () => { throw new Error('the tool configuration could not be read'); },
  getEffectiveTool: () => { throw new Error('the tool configuration could not be read'); },
};

function effective<T>(resolve: ((value: any) => any) | undefined, value: T): { ok: boolean; value: T } {
  if (!value || typeof resolve !== 'function') return { ok: true, value };
  try {
    return { ok: true, value: resolve(value) || value };
  } catch {
    return { ok: false, value };
  }
}

/**
 * Decides whether `name` may run for the caller whose context is given. Pure
 * apart from the context's role check and the configuration lookups.
 */
export function decideMacroRun<T = unknown>(
  registry: ReadonlyArray<MacroComponentDefinition<unknown>> | null | undefined,
  name: string,
  context: any,
  options: MacroAccessOptions = {},
): MacroAccessDecision<T> {
  const found = findMacroDefinition(registry, name, options.kind || 'macro');
  if (!found || typeof (found.macro as any)?.component !== 'function') {
    return { allowed: false, reason: 'not_found', message: `Macro ${name} is not registered on this server.` };
  }

  let config = options.toolConfig;
  if (config === undefined) {
    const resolved = resolveToolConfig(context);
    if (resolved.ok === false) {
      return { allowed: false, reason: 'config', message: `The tool configuration could not be read, so ${name} does not run.` };
    }
    config = resolved.config;
  }
  const macroResult = effective(config?.getEffectiveMacro?.bind(config), found.macro);
  const toolResult = found.tool ? effective(config?.getEffectiveTool?.bind(config), found.tool) : { ok: true, value: undefined };
  if (!macroResult.ok || !toolResult.ok) {
    return { allowed: false, reason: 'config', message: `The tool configuration could not be read, so ${name} does not run.` };
  }
  const macro: any = macroResult.value;
  const tool: any = toolResult.value;

  const access = effectiveToolAccess(tool, macro);
  if (!access.enabled) {
    return { allowed: false, reason: 'disabled', message: `Tool ${name} is disabled.` };
  }

  const environment = access.environment;
  if (environment === null || !isToolEnvironmentAllowed(environment, options.runtimeEnvironment)) {
    return {
      allowed: false,
      reason: 'environment',
      message: environment === null
        ? `Tool ${name} is not available in any environment under the tool configuration.`
        : `Tool ${name} is only available in ${environment}; this server runs as ${options.runtimeEnvironment || getRuntimeEnvironment()}.`,
    };
  }

  if (!access.declared) {
    return {
      allowed: false,
      reason: 'no_roles',
      message: `Macro ${name} declares no roles, so it cannot run for anyone.`,
    };
  }
  const roles = access.roles || [];
  if (roles.length === 0 || !callerHoldsAnyRole(context, roles)) {
    return { allowed: false, reason: 'role', message: `User does not have permission to use tool ${name}.` };
  }

  return {
    allowed: true,
    macro,
    tool,
    roles,
    // The registry's own function, even if an override object carried another.
    component: (found.macro as any).component as Macro<T>,
  };
}

/** `decideMacroRun`, throwing `MacroAccessDenied` on refusal. */
export function authorizeMacroRun<T = unknown>(
  registry: ReadonlyArray<MacroComponentDefinition<unknown>> | null | undefined,
  name: string,
  context: any,
  options: MacroAccessOptions = {},
): MacroAccessGrant<T> {
  const decision = decideMacroRun<T>(registry, name, context, options);
  if (decision.allowed === false) {
    throw new MacroAccessDenied(name, decision.reason, decision.message);
  }
  return decision;
}

/** True when a macro definition would be offered to the caller (same rule, no run). */
export function mayRunMacroDefinition(
  macro: MacroComponentDefinition<unknown>,
  context: any,
  options: Omit<MacroAccessOptions, 'kind'> = {},
): boolean {
  const name = (macro as any)?.name;
  if (!name) return false;
  return decideMacroRun([macro], name, context, { ...options, kind: 'macro' }).allowed;
}
