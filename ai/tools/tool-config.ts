/**
 * Tool configuration overrides.
 *
 * Every tool defines its own default configuration on the definition itself
 * (roles, description, environment, category, …). An administrator may override
 * a subset of those properties without a code change:
 *
 *   1. the operator file `~/.reactor/tools.yaml` (hand-editable, per deployment)
 *   2. the tool configuration database (`reactor_tool_configurations`), managed by
 *      the tool admin UI
 *
 * Precedence: code default < `~/.reactor/tools.yaml` < database.
 *
 * This module is pure: parse/validate the file, merge the layers, and apply the
 * result to a tool or macro definition as a *new* object. It performs no I/O
 * beyond the explicit `loadToolOverridesFile` helper.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';

import type { MacroComponentDefinition, MacroToolDefinition, ToolApprovalMode } from '../openai/types/chat';
import {
  DEFAULT_TOOL_ENVIRONMENT,
  ToolEnvironment,
  normaliseToolEnvironment,
} from '../tool-environment';

/** Bump when the file shape changes incompatibly. */
export const TOOL_CONFIG_VERSION = 1;

/** Optional env var pointing at a non-default tools.yaml location. */
export const TOOL_CONFIG_PATH_ENV_KEY = 'REACTOR_TOOL_CONFIG_PATH';

/** What a single override entry may change. */
export interface ToolOverride {
  /** Execution environment availability. */
  environment?: ToolEnvironment;
  /** Kill switch: a disabled tool is dropped from every session. */
  enabled?: boolean;
  /** Required roles (any of). Empty array = no role restriction. */
  roles?: string[];
  category?: string;
  /** Becomes `function.description` on a tool, `description` on a macro. */
  description?: string;
  /** Becomes `function.icon` on a tool, `icon` on a macro. */
  icon?: string;
  modes?: ToolApprovalMode[];
  safeForAutoExecution?: boolean;
  /** Macro only: a human-readable alias. */
  alias?: string;
  /**
   * Set by `resolveToolOverride`, never read from a source: the access fields the
   * tool configuration file sets for this name. The file only narrows: they are
   * applied on top of the result of the code definition and the database layer
   * (`applyToolOverride`, `effectiveToolAccess`), never in place of it.
   */
  fileFilter?: ToolFileFilter;
}

/** The access fields of the file layer, applied as a filter. */
export interface ToolFileFilter {
  /** `false` turns the definition off; `true` changes nothing. */
  enabled?: boolean;
  /** The narrower of this and the definition's environment applies. */
  environment?: ToolEnvironment;
  /** Intersected with the roles the definition is decided by. */
  roles?: string[];
  /** Intersected with the definition's approval modes. */
  modes?: ToolApprovalMode[];
  /** `false` withholds automatic execution; `true` changes nothing. */
  safeForAutoExecution?: boolean;
}

/** The override fields that decide access; from the file they only narrow. */
export const TOOL_ACCESS_FIELDS: readonly (keyof ToolFileFilter)[] = [
  'enabled', 'environment', 'roles', 'modes', 'safeForAutoExecution',
];

/** The shape of `~/.reactor/tools.yaml`. */
export interface ToolOverridesFile {
  version?: number;
  /** Applies to every tool/macro that has no explicit entry. */
  defaults?: ToolOverride;
  /** Keyed by tool function name (e.g. `shell`, `readFile`). */
  tools?: Record<string, ToolOverride>;
  /** Keyed by macro name (e.g. `playwright`, `shell`). */
  macros?: Record<string, ToolOverride>;
}

export interface ToolConfigLoadResult {
  path: string;
  exists: boolean;
  overrides: ToolOverridesFile;
  warnings: string[];
  /**
   * True when the file could not be read or parsed as a whole (as opposed to a
   * field that was ignored). The caller keeps its last good file layer.
   */
  failed?: boolean;
}

/** The fields an override is allowed to carry (allow-listed on purpose). */
export const TOOL_OVERRIDE_FIELDS: readonly (keyof ToolOverride)[] = [
  'environment', 'enabled', 'roles', 'category', 'description', 'icon', 'modes', 'safeForAutoExecution', 'alias',
];

/**
 * Resolve the path of the operator tool configuration file.
 * `REACTOR_TOOL_CONFIG_PATH` wins; otherwise `~/.reactor/tools.yaml`.
 */
export function toolConfigPath(): string {
  const configured = process.env[TOOL_CONFIG_PATH_ENV_KEY];
  if (configured && configured.trim().length > 0) return path.resolve(configured.trim());
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  return path.join(home, '.reactor', 'tools.yaml');
}

const VALID_MODES: readonly string[] = ['auto', 'safe_auto', 'prompt', 'plan'];

/**
 * Validate one override entry. Returns the cleaned entry and any warnings.
 * Unknown fields are dropped (the allowlist is the point); bad values are dropped
 * individually so one typo does not discard an entire configuration.
 */
export function sanitiseToolOverride(
  raw: unknown,
  label: string,
): { override: ToolOverride; warnings: string[] } {
  const warnings: string[] = [];
  const override: ToolOverride = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`${label}: expected an object — entry ignored.`);
    return { override, warnings };
  }
  const source = raw as Record<string, unknown>;

  for (const key of Object.keys(source)) {
    if (!(TOOL_OVERRIDE_FIELDS as readonly string[]).includes(key)) {
      warnings.push(`${label}: unknown field "${key}" ignored.`);
    }
  }

  if (source.environment !== undefined) {
    const value = String(source.environment).trim().toUpperCase();
    if (value === ToolEnvironment.LOCAL || value === ToolEnvironment.CLOUD || value === ToolEnvironment.BOTH) {
      override.environment = value as ToolEnvironment;
    } else {
      warnings.push(`${label}: invalid environment "${source.environment}" ignored.`);
    }
  }

  if (source.enabled !== undefined) {
    if (typeof source.enabled === 'boolean') override.enabled = source.enabled;
    else warnings.push(`${label}: "enabled" must be a boolean — ignored.`);
  }

  if (source.roles !== undefined) {
    if (Array.isArray(source.roles) && source.roles.every((r) => typeof r === 'string')) {
      override.roles = (source.roles as string[]).map((r) => r.trim()).filter((r) => r.length > 0);
    } else {
      warnings.push(`${label}: "roles" must be an array of strings — ignored.`);
    }
  }

  if (source.category !== undefined) {
    if (typeof source.category === 'string') override.category = source.category;
    else warnings.push(`${label}: "category" must be a string — ignored.`);
  }

  if (source.description !== undefined) {
    if (typeof source.description === 'string') override.description = source.description;
    else warnings.push(`${label}: "description" must be a string — ignored.`);
  }

  if (source.icon !== undefined) {
    if (typeof source.icon === 'string') override.icon = source.icon;
    else warnings.push(`${label}: "icon" must be a string — ignored.`);
  }

  if (source.modes !== undefined) {
    if (Array.isArray(source.modes) && source.modes.length === 0) {
      // An empty list would mean "no approval mode"; it is never stored or applied.
      // Leaving the field unset keeps the definition's own modes.
    } else if (Array.isArray(source.modes) && source.modes.every((m) => typeof m === 'string' && VALID_MODES.includes(m))) {
      override.modes = source.modes as ToolApprovalMode[];
    } else {
      warnings.push(`${label}: "modes" must be an array drawn from ${VALID_MODES.join(', ')} — ignored.`);
    }
  }

  if (source.safeForAutoExecution !== undefined) {
    if (typeof source.safeForAutoExecution === 'boolean') override.safeForAutoExecution = source.safeForAutoExecution;
    else warnings.push(`${label}: "safeForAutoExecution" must be a boolean — ignored.`);
  }

  if (source.alias !== undefined) {
    if (typeof source.alias === 'string') override.alias = source.alias;
    else warnings.push(`${label}: "alias" must be a string — ignored.`);
  }

  return { override, warnings };
}

function sanitiseOverrideMap(
  raw: unknown,
  prefix: string,
  warnings: string[],
): Record<string, ToolOverride> {
  const result: Record<string, ToolOverride> = {};
  if (raw === undefined || raw === null) return result;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`${prefix}: expected a mapping of name → override — ignored.`);
    return result;
  }
  for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
    const { override, warnings: entryWarnings } = sanitiseToolOverride(entry, `${prefix}.${name}`);
    warnings.push(...entryWarnings);
    if (Object.keys(override).length > 0) result[name] = override;
  }
  return result;
}

/** Parse and validate the YAML text of a tools.yaml file. Never throws. */
export function parseToolOverridesYaml(
  text: string,
  sourceLabel = 'tools.yaml',
): { overrides: ToolOverridesFile; warnings: string[]; failed?: boolean } {
  const warnings: string[] = [];
  let raw: unknown;
  try {
    raw = yaml.load(text);
  } catch (error: any) {
    warnings.push(`${sourceLabel}: could not be parsed (${error?.message || error}).`);
    return { overrides: { tools: {}, macros: {} }, warnings, failed: true };
  }

  if (raw === null || raw === undefined) return { overrides: { tools: {}, macros: {} }, warnings };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`${sourceLabel}: expected a mapping at the top level.`);
    return { overrides: { tools: {}, macros: {} }, warnings, failed: true };
  }

  const source = raw as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!['version', 'defaults', 'tools', 'macros'].includes(key)) {
      warnings.push(`${sourceLabel}: unknown top-level field "${key}" ignored.`);
    }
  }

  if (source.version !== undefined && Number(source.version) !== TOOL_CONFIG_VERSION) {
    warnings.push(`${sourceLabel}: version ${source.version} is newer or older than expected (${TOOL_CONFIG_VERSION}); fields are validated individually.`);
  }

  let defaults: ToolOverride | undefined;
  if (source.defaults !== undefined) {
    const sanitised = sanitiseToolOverride(source.defaults, `${sourceLabel}.defaults`);
    warnings.push(...sanitised.warnings);
    if (Object.keys(sanitised.override).length > 0) defaults = sanitised.override;
  }

  return {
    overrides: {
      version: TOOL_CONFIG_VERSION,
      ...(defaults ? { defaults } : {}),
      tools: sanitiseOverrideMap(source.tools, `${sourceLabel}.tools`, warnings),
      macros: sanitiseOverrideMap(source.macros, `${sourceLabel}.macros`, warnings),
    },
    warnings,
  };
}

/** Read and validate the operator tools.yaml file. Missing file = no overrides. */
export function loadToolOverridesFile(filePath: string = toolConfigPath()): ToolConfigLoadResult {
  try {
    if (!fs.existsSync(filePath)) {
      return { path: filePath, exists: false, overrides: { tools: {}, macros: {} }, warnings: [] };
    }
    const text = fs.readFileSync(filePath, 'utf8');
    const parsed = parseToolOverridesYaml(text, path.basename(filePath));
    return { path: filePath, exists: true, overrides: parsed.overrides, warnings: parsed.warnings, ...(parsed.failed ? { failed: true } : {}) };
  } catch (error: any) {
    return {
      path: filePath,
      exists: false,
      overrides: { tools: {}, macros: {} },
      warnings: [`Could not read the tool configuration file: ${error?.message || error}`],
      failed: true,
    };
  }
}

/** Field-by-field merge; later sources win. */
export function mergeToolOverrides(
  ...sources: (ToolOverride | undefined | null)[]
): ToolOverride | undefined {
  let result: ToolOverride | undefined;
  for (const source of sources) {
    if (!source) continue;
    result = { ...(result || {}) };
    for (const key of TOOL_OVERRIDE_FIELDS) {
      const value = source[key];
      if (value !== undefined) {
        (result as any)[key] = value;
      }
    }
  }
  return result && Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Resolve the effective override for a tool or macro from the merged layers:
 * file defaults → file entry → database entry.
 */
/** The key a database override is indexed under. A tool and its same-named macro
 * (e.g. the `shell` tool and the `shell` macro) are distinct records. */
export function databaseOverrideKey(kind: 'tool' | 'macro', name: string): string {
  return `${kind}:${name}`;
}

/**
 * Resolve the effective override for a tool or macro from the merged layers:
 * file defaults → file entry → database entry.
 */
export function resolveToolOverride(
  name: string,
  kind: 'tool' | 'macro',
  fileOverrides?: ToolOverridesFile | null,
  databaseOverrides?: Record<string, ToolOverride> | null,
): ToolOverride | undefined {
  const fileEntry = kind === 'tool' ? fileOverrides?.tools?.[name] : fileOverrides?.macros?.[name];
  const databaseEntry = databaseOverrides?.[databaseOverrideKey(kind, name)];
  const fromFile = mergeToolOverrides(fileOverrides?.defaults, fileEntry);
  // Descriptive fields: the database wins over the file. Access fields: the
  // database replaces the definition's values, and the file only filters.
  const descriptive: ToolOverride | undefined = fromFile ? { ...fromFile } : undefined;
  if (descriptive) for (const field of TOOL_ACCESS_FIELDS) delete (descriptive as any)[field];
  const merged: ToolOverride = mergeToolOverrides(descriptive, databaseEntry) || {};
  const filter = fileFilterOf(fromFile);
  if (filter) merged.fileFilter = filter;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * The merged override as the administrator's view shows it: file defaults, then
 * the file entry, then the database entry, field by field.
 */
export function resolveToolOverrideForView(
  name: string,
  kind: 'tool' | 'macro',
  fileOverrides?: ToolOverridesFile | null,
  databaseOverrides?: Record<string, ToolOverride> | null,
): ToolOverride | undefined {
  const fileEntry = kind === 'tool' ? fileOverrides?.tools?.[name] : fileOverrides?.macros?.[name];
  const databaseEntry = databaseOverrides?.[databaseOverrideKey(kind, name)];
  return mergeToolOverrides(fileOverrides?.defaults, fileEntry, databaseEntry);
}

/** The access fields a file override sets, as a filter (undefined when none). */
function fileFilterOf(fromFile: ToolOverride | undefined): ToolFileFilter | undefined {
  if (!fromFile) return undefined;
  const filter: ToolFileFilter = {};
  if (fromFile.enabled === false) filter.enabled = false;
  if (fromFile.safeForAutoExecution === false) filter.safeForAutoExecution = false;
  if (fromFile.environment !== undefined) {
    filter.environment = normaliseToolEnvironment(fromFile.environment, DEFAULT_TOOL_ENVIRONMENT);
  }
  const roles = Array.isArray(fromFile.roles)
    ? fromFile.roles.filter((role) => typeof role === 'string' && role.trim().length > 0)
    : [];
  // An empty roles list in the file changes nothing.
  if (roles.length > 0) filter.roles = roles;
  if (Array.isArray(fromFile.modes) && fromFile.modes.length > 0) filter.modes = [...fromFile.modes];
  return Object.keys(filter).length > 0 ? filter : undefined;
}

/**
 * The definition's approval modes after a file filter: the intersection.
 * `undefined` modes mean every mode. Returns `null` when no mode is left: the
 * definition is then turned off, so an empty list is never produced.
 */
function filteredModes(current: ToolApprovalMode[] | undefined, filter: ToolApprovalMode[] | undefined): ToolApprovalMode[] | undefined | null {
  if (!filter) return current;
  const base: readonly string[] = Array.isArray(current) && current.length > 0 ? current : VALID_MODES;
  const left = base.filter((mode) => (filter as string[]).includes(mode)) as ToolApprovalMode[];
  return left.length > 0 ? left : null;
}

/** Apply an override to a tool definition, returning a new object. */
export function applyToolOverride(
  tool: MacroToolDefinition,
  override?: ToolOverride | null,
): MacroToolDefinition {
  if (!tool || !override) return tool;
  const next: MacroToolDefinition = { ...tool };

  if (override.environment !== undefined) {
    next.environment = normaliseToolEnvironment(override.environment, DEFAULT_TOOL_ENVIRONMENT);
  }
  if (override.enabled !== undefined) next.enabled = override.enabled;
  if (override.roles !== undefined) next.roles = [...override.roles];
  if (override.category !== undefined) next.category = override.category;
  if (override.modes !== undefined) next.modes = [...override.modes];
  if (override.safeForAutoExecution !== undefined) next.safeForAutoExecution = override.safeForAutoExecution;

  if (override.description !== undefined || override.icon !== undefined) {
    next.function = {
      ...tool.function,
      ...(override.description !== undefined ? { description: override.description } : {}),
      ...(override.icon !== undefined ? { icon: override.icon } : {}),
    };
  }

  return applyFileFilter(next, override.fileFilter, true);
}

/**
 * Applies the file layer's filter to a definition that already carries the
 * database layer. Fields that belong to the definition alone are narrowed here:
 * `enabled` and `safeForAutoExecution` are "and", modes are the intersection.
 * Environment and roles can be inherited from the owning macro, so they are
 * narrowed where tool and macro meet (`effectiveToolAccess`); the filter is kept
 * on the definition for that.
 */
function applyFileFilter<T extends Record<string, any>>(definition: T, filter: ToolFileFilter | undefined, isTool: boolean): T {
  if (!filter) return definition;
  const next: any = definition;
  if (filter.enabled === false) next.enabled = false;
  if (isTool) {
    if (filter.safeForAutoExecution === false) next.safeForAutoExecution = false;
    const modes = filteredModes(next.modes, filter.modes);
    if (modes === null) next.enabled = false;
    else if (modes !== undefined) next.modes = [...modes];
  }
  next.fileFilter = { ...filter };
  return next as T;
}

/** Apply an override to a macro definition, returning a new object. */
export function applyMacroOverride<TMacro>(
  macro: MacroComponentDefinition<TMacro>,
  override?: ToolOverride | null,
): MacroComponentDefinition<TMacro> {
  if (!macro || !override) return macro;
  const next: any = { ...macro };

  if (override.environment !== undefined) {
    next.environment = normaliseToolEnvironment(override.environment, DEFAULT_TOOL_ENVIRONMENT);
  }
  if (override.enabled !== undefined) next.enabled = override.enabled;
  if (override.roles !== undefined) next.roles = [...override.roles];
  if (override.category !== undefined) next.category = override.category;
  if (override.description !== undefined) next.description = override.description;
  if (override.icon !== undefined) next.icon = override.icon;
  if (override.alias !== undefined) next.alias = override.alias;

  return applyFileFilter(next, override.fileFilter, false) as MacroComponentDefinition<TMacro>;
}

/** True when the override carries at least one allow-listed field. */
export function hasOverrideFields(override?: ToolOverride | null): boolean {
  if (!override) return false;
  return TOOL_OVERRIDE_FIELDS.some((field) => override[field] !== undefined);
}
