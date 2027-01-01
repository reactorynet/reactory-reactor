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
  resolveToolOverrideForView,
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

/** How often the database layer is re-read, so a change saved on one server reaches every server. */
export const DATABASE_REFRESH_MS = 15_000;
/** How long the first run decision in a process waits for the first database read. */
export const FIRST_READ_WAIT_MS = 5_000;
/** At most this many warnings are kept for the administrator's view. */
export const MAX_WARNINGS = 50;
/** A database read that has not settled after this long has failed; the next interval tries again. */
export const DATABASE_READ_TIMEOUT_MS = 10_000;

/**
 * `ToolConfigService` — owns the effective tool configuration.
 *
 * Reads two override layers and merges them (database wins over `tools.yaml`,
 * file defaults first, then the per-name file entry):
 *
 *   code definition  <  ~/.reactor/tools.yaml  <  database
 *
 * The database layer replaces a definition's values; the file layer only
 * narrows the result (`resolveToolOverride`, `effectiveToolAccess`).
 *
 * A snapshot is held in memory so the (synchronous) registry read paths —
 * `PersonaLoaderService.resolveTools`, session collection — can apply overrides
 * without awaiting. Each layer keeps its last good state: a database read that
 * fails, or a file that cannot be read or parsed, leaves the previous layer in
 * force and records a warning for administrators. The database layer is re-read
 * by an interval timer started with the service; the file is re-read when its
 * mtime changes (checked behind a short TTL). Run decisions need one successful
 * database read in the process: the first decision waits for it, bounded
 * (`whenReadable`), and is refused if it fails. An admin mutation refreshes the
 * snapshot and repopulates the persona loader's registries.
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
  /** True once the database layer has been read successfully in this process. */
  private databaseReadOk = false;
  private databaseRead?: Promise<boolean>;
  /** Each read is numbered when it starts; a result older than the one applied is dropped. */
  private readSequence = 0;
  private appliedSequence = 0;
  private refreshTimer?: ReturnType<typeof setInterval>;
  private databaseDegradedReason?: string;
  private fileWarnings: string[] = [];
  private fileLoadError?: string;
  private databaseWarnings: string[] = [];
  private yamlPath: string = toolConfigPath();
  private yamlExists = false;
  private yamlMtimeMs: number | undefined;
  private lastYamlStatAt = 0;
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
    this.startRefreshTimer();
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
    // A read of its own, started now: a read already in flight may have begun
    // before a write this refresh follows.
    await this.refreshDatabase({ own: true });
    this.loaded = true;
    this.loadedAt = new Date();
  }

  /**
   * Re-reads the database layer every `DATABASE_REFRESH_MS`. The timer does not
   * hold the process open. Started once, with the service.
   */
  startRefreshTimer(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setInterval(() => {
      this.refreshDatabase().catch(() => undefined);
    }, DATABASE_REFRESH_MS);
    (this.refreshTimer as any)?.unref?.();
  }

  /** Stops the refresh timer (tests, shutdown). */
  stopRefreshTimer(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
  }

  /**
   * Reads the database layer once; concurrent callers share the read. A failed
   * read keeps the last good layer and is logged. Resolves to whether it succeeded.
   */
  refreshDatabase(options: { own?: boolean } = {}): Promise<boolean> {
    if (this.databaseRead && !options.own) return this.databaseRead;
    const sequence = ++this.readSequence;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ overrides: Record<string, ToolOverride>; ok: boolean; warnings: string[] }>((resolve) => {
      timer = setTimeout(() => {
        this.context?.error?.(
          `ToolConfigService: the database read did not settle within ${DATABASE_READ_TIMEOUT_MS} ms; the last good overrides stay in force and the next interval reads again.`,
          null, 'reactor.ToolConfigService',
        );
        resolve({ overrides: {}, ok: false, warnings: [] });
      }, DATABASE_READ_TIMEOUT_MS);
      (timer as any)?.unref?.();
    });
    const read = Promise.race([this.readDatabaseOverrides(), timeout])
      .then(({ overrides, ok, warnings }) => {
        // A read that started before the one already applied is older: drop it.
        if (sequence < this.appliedSequence) return ok;
        if (ok) {
          this.appliedSequence = sequence;
          this.databaseOverrides = overrides;
          this.databaseWarnings = warnings.slice(0, MAX_WARNINGS);
          this.databaseDegraded = false;
          this.databaseDegradedReason = undefined;
          this.databaseReadOk = true;
        } else {
          // Keep the last known good snapshot. Replacing it with {} would silently
          // drop every database kill switch and role narrowing until the next
          // successful refresh.
          this.databaseDegraded = true;
          this.databaseDegradedReason = 'database read failed — last known good overrides retained';
        }
        return ok;
      })
      .catch(() => false)
      .finally(() => {
        if (timer) clearTimeout(timer);
        if (this.databaseRead === read) this.databaseRead = undefined;
      });
    if (!this.databaseRead) this.databaseRead = read;
    return read;
  }


  /** Load the YAML layer (sync). A file that cannot be read or parsed keeps the last good layer. */
  private loadFileLayer(): void {
    this.yamlPath = toolConfigPath();
    const result = loadToolOverridesFile(this.yamlPath);
    this.yamlExists = result.exists;
    if (result.failed) {
      const message = (result.warnings || [])[0] || 'the tool configuration file could not be read';
      if (message !== this.fileLoadError) {
        this.context?.warn?.(`ToolConfigService: ${message} The last good file layer stays in force.`, null, 'reactor.ToolConfigService');
      }
      this.fileLoadError = message;
    } else {
      this.fileOverrides = result.overrides;
      this.fileLoadError = undefined;
      const warnings = (result.warnings || []).slice(0, MAX_WARNINGS);
      if (warnings.join('\n') !== this.fileWarnings.join('\n') && warnings.length > 0) {
        this.context?.warn?.(
          `ToolConfigService: the tool configuration file has ${warnings.length} warning(s); those fields are ignored: ${warnings.join('; ')}`,
          null, 'reactor.ToolConfigService',
        );
      }
      this.fileWarnings = warnings;
    }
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

  /**
   * Whether the configuration can be relied on for a run decision: the database
   * layer has been read successfully in this process. After that the last good
   * state of each layer is used; a later failed read refuses nothing.
   */
  isReadable(): boolean {
    this.ensureRefreshing();
    this.refreshFileIfChanged();
    return this.databaseReadOk;
  }

  /**
   * Starts the refresh timer, and a first database read, on the instance that is
   * actually used. The server may run `onStartup` on another instance than the
   * one later calls resolve, so the instance that answers starts itself.
   */
  private ensureRefreshing(): void {
    this.startRefreshTimer();
    if (!this.databaseReadOk && !this.databaseRead) this.refreshDatabase().catch(() => undefined);
  }

  /**
   * For the first run decision in a process: waits, at most `timeoutMs`, for a
   * database read when none has succeeded yet. Resolves to `isReadable()`.
   */
  async whenReadable(timeoutMs: number = FIRST_READ_WAIT_MS): Promise<boolean> {
    this.startRefreshTimer();
    if (this.databaseReadOk) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      (timer as any)?.unref?.();
    });
    try {
      await Promise.race([this.refreshDatabase(), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return this.databaseReadOk;
  }

  private async readDatabaseOverrides(): Promise<{ overrides: Record<string, ToolOverride>; ok: boolean; warnings: string[] }> {
    const result: Record<string, ToolOverride> = {};
    const warnings: string[] = [];
    try {
      const docs: any[] = await (ToolConfigurationModel as any).find({}).lean();
      for (const doc of docs || []) {
        if (!doc?.name) continue;
        // The record's own fields are not override fields.
        const { _id, __v, name, kind: _kind, createdAt, updatedAt, updatedBy, ...fields } = doc;
        const { override, warnings: entryWarnings } = sanitiseToolOverride(fields, `database.${doc.name}`);
        warnings.push(...entryWarnings);
        const kind: 'tool' | 'macro' = doc.kind === 'macro' ? 'macro' : 'tool';
        if (hasOverrideFields(override)) result[databaseOverrideKey(kind, doc.name)] = override;
      }
      return { overrides: result, ok: true, warnings };
    } catch (error: any) {
      const message = `ToolConfigService: could not read database overrides: ${error?.message || error}`;
      this.context?.error?.(message, { error }, 'reactor.ToolConfigService');
      return { overrides: {}, ok: false, warnings };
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
    this.ensureRefreshing();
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
      warnings: [
        ...(this.fileLoadError ? [`${this.fileLoadError} The last good file layer stays in force.`] : []),
        ...this.fileWarnings,
        ...(this.databaseDegradedReason ? [this.databaseDegradedReason] : []),
        ...this.databaseWarnings,
      ].slice(0, MAX_WARNINGS),
    };
  }

  // ─── Admin view ──────────────────────────────────────────────────────

  /**
   * The persona loader, with its registries filled. The instance a call resolves
   * may not be the one whose `onStartup` filled them, so empty registries are
   * filled here.
   */
  private personaLoader(): any {
    try {
      const loader: any = this.context?.getService?.('reactor.PersonaLoaderService@1.0.0') as PersonaLoaderService | undefined;
      if (loader && typeof loader.getRegisteredTools === 'function' && typeof loader.populateRegistries === 'function'
        && loader.getRegisteredTools().size === 0) {
        loader.populateRegistries();
      }
      return loader;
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
    const merged = resolveToolOverrideForView(name, kind, this.fileOverrides, this.databaseOverrides) || {};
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
