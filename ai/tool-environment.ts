/**
 * Execution-environment availability for AI tools.
 *
 * A tool declares where it can run:
 *   - `LOCAL`  — only on a local / desktop installation of the server
 *   - `CLOUD`  — only on a hosted (cloud) deployment
 *   - `BOTH`   — every deployment (the default)
 *
 * `runat` (server|client) on a tool answers a different question — who runs it.
 * A server tool can still be local-only, and a client tool can still be cloud-only.
 *
 * The runtime environment is resolved ONCE per call from the same signal the MCP
 * module has always used (`IS_DESKTOP_INSTALL` / `IS_LOCAL_MODE` / electron) so
 * there is a single source of truth for "is this the user's own machine".
 *
 * A tool is allowed in a session when its effective environment is `BOTH`, or
 * equals the runtime environment. Anything else — including an unrecognised
 * value, which is a typo — is dropped at collection time and refused at
 * execution time. Availability is never widened by a bad value.
 */

/** Where a tool may execute. */
export enum ToolEnvironment {
  /** Only when this server is a local / desktop installation. */
  LOCAL = 'LOCAL',
  /** Only when this server is a hosted (cloud) deployment. */
  CLOUD = 'CLOUD',
  /** Available in every deployment. Default. */
  BOTH = 'BOTH',
}

/** Every enum value, in the order they are offered to an administrator. */
export const TOOL_ENVIRONMENT_VALUES: readonly ToolEnvironment[] = [
  ToolEnvironment.LOCAL,
  ToolEnvironment.CLOUD,
  ToolEnvironment.BOTH,
];

/** The default when a tool (and its macro) declares no environment. */
export const DEFAULT_TOOL_ENVIRONMENT: ToolEnvironment = ToolEnvironment.BOTH;

/**
 * Optional diagnostic / test override for the runtime environment.
 * Accepts `LOCAL` or `CLOUD`. Not intended to be set in normal operation — a
 * hosted deployment that wants to strip local-only tools marks them `LOCAL` in
 * `~/.reactor/tools.yaml` or the tool configuration database instead.
 */
export const TOOL_ENVIRONMENT_ENV_KEY = 'REACTOR_TOOL_ENVIRONMENT';

/**
 * True when this server runs on the user's own machine.
 *
 * Same predicate as `ai/macro/mcp/runtime-mode.ts` (which re-exports from here):
 * the explicit flags, or the electron runtime.
 */
export const isLocalMode = (): boolean =>
  process.env.IS_LOCAL_MODE === 'true' ||
  process.env.IS_DESKTOP_INSTALL === 'true' ||
  !!((process.versions as unknown) as Record<string, string | undefined>).electron;

/** Trimmed upper-case text of a value, or undefined when there is nothing to read. */
const upper = (value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined;
  const normalised = String(value).trim().toUpperCase();
  return normalised.length > 0 ? normalised : undefined;
};

/** Coerce any input to a ToolEnvironment, or return the fallback. */
export function normaliseToolEnvironment(
  value: unknown,
  fallback: ToolEnvironment = DEFAULT_TOOL_ENVIRONMENT,
): ToolEnvironment {
  const normalised = upper(value);
  if (normalised === ToolEnvironment.LOCAL) return ToolEnvironment.LOCAL;
  if (normalised === ToolEnvironment.CLOUD) return ToolEnvironment.CLOUD;
  if (normalised === ToolEnvironment.BOTH) return ToolEnvironment.BOTH;
  return fallback;
}

/** Type guard: is this one of the three environment values? */
export function isToolEnvironment(value: unknown): value is ToolEnvironment {
  const normalised = upper(value);
  return normalised === ToolEnvironment.LOCAL
    || normalised === ToolEnvironment.CLOUD
    || normalised === ToolEnvironment.BOTH;
}

/**
 * The environment THIS server process runs in. Always `LOCAL` or `CLOUD` — never
 * `BOTH`. An explicit `REACTOR_TOOL_ENVIRONMENT` wins over auto-detection.
 */
export function getRuntimeEnvironment(): ToolEnvironment {
  const override = upper(process.env[TOOL_ENVIRONMENT_ENV_KEY]);
  if (override === ToolEnvironment.LOCAL) return ToolEnvironment.LOCAL;
  if (override === ToolEnvironment.CLOUD) return ToolEnvironment.CLOUD;
  return isLocalMode() ? ToolEnvironment.LOCAL : ToolEnvironment.CLOUD;
}

/**
 * True when a tool with this environment may run in the given runtime environment.
 *
 * Fail-closed on an unrecognised value: `BOTH` is the only value that means
 * "everywhere", and `LOCAL`/`CLOUD` mean exactly that. A typo (or a value added
 * by a newer release) is refused rather than treated as `BOTH` — an override
 * must never silently broaden availability.
 */
export function isToolEnvironmentAllowed(
  environment: ToolEnvironment | string | undefined | null,
  runtime: ToolEnvironment = getRuntimeEnvironment(),
): boolean {
  const normalised = upper(environment);
  if (normalised === undefined) return true; // nothing declared → no restriction
  if (normalised === ToolEnvironment.BOTH) return true;
  if (normalised === ToolEnvironment.LOCAL || normalised === ToolEnvironment.CLOUD) {
    return normalised === runtime;
  }
  return false;
}

/**
 * Resolve the effective environment of a tool.
 *
 * Precedence: the tool's own `environment`, then the owning macro's environment,
 * then `BOTH`. Macro-level declaration keeps annotation small — every tool a
 * macro exposes inherits its environment unless it says otherwise.
 *
 * A declared but unrecognised value is returned as-is (typed as the enum) so the
 * downstream `isToolEnvironmentAllowed` check refuses it. It is NOT coerced to
 * `BOTH`, which would broaden availability.
 */
export function resolveEffectiveToolEnvironment(
  tool?: { environment?: ToolEnvironment | string | null } | null,
  macro?: { environment?: ToolEnvironment | string | null } | null,
): ToolEnvironment {
  const toolValue = upper(tool?.environment);
  if (toolValue !== undefined) return toolValue as ToolEnvironment;
  const macroValue = upper(macro?.environment);
  if (macroValue !== undefined) return macroValue as ToolEnvironment;
  return DEFAULT_TOOL_ENVIRONMENT;
}

export default ToolEnvironment;
