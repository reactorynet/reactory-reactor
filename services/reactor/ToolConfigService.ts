import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { service } from '@reactory/server-core/application/decorators/service';
import Reactory from '@reactorynet/reactory-core';

import ToolConfigurationModel from '../../models/ToolConfiguration';
import {
  TOOL_OVERRIDE_FIELDS,
  ToolOverride,
  ToolOverridesFile,
  applyMacroOverride,
  applyToolOverride,
  databaseOverrideKey,
  hasOverrideFields,
  loadToolOverridesFile,
  resolveToolOverride,
  sanitiseToolOverride,
  toolConfigPath,
} from '../../ai/tools/tool-config';
import {
  ToolEnvironment,
  getRuntimeEnvironment,
  isToolEnvironmentAllowed,
} from '../../ai/tool-environment';
import {
  MacroComponentDefinition,
  MacroToolDefinition,
} from '../../ai/openai/types/chat';
import type PersonaLoaderService from '../../ai/persona/loader/persona-loader';

/** The wire view an administrator sees for one tool or macro configuration. */
export interface IToolConfigurationView {
  name: string;
  kind: 'tool' | 'macro';
  /** Owning macro name (tools only). */
  macro?: string;
  category?: string;
  description?: string;
  icon?: string;
  runat?: string;
  /** Environment on the code definition (before overrides). */
  defaultEnvironment: ToolEnvironment;
  /** Environment after overrides. */
  environment: ToolEnvironment;
  /** Roles on the code definition (before overrides). */
  defaultRoles: string[];
  roles: string[];
  defaultEnabled: boolean;
  enabled: boolean;
  modes?: string[];
  safeForAutoExecution?: boolean;
  /** True when this tool/macro can be used in the running environment right now. */
  available: boolean;
  /** Which fields are overridden (merged from both layers). */
  overriddenFields: string[];
  /** Where the effective override came from. */
  source: 'default' | 'yaml' | 'database';
  /** The merged effective override. */
  override: ToolOverride;
}

/** What the admin screen needs to explain where configuration comes from. */
export interface IToolConfigStoreInfo {
  /** Display form of the YAML path — never an absolute server path. */
  yamlPath: string;
  yamlExists: boolean;
  databaseCollection: string;
  databaseCount: number;
  /**
   * True when the last database read failed. The last known good overrides are
   * kept in force — the store never silently drops a kill switch.
   */
  databaseDegraded: boolean;
  databaseDegradedReason?: string;
  runtimeEnvironment: ToolEnvironment;
  loadedAt?: Date;
  warnings: string[];
}

const DATABASE_COLLECTION = 'reactor_tool_configurations';

/** How long a YAML stat result is reused before the file is checked again. */
const YAML_STAT_TTL_MS = 2000;

/**
 * `ToolConfigService` — owns the effective tool configuration.
 *
 * Reads two override layers and merges them (database wins over `tools.yaml`,
 * file defaults first, then the per-name file entry):
 *
 *   code definition  <  ~/.reactor/tools.yaml  <  database
 *
 * A snapshot is held in memory so the (synchronous) registry read paths —
 * `PersonaLoaderService.resolveTools`, session collection — can apply overrides
 * without awaiting. `refresh()` reloads the snapshot: on startup, before an
 * admin mutation, and whenever the YAML file's mtime changes (checked behind a
 * short TTL so a read path does not stat the filesystem per tool). An admin
 * mutation also repopulates the persona loader's registries.
 */
@service({
  id: 'reactor.ToolConfigService@1.0.0',
  nameSpace: 'reactor',
  name: 'ToolConfigService',
  version: '1.0.0',
  description: 'Loads, merges and persists tool configuration overrides from ~/.reactor/tools.yaml and the database',
  serviceType: 'ai',
  lifeCycle: 'singleton',
})
class ToolConfigService implements Reactory.Service.IReactoryService {
  nameSpace: string = 'reactor';
  name: string = 'ToolConfigService';
  version: string = '1.0.0';
  description?: string = 'Loads, merges and persists tool configuration overrides from ~/.reactor/tools.yaml and the database';
  context: Reactory.Server.IReactoryContext;

  private fileOverrides: ToolOverridesFile = { tools: {}, macros: {} };
  private databaseOverrides: Record<string, ToolOverride> = {};
  private databaseDegraded = false;
  private databaseDegradedReason?: string;
  private yamlPath: string = toolConfigPath();
  private yamlExists = false;
  private yamlMtimeMs: number | undefined;
  private lastYamlStatAt = 0;
  private warnings: string[] = [];
  private loadedAt?: Date;
  private loaded = false;

  constructor(props: Reactory.Service.IReactoryServiceProps, context: Reactory.Server.IReactoryContext) {
    this.context = context;
  }

  toString?(includeVersion?: boolean): string {
    return `${this.nameSpace}.${this.name}${includeVersion ? `@${this.version}` : ''}`;
  }

  getExecutionContext(): Reactory.Server.IReactoryContext {
    return this.context;
  }

  setExecutionContext(context: Reactory.Server.IReactoryContext): void {
    this.context = context;
  }

  async onStartup(): Promise<void> {
    try {
      await this.dropLegacyNameIndex();
      await this.refresh();
      this.context?.log?.(
        `ToolConfigService ${this.context?.colors?.green ? this.context.colors.green('STARTUP OKAY') : 'startup okay'} — ` +
        `${this.yamlExists ? 'tools.yaml loaded' : 'tools.yaml absent'}, ${Object.keys(this.databaseOverrides).length} database override(s)`,
        null, 'info', 'reactor.ToolConfigService',
      );
    } catch (error: any) {
      // Never block startup over tool configuration.
      this.warnings.push(`ToolConfigService startup refresh failed: ${error?.message || error}`);
      this.context?.warn?.(`ToolConfigService startup refresh failed: ${error?.message || error}`, null, 'reactor.ToolConfigService');
    }
  }

  /**
   * Drop the legacy `name`-only unique index if a database was created by the
   * first revision of this model. The record key is (name, kind): the catalog has
   * tool/macro name collisions (http, get, post, …) and each needs its own row.
   * Safe to run repeatedly; a missing collection is ignored.
   */
  private async dropLegacyNameIndex(): Promise<void> {
    try {
      const collection = (ToolConfigurationModel as any).collection;
      if (!collection || typeof collection.indexes !== 'function') return;
      const indexes: any[] = await collection.indexes();
      const legacy = indexes.find((index) => index?.name === 'name_1' && index?.unique === true);
      if (!legacy) return;
      await collection.dropIndex('name_1');
      this.context?.warn?.(
        'ToolConfigService: dropped the legacy name-only unique index on reactor_tool_configurations; overrides are keyed by (name, kind).',
        null, 'reactor.ToolConfigService',
      );
    } catch {
      // No collection yet (fresh database) or no permission to inspect indexes.
    }
  }

  // ─── Snapshot loading ────────────────────────────────────────────────

  /** Reload both layers into the in-memory snapshot. */
  async refresh(): Promise<void> {
    this.loadFileLayer();
    const { overrides, ok } = await this.readDatabaseOverrides();
    if (ok) {
      this.databaseOverrides = overrides;
      this.databaseDegraded = false;
      this.databaseDegradedReason = undefined;
    } else {
      // Keep the last known good snapshot. Replacing it with {} would silently
      // drop every database kill switch and role narrowing until the next
      // successful refresh.
      this.databaseDegraded = true;
      this.databaseDegradedReason = 'database read failed — last known good overrides retained';
    }
    this.loaded = true;
    this.loadedAt = new Date();
  }

  /** Load the YAML layer (sync; records warnings). */
  private loadFileLayer(): void {
    this.yamlPath = toolConfigPath();
    const result = loadToolOverridesFile(this.yamlPath);
    this.fileOverrides = result.overrides;
    this.yamlExists = result.exists;
    this.warnings = result.warnings || [];
    try {
      this.yamlMtimeMs = result.exists ? fs.statSync(this.yamlPath).mtimeMs : undefined;
    } catch {
      this.yamlMtimeMs = undefined;
    }
    this.lastYamlStatAt = Date.now();
  }

  /**
   * Reload the YAML layer when the file changed since it was last read. The
   * stat is behind a short TTL: a collection path resolves many tools per turn
   * and must not do a synchronous filesystem call for each one.
   */
  private refreshFileIfChanged(): void {
    const now = Date.now();
    if (now - this.lastYamlStatAt < YAML_STAT_TTL_MS) return;
    this.lastYamlStatAt = now;
    try {
      const currentPath = toolConfigPath();
      if (currentPath !== this.yamlPath) {
        this.loadFileLayer();
        return;
      }
      const stat = fs.existsSync(currentPath) ? fs.statSync(currentPath) : undefined;
      if ((stat?.mtimeMs ?? undefined) !== this.yamlMtimeMs) {
        this.loadFileLayer();
      }
    } catch {
      // A stat failure must not break a read path.
    }
  }

  private async readDatabaseOverrides(): Promise<{ overrides: Record<string, ToolOverride>; ok: boolean }> {
    const result: Record<string, ToolOverride> = {};
    try {
      const docs: any[] = await (ToolConfigurationModel as any).find({}).lean();
      for (const doc of docs || []) {
        if (!doc?.name) continue;
        const { override, warnings } = sanitiseToolOverride(doc, `database.${doc.name}`);
        for (const warning of warnings) this.warnings.push(warning);
        const kind: 'tool' | 'macro' = doc.kind === 'macro' ? 'macro' : 'tool';
        if (hasOverrideFields(override)) result[databaseOverrideKey(kind, doc.name)] = override;
      }
      return { overrides: result, ok: true };
    } catch (error: any) {
      const message = `ToolConfigService: could not read database overrides: ${error?.message || error}`;
      this.warnings.push(message);
      this.context?.error?.(message, { error }, 'reactor.ToolConfigService');
      return { overrides: {}, ok: false };
    }
  }

  // ─── Effective configuration (sync accessors) ────────────────────────

  getFileOverrides(): ToolOverridesFile {
    this.refreshFileIfChanged();
    return this.fileOverrides;
  }

  getDatabaseOverrides(): Record<string, ToolOverride> {
    return this.databaseOverrides;
  }

  /** The merged override for a tool or macro name (file defaults → file entry → database). */
  getOverride(name: string, kind: 'tool' | 'macro' = 'tool'): ToolOverride | undefined {
    this.refreshFileIfChanged();
    return resolveToolOverride(name, kind, this.fileOverrides, this.databaseOverrides);
  }

  /** Apply the effective override to a tool definition. Returns a new object. */
  getEffectiveTool(tool: MacroToolDefinition): MacroToolDefinition {
    if (!tool) return tool;
    const name = tool.function?.name || (tool as any)?.name;
    if (!name) return tool;
    return applyToolOverride(tool, this.getOverride(name, 'tool'));
  }

  /** Apply the effective override to a macro definition. Returns a new object. */
  getEffectiveMacro<TMacro>(macro: MacroComponentDefinition<TMacro>): MacroComponentDefinition<TMacro> {
    if (!macro) return macro;
    const name = (macro as any).name;
    if (!name) return macro;
    return applyMacroOverride(macro, this.getOverride(name, 'macro'));
  }

  getEffectiveTools(tools: MacroToolDefinition[]): MacroToolDefinition[] {
    if (!Array.isArray(tools)) return [];
    return tools.map((tool) => this.getEffectiveTool(tool));
  }

  getEffectiveMacros<TMacro>(macros: MacroComponentDefinition<TMacro>[]): MacroComponentDefinition<TMacro>[] {
    if (!Array.isArray(macros)) return [];
    return macros.map((macro) => this.getEffectiveMacro(macro));
  }

  /** True when a tool may be used in this runtime environment (environment + enabled). */
  isAvailable(tool: Partial<MacroToolDefinition> | undefined | null): boolean {
    if (!tool) return false;
    if (tool.enabled === false) return false;
    return isToolEnvironmentAllowed(tool.environment as ToolEnvironment | undefined, getRuntimeEnvironment());
  }

  /** A path that can be shown to a caller: never the server's absolute filesystem path. */
  private displayYamlPath(): string {
    try {
      const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
      const defaultPath = path.join(home, '.reactor', 'tools.yaml');
      if (path.resolve(this.yamlPath) === path.resolve(defaultPath)) return '~/.reactor/tools.yaml';
      return path.basename(this.yamlPath) || 'tools.yaml';
    } catch {
      return 'tools.yaml';
    }
  }

  getStoreInfo(): IToolConfigStoreInfo {
    return {
      yamlPath: this.displayYamlPath(),
      yamlExists: this.yamlExists,
      databaseCollection: DATABASE_COLLECTION,
      databaseCount: Object.keys(this.databaseOverrides).length,
      databaseDegraded: this.databaseDegraded,
      ...(this.databaseDegradedReason ? { databaseDegradedReason: this.databaseDegradedReason } : {}),
      runtimeEnvironment: getRuntimeEnvironment(),
      loadedAt: this.loadedAt,
      warnings: [...this.warnings],
    };
  }

  // ─── Admin view ──────────────────────────────────────────────────────

  private personaLoader(): any {
    try {
      return this.context?.getService?.('reactor.PersonaLoaderService@1.0.0') as PersonaLoaderService | undefined;
    } catch {
      return undefined;
    }
  }

  private buildView(
    name: string,
    kind: 'tool' | 'macro',
    definition: Partial<MacroToolDefinition> | Partial<MacroComponentDefinition<unknown>>,
    macroName?: string,
  ): IToolConfigurationView {
    this.refreshFileIfChanged();
    const merged = resolveToolOverride(name, kind, this.fileOverrides, this.databaseOverrides) || {};
    const fileEntry = kind === 'tool' ? this.fileOverrides.tools?.[name] : this.fileOverrides.macros?.[name];
    const dbEntry = this.databaseOverrides[databaseOverrideKey(kind, name)];

    const defaultEnvironment = (definition as any)?.environment || ToolEnvironment.BOTH;
    const environment = merged.environment || defaultEnvironment;
    const defaultRoles = Array.isArray((definition as any)?.roles) ? [...(definition as any).roles] : [];
    const roles = merged.roles !== undefined ? [...merged.roles] : defaultRoles;
    const enabled = merged.enabled !== undefined ? merged.enabled : (definition as any)?.enabled !== false;
    const description = merged.description !== undefined
      ? merged.description
      : ((definition as any)?.function?.description ?? (definition as any)?.description);
    const icon = merged.icon !== undefined
      ? merged.icon
      : ((definition as any)?.function?.icon ?? (definition as any)?.icon);

    const overriddenFields = TOOL_OVERRIDE_FIELDS.filter((field) => merged[field] !== undefined);
    const source: IToolConfigurationView['source'] = dbEntry && Object.keys(dbEntry).length > 0
      ? 'database'
      : (fileEntry && Object.keys(fileEntry).length > 0 ? 'yaml' : 'default');

    return {
      name,
      kind,
      macro: macroName,
      category: (merged.category ?? (definition as any)?.category) || undefined,
      description,
      icon,
      runat: (definition as any)?.runat,
      defaultEnvironment,
      environment,
      defaultRoles,
      roles,
      defaultEnabled: (definition as any)?.enabled !== false,
      enabled,
      modes: (merged.modes as any) ?? (definition as any)?.modes,
      safeForAutoExecution: merged.safeForAutoExecution ?? (definition as any)?.safeForAutoExecution,
      available: enabled && isToolEnvironmentAllowed(environment, getRuntimeEnvironment()),
      overriddenFields: overriddenFields as string[],
      source,
      override: merged,
    };
  }

  /** All tool and macro configurations, as seen by the admin screen. */
  async getConfigurations(): Promise<IToolConfigurationView[]> {
    this.refreshFileIfChanged();
    const loader = this.personaLoader();
    const tools: MacroToolDefinition[] = loader ? [...loader.getRegisteredTools().values()] : [];
    const macros: MacroComponentDefinition<unknown>[] = loader ? [...loader.getRegisteredMacros().values()] : [];

    if (loader && tools.length === 0 && macros.length === 0) {
      this.context?.warn?.(
        'ToolConfigService: the tool/macro registries are empty — the persona loader may not have populated them yet.',
        null, 'reactor.ToolConfigService',
      );
    }

    const macroByTool = new Map<string, string>();
    for (const macro of macros) {
      for (const tool of macro.tools || []) {
        const toolName = tool.function?.name;
        if (toolName && !macroByTool.has(toolName)) macroByTool.set(toolName, macro.name);
      }
    }

    const views: IToolConfigurationView[] = [];
    for (const tool of tools) {
      const name = tool.function?.name;
      if (!name) continue;
      views.push(this.buildView(name, 'tool', tool, macroByTool.get(name)));
    }
    for (const macro of macros) {
      if (!macro?.name) continue;
      views.push(this.buildView(macro.name, 'macro', macro));
    }

    return views.sort((a, b) => a.name.localeCompare(b.name));
  }

  async getConfiguration(name: string, kind?: 'tool' | 'macro'): Promise<IToolConfigurationView | null> {
    const views = await this.getConfigurations();
    return views.find((v) => v.name === name && (!kind || v.kind === kind)) || null;
  }

  // ─── Admin mutations ─────────────────────────────────────────────────

  private async repopulateRegistries(): Promise<void> {
    try {
      const loader = this.personaLoader();
      if (loader && typeof loader.populateRegistries === 'function') {
        loader.populateRegistries();
      }
    } catch (error: any) {
      this.context?.warn?.(
        `ToolConfigService: could not repopulate registries after save: ${error?.message || error}`,
        null, 'reactor.ToolConfigService',
      );
    }
  }

  /**
   * Roles an override asks for that the role catalogue does not provide. A typo
   * here silently narrows a tool to nobody, so the save is refused instead.
   * Skipped when there is no module list to build a catalogue from (unit tests).
   */
  private async unknownRoles(roles: string[] | undefined): Promise<string[]> {
    if (!Array.isArray(roles) || roles.length === 0) return [];
    const modules = (this.context as any)?.modules;
    if (!Array.isArray(modules) || modules.length === 0) return [];
    try {
      const coreRoles: any = require('@reactory/server-modules/reactory-core/roles');
      const catalogue = await coreRoles.resolveRoleCatalogue(this.context);
      return coreRoles.findUnknownRoles(roles, catalogue);
    } catch (error: any) {
      this.context?.warn?.(
        `ToolConfigService: role catalogue unavailable, role names not validated: ${error?.message || error}`,
        null, 'reactor.ToolConfigService',
      );
      return [];
    }
  }

  /**
   * Persist an override for one tool or macro and refresh everything that reads it.
   * The record replaces any previous database override for that (name, kind) pair.
   */
  async updateConfiguration(args: {
    name: string;
    kind?: 'tool' | 'macro';
    input: ToolOverride;
    updatedBy?: string;
  }): Promise<IToolConfigurationView> {
    const { name, input, updatedBy } = args;
    const kind = args.kind || 'tool';

    const { override, warnings } = sanitiseToolOverride(input, `update:${name}`);
    if (warnings.length > 0) {
      this.context?.warn?.(`ToolConfigService: ${warnings.join('; ')}`, null, 'reactor.ToolConfigService');
    }
    if (!hasOverrideFields(override)) {
      throw new Error(`No valid override fields supplied for tool "${name}".`);
    }

    const unknownRoles = await this.unknownRoles(override.roles);
    if (unknownRoles.length > 0) {
      throw new Error(
        `Unknown role(s) for "${name}": ${unknownRoles.join(', ')}. Use a role from the role catalogue.`,
      );
    }

    const loader = this.personaLoader();
    const existsInRegistry = loader
      ? (kind === 'tool'
        ? loader.getRegisteredTools().has(name)
        : loader.getRegisteredMacros().has(name))
      : false;
    if (loader && !existsInRegistry) {
      throw new Error(`Tool configuration target "${name}" (${kind}) is not a registered tool or macro.`);
    }

    const $set: Record<string, unknown> = { name, kind };
    if (updatedBy) $set.updatedBy = updatedBy;
    const $unset: Record<string, string> = {};
    for (const field of TOOL_OVERRIDE_FIELDS) {
      if ((override as any)[field] !== undefined) $set[field] = (override as any)[field];
      else $unset[field] = '';
    }

    const update: any = { $set };
    if (Object.keys($unset).length > 0) update.$unset = $unset;

    // The key is (name, kind): the catalog has real tool/macro name collisions
    // (http, get, post, put, delete, patch, fetch) and each needs its own record.
    await (ToolConfigurationModel as any).findOneAndUpdate(
      { name, kind },
      update,
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );

    await this.refresh();
    await this.repopulateRegistries();

    const view = await this.getConfiguration(name, kind);
    if (!view) throw new Error(`Tool configuration for "${name}" could not be read back after saving.`);
    return view;
  }

  /** Remove the database override for one name (the YAML layer / code default applies again). */
  async resetConfiguration(name: string, kind?: 'tool' | 'macro'): Promise<IToolConfigurationView | null> {
    await (ToolConfigurationModel as any).deleteOne({ name, ...(kind ? { kind } : {}) });
    await this.refresh();
    await this.repopulateRegistries();
    return await this.getConfiguration(name, kind);
  }

  /** Remove every database override. Returns how many records were removed. */
  async resetAllConfigurations(): Promise<number> {
    const result: any = await (ToolConfigurationModel as any).deleteMany({});
    await this.refresh();
    await this.repopulateRegistries();
    return Number(result?.deletedCount || 0);
  }
}

export default ToolConfigService;
