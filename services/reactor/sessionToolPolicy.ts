/**
 * Session tool policy — the single place that decides whether a tool may be
 * offered to a user session (and executed on it).
 *
 * Two independent gates:
 *
 *   1. **Environment** — a tool whose effective environment is `LOCAL`/`CLOUD`
 *      is only offered on that runtime environment (`BOTH` always passes).
 *   2. **Roles** — when a tool (or its owning macro) names roles, the caller
 *      must hold at least one of them. No roles means no restriction.
 *
 * Used at every collection point (`collectMacrosAndTools`, `syncClientCapabilities`,
 * `updateChatTools`, `ToolkitMacro`, `loadChatState`) and mirrored by the
 * execution guard in `ReactorConversationService.executeMacro` /
 * `ReactorMacroService.executeTool`.
 *
 * Pure functions — no I/O, no service lookups — so they are trivially testable.
 */
import type { MacroComponentDefinition, MacroToolDefinition } from '../../ai/openai/types/chat';
import {
  DEFAULT_TOOL_ENVIRONMENT,
  ToolEnvironment,
  isToolEnvironmentAllowed,
  normaliseToolEnvironment,
  resolveEffectiveToolEnvironment,
} from '../../ai/tool-environment';

export interface ToolPolicyOptions {
  /** Defaults to `getRuntimeEnvironment()`. */
  runtimeEnvironment?: ToolEnvironment;
  /** The caller's role check, e.g. `(roles) => context.hasAnyRole(roles)`. */
  hasAnyRole?: (roles: string[]) => boolean;
  /** Owning macros, so a tool inherits its macro's roles / environment when it declares none. */
  macros?: Partial<MacroComponentDefinition<unknown>>[];
}

export type ToolPolicyReason = 'environment' | 'role' | 'disabled';

export interface ToolPolicyVerdict {
  allowed: boolean;
  reason?: ToolPolicyReason;
}

/** Normalise a roles field to a string[] (undefined when not a non-empty list). */
export function normaliseRoles(roles: unknown): string[] | undefined {
  if (!Array.isArray(roles)) return undefined;
  const list = roles.filter((r): r is string => typeof r === 'string' && r.trim().length > 0);
  return list.length > 0 ? list : undefined;
}

/** True when the caller satisfies a role list. No roles = allowed; a role list with no checker is denied. */
export function hasRequiredRole(
  roles: unknown,
  hasAnyRole?: (roles: string[]) => boolean,
): boolean {
  const required = normaliseRoles(roles);
  if (!required) return true;
  // Fail closed: with no role checker there is no way to know the caller holds the
  // role. Returning true here silently admitted every role-gated tool.
  if (typeof hasAnyRole !== 'function') return false;
  try {
    return hasAnyRole(required) === true;
  } catch {
    // An anonymous/passport context's hasRole can throw. Fail closed.
    return false;
  }
}

/**
 * What a tool (or a macro, when `tool` is left out) allows once every layer is
 * applied. The code definition and the database layer are already on the
 * definitions; the file layer's filter (`fileFilter`, from the tool
 * configuration service) narrows the result here, because a tool inherits its
 * environment and roles from its macro:
 *
 *  - enabled: every definition and every filter must allow it;
 *  - environment: the narrower of the definition's and each filter's; `null`
 *    when they do not overlap;
 *  - roles: the roles the definition is decided by (the tool's, else its
 *    macro's), intersected with each filter's roles. `declared` is false when
 *    no definition declares roles; `roles` is then the filters' roles, if any.
 *
 * The offer to a session and the run decision (`macroAccess.ts`) both use this.
 */
export interface EffectiveToolAccess {
  enabled: boolean;
  environment: ToolEnvironment | null;
  declared: boolean;
  /** Undefined: no role list applies. An empty list: no role is left. */
  roles?: string[];
}

function narrowerEnvironment(current: ToolEnvironment | null, filter: unknown): ToolEnvironment | null {
  if (current === null || filter === undefined || filter === null) return current;
  const a = normaliseToolEnvironment(current, DEFAULT_TOOL_ENVIRONMENT);
  const b = normaliseToolEnvironment(filter as any, DEFAULT_TOOL_ENVIRONMENT);
  if (a === ToolEnvironment.BOTH) return b;
  if (b === ToolEnvironment.BOTH || a === b) return a;
  return null;
}

export function effectiveToolAccess(
  tool: Partial<MacroToolDefinition> | undefined | null,
  macro: Partial<MacroComponentDefinition<unknown>> | undefined | null,
): EffectiveToolAccess {
  const filters = [(tool as any)?.fileFilter, (macro as any)?.fileFilter].filter(Boolean);
  const enabled = (tool as any)?.enabled !== false
    && (macro as any)?.enabled !== false
    && filters.every((filter: any) => filter.enabled !== false);

  let environment: ToolEnvironment | null = resolveEffectiveToolEnvironment(tool as any, macro as any);
  for (const filter of filters) environment = narrowerEnvironment(environment, filter.environment);

  const declaredRoles = normaliseRoles((tool as any)?.roles) || normaliseRoles((macro as any)?.roles);
  let roles: string[] | undefined = declaredRoles ? [...declaredRoles] : undefined;
  for (const filter of filters) {
    const narrowing = normaliseRoles(filter.roles);
    if (!narrowing) continue;
    roles = roles === undefined ? [...narrowing] : roles.filter((role) => narrowing.includes(role));
  }

  return { enabled, environment, declared: declaredRoles !== undefined, roles };
}

export function toolNameOf(tool: MacroToolDefinition | Partial<MacroToolDefinition> | undefined): string | undefined {
  return (tool as any)?.function?.name || (tool as any)?.name;
}

/** Index the owning macro of each tool name it declares. */
export function buildToolMacroIndex(
  macros: Partial<MacroComponentDefinition<unknown>>[] | undefined,
): Map<string, Partial<MacroComponentDefinition<unknown>>> {
  const index = new Map<string, Partial<MacroComponentDefinition<unknown>>>();
  for (const macro of macros || []) {
    for (const tool of (macro as any)?.tools || []) {
      const name = toolNameOf(tool);
      if (name && !index.has(name)) index.set(name, macro);
    }
  }
  return index;
}

function owningMacro(
  toolName: string | undefined,
  options: ToolPolicyOptions,
  index?: Map<string, Partial<MacroComponentDefinition<unknown>>>,
): Partial<MacroComponentDefinition<unknown>> | undefined {
  if (!toolName) return undefined;
  const map = index || buildToolMacroIndex(options.macros);
  return map.get(toolName);
}

/**
 * Evaluate a tool against both gates. Returns the reason on refusal so callers can
 * log something useful ("dropped: environment LOCAL on CLOUD").
 */
export function evaluateToolPolicy(
  tool: Partial<MacroToolDefinition>,
  options: ToolPolicyOptions = {},
  macroIndex?: Map<string, Partial<MacroComponentDefinition<unknown>>>,
): ToolPolicyVerdict {
  const name = toolNameOf(tool);
  const macro = owningMacro(name, options, macroIndex);
  // The same result the run decision uses: a tool of a disabled macro does not run.
  return verdictFor(effectiveToolAccess(tool, macro), options);
}

function verdictFor(access: EffectiveToolAccess, options: ToolPolicyOptions): ToolPolicyVerdict {
  if (!access.enabled) return { allowed: false, reason: 'disabled' };
  if (access.environment === null || !isToolEnvironmentAllowed(access.environment, options.runtimeEnvironment)) {
    return { allowed: false, reason: 'environment' };
  }
  if (access.roles !== undefined && access.roles.length === 0) return { allowed: false, reason: 'role' };
  if (!hasRequiredRole(access.roles, options.hasAnyRole)) {
    return { allowed: false, reason: 'role' };
  }
  return { allowed: true };
}

/** Evaluate a macro definition against both gates. */
export function evaluateMacroPolicy(
  macro: Partial<MacroComponentDefinition<unknown>>,
  options: ToolPolicyOptions = {},
): ToolPolicyVerdict {
  return verdictFor(effectiveToolAccess(undefined, macro), options);
}

/** Filter tools, optionally collecting the names that were dropped and why. */
export function filterToolsForPolicy<T extends Partial<MacroToolDefinition>>(
  tools: T[] | undefined | null,
  options: ToolPolicyOptions = {},
  dropped?: { name?: string; reason: ToolPolicyReason }[],
): T[] {
  if (!Array.isArray(tools)) return [];
  const macroIndex = buildToolMacroIndex(options.macros);
  const kept: T[] = [];
  for (const tool of tools) {
    const verdict = evaluateToolPolicy(tool, options, macroIndex);
    if (verdict.allowed) {
      kept.push(tool);
    } else if (dropped) {
      dropped.push({ name: toolNameOf(tool), reason: verdict.reason });
    }
  }
  return kept;
}

/** Filter macros, optionally collecting the names that were dropped and why. */
export function filterMacrosForPolicy<T extends Partial<MacroComponentDefinition<unknown>>>(
  macros: T[] | undefined | null,
  options: ToolPolicyOptions = {},
  dropped?: { name?: string; reason: ToolPolicyReason }[],
): T[] {
  if (!Array.isArray(macros)) return [];
  const kept: T[] = [];
  for (const macro of macros) {
    const verdict = evaluateMacroPolicy(macro, options);
    if (verdict.allowed) {
      kept.push(macro);
    } else if (dropped) {
      dropped.push({ name: (macro as any)?.name || (macro as any)?.alias, reason: verdict.reason });
    }
  }
  return kept;
}

/**
 * Build policy options from a request context. `hasAnyRole` is guarded: the
 * anonymous fallback user's `hasRole` can throw.
 */
export function toolPolicyFromContext(
  context: any,
  extras: Pick<ToolPolicyOptions, 'macros' | 'runtimeEnvironment'> = {},
): ToolPolicyOptions {
  return {
    ...extras,
    hasAnyRole: (roles: string[]): boolean => {
      if (!context || typeof context.hasAnyRole !== 'function') return false;
      try {
        return context.hasAnyRole(roles) === true;
      } catch {
        return false;
      }
    },
  };
}
