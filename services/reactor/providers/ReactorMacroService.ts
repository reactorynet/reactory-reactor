import { service } from "@reactory/server-core/application/decorators/service";
import { MacroComponentDefinition, Macro, MacroFunctions, ChatState } from "@reactory/server-modules/reactory-reactor/ai/openai/types/chat";
import { 
 MacroRegistry as DefaultMacroRegistry, 
} from "@reactory/server-modules/reactory-reactor/ai/macro/index";
import Reactory from "@reactorynet/reactory-core";
import AIPersonaProvider from "../AIPersonaProvider";
import ToolResultProcessor from "../../../ai/macro/runtime/ToolResultProcessor";
import {
  MacroAccessDecision,
  MacroAccessGrant,
  MacroLookupKind,
  authorizeMacroRun,
  decideMacroRun,
  mayRunMacroDefinition,
  MacroAccessOptions,
  UNREADABLE_TOOL_CONFIG,
  resolveToolConfig,
  toolConfigReady,
} from "../macroAccess";

@service({
  id: "reactor.ReactorMacroService@1.0.0",
  name: "Reactory Macro Service",
  nameSpace: "reactor",
  version: "1.0.0",
  description: "Service for managing and executing macros",
  serviceType: "macro",
  lifeCycle: "singleton"
})
class ReactorMacroService implements Reactory.Service.IReactoryService {
  private macroRegistry: MacroComponentDefinition<unknown>[];
  private context: Reactory.Server.IReactoryContext;
  
  constructor(props, context) {
    // Clone the default registry to allow runtime extension    
    this.macroRegistry = [];
    this.context = context;
    this.collectMacros();
  }

  description?: string = "Service for managing and executing macros";
  tags?: string[];
  toString?(includeVersion?: boolean): string {
    return `ReactorMacroService${includeVersion ? `@${this.version}` : ''}`;
  }
  nameSpace: string = "reactor";
  name: string = "ReactorMacroService";
  version: string = "1.0.0";

  collectMacros(): void { 
    // Collect macros from the default registry
    this.macroRegistry = DefaultMacroRegistry.map(macro => ({ ...macro }));
    // Collect macros from all modules in the context
    type ModuleWithReactor = typeof this.context.modules[number] & { reactor?: { macros?: MacroComponentDefinition<unknown>[] } };
    (this.context.modules as ModuleWithReactor[]).forEach(module => { 
      if (Array.isArray(module.reactor?.macros)) {
        this.context.log(`Registering ${module.reactor?.macros?.length} macros & ${module.reactor?.tools?.length || 0} tools from module ${module.name}`, null , "debug", "ReactorMacroService.collectMacros");
        module.reactor?.macros.forEach((macro: MacroComponentDefinition<unknown>) => {
          if (macro && macro.name && macro.component) {
            this.addMacro(macro);
          } else {
            this.context.error("Invalid macro definition", { macro }, "ReactorMacroService.collectMacros");
          }
        });
      }
    })
  }


  /** Resolve the tool configuration service, guarded for tests without DI. */
  private toolConfigService(): any {
    try {
      const service = this.context?.getService?.('reactor.ToolConfigService@1.0.0');
      return service && typeof (service as any).getEffectiveMacro === 'function' ? service : undefined;
    } catch {
      return undefined;
    }
  }

  /** The caller a decision is made for: the chat state's context, else this service's. */
  private callerContext(state?: ChatState | null): Reactory.Server.IReactoryContext {
    return ((state as any)?.context || this.context) as Reactory.Server.IReactoryContext;
  }

  /**
   * The one decision on running a macro or tool (`../macroAccess.ts`), against
   * this service's registry and the tool configuration overrides. Throws
   * `MacroAccessDenied` when the caller may not run it.
   */
  authorizeMacroRun<T = unknown>(
    name: string,
    context: Reactory.Server.IReactoryContext,
    kind: MacroLookupKind = 'macro',
  ): MacroAccessGrant<T> {
    return authorizeMacroRun<T>(this.macroRegistry, name, context, this.decisionOptions(context, kind));
  }

  /** `authorizeMacroRun` without throwing. */
  decideMacroRun<T = unknown>(
    name: string,
    context: Reactory.Server.IReactoryContext,
    kind: MacroLookupKind = 'macro',
  ): MacroAccessDecision<T> {
    return decideMacroRun<T>(this.macroRegistry, name, context, this.decisionOptions(context, kind));
  }

  /** Lets the first run in a process wait, bounded, for the tool configuration's first read. */
  async whenToolConfigReady(): Promise<void> {
    await toolConfigReady(this.context);
  }

  /**
   * The tool configuration for a decision: this service's own registry first
   * (the configuration is server-wide), else the caller's. A lookup that fails
   * makes the decision refuse.
   */
  private decisionOptions(context: Reactory.Server.IReactoryContext, kind: MacroLookupKind): MacroAccessOptions {
    const own = resolveToolConfig(this.context);
    if (own.ok === false) return { kind, toolConfig: UNREADABLE_TOOL_CONFIG };
    return own.config ? { kind, toolConfig: own.config } : { kind };
  }

  listMacros(): MacroComponentDefinition<unknown>[] {
    // return only macros that the user has access to
    if (!this.macroRegistry || this.macroRegistry.length === 0) {
      this.context.error("No macros found in registry", null, "ReactorMacroService.listMacros");
      return [];
    }

    const toolConfig = this.toolConfigService();
    return this.macroRegistry
      .filter((macro) => mayRunMacroDefinition(macro, this.context, { toolConfig: this.decisionOptions(this.context, 'macro').toolConfig }))
      .map((macro) => (toolConfig ? toolConfig.getEffectiveMacro(macro) : macro));
  }

  /**
   * Returns all macros in the registry without role-based filtering.
   * Used by internal services (e.g. PersonaLoaderService) that need
   * the full registry to resolve persona tool/macro references at startup.
   * Nothing returned here may be run without `authorizeMacroRun`.
   */
  listAllMacros(): MacroComponentDefinition<unknown>[] {
    return [...this.macroRegistry];
  }

  async listMacrosForPersona(personaId: string): Promise<MacroComponentDefinition<unknown>[]> {
    // return only macros that the persona has access to
    if (!this.macroRegistry || this.macroRegistry.length === 0) {
      this.context.error("No macros found in registry", null, "ReactorMacroService.listMacrosForPersona");
      return [];
    }

    await this.whenToolConfigReady();
  
    // load the persona from using AIPersonaProvider service
    const personaProvider =  this.context.getService<AIPersonaProvider>("reactor.AIPersonaProvider@1.0.0");
    if (!personaProvider) {
      this.context.error("AIPersonaProvider service not found", null, "ReactorMacroService.listMacrosForPersona");
      return [];
    }
    const persona = await personaProvider.getPersona(personaId);
    if (!persona) {
      this.context.error(`Persona with id ${personaId} not found`, { personaId }, "ReactorMacroService.listMacrosForPersona");
      return [];
    }
    // The persona names the macros it uses; the caller must also be allowed to run each one.
    const toolConfig = this.toolConfigService();
    return this.macroRegistry
      .filter((macro) => (persona.macros || []).some((personaMacro) =>
        macro.nameSpace === personaMacro.nameSpace &&
        macro.name === personaMacro.name &&
        macro.version === personaMacro.version))
      .filter((macro) => mayRunMacroDefinition(macro, this.context, { toolConfig: this.decisionOptions(this.context, 'macro').toolConfig }))
      .map((macro) => (toolConfig ? toolConfig.getEffectiveMacro(macro) : macro));
  }

  /**
   * The function of a macro the caller may run, or `undefined` (and a logged
   * reason) when the decision refuses: unknown, disabled, wrong environment, no
   * declared roles, or a role the caller does not hold.
   */
  getMacro<T = unknown>(name: string, context?: Reactory.Server.IReactoryContext): Macro<T> | undefined {
    const decision = this.decideMacroRun<T>(name, context || this.context, 'macro');
    if (decision.allowed === false) {
      this.context.error(`Macro ${name} refused: ${decision.message}`, { name, reason: decision.reason }, "ReactorMacroService.getMacro");
      return undefined;
    }
    return decision.component;
  }

  /** As `getMacro`, looking the name up as a tool function name first. */
  getMacroFromTool<T = unknown>(toolName: string, context?: Reactory.Server.IReactoryContext): Macro<T> | undefined {
    const decision = this.decideMacroRun<T>(toolName, context || this.context, 'tool');
    if (decision.allowed === false) {
      this.context.error(`Tool ${toolName} refused: ${decision.message}`, { toolName, reason: decision.reason }, "ReactorMacroService.getMacroFromTool");
      return undefined;
    }
    return decision.component;
  }

  async executeTool<T = unknown>(toolName: string, params: any, state: ChatState): Promise<any> { 
    // The decision is made against this service's registry and configuration,
    // never the caller's session, for the caller whose context the chat state
    // carries. MCP `tools/call` and the provider tool loops reach this method
    // with a tool name from the caller, so the call path decides, not the listing.
    const executionContext = this.callerContext(state);
    await this.whenToolConfigReady();
    const grant = this.authorizeMacroRun<T>(toolName, executionContext, 'tool');

    // Forward this service's own execution context both as the Macro signature's
    // optional 3rd `context` param AND as a fallback on `state.context`: macros
    // that check roles themselves (the `shell` macro's `secureShell`) read
    // `state.context`.
    const stateWithContext: ChatState = state?.context ? state : { ...state, context: this.context };
    const rawResult = await grant.component(params, stateWithContext, this.context) as T;
    const processed = ToolResultProcessor.process(
      toolName,
      params,
      rawResult,
      stateWithContext,
      this.context
    );
    return processed.result;
  }
 
  async executeMacro<T = unknown>(macro: string, state: ChatState): Promise<any> {
    // Use the macro registry in this service
    const regex = /@(\w+)\((.*?)\)/g;
    const match = regex.exec(macro);
    if (!match) throw new Error(`Invalid macro format: ${macro}`);
    const [_macro, ...params] = match.slice(1);
    const splitParams = params[0].split(',');
    await this.whenToolConfigReady();
    const grant = this.authorizeMacroRun<T>(_macro, this.callerContext(state), 'macro');
    return await grant.component([...splitParams] as any, state) as T;
  }

  async processMacroInstructionSet(macros: string[], state: ChatState): Promise<any> {
    // Use the macro registry in this service
    let nextState: ChatState = { ...state };
    let hasErrors: boolean = false;
    let results: any[] = [];
    let ids = '';
    if (macros && macros.length > 0) {
      for (const macro of macros) {
        try {
          const result = await this.executeMacro(macro, nextState);
          ids += macro;
          results.push({ macro, value: result, error: undefined, state: nextState });
        } catch (err) {
          hasErrors = true;
          results.push({ macro, value: undefined, error: err.message || 'Unknown error', state: nextState });
        }
      }
    }
    return {
      id: ids,
      hasErrors,
      results,
      state: nextState,
    };
  }

  addMacro(def: MacroComponentDefinition<unknown>): void {
    this.macroRegistry.push(def);
  }

  addMacros(defs: MacroComponentDefinition<unknown>[]): void {
    this.macroRegistry.push(...defs);
  }
}

export default ReactorMacroService;

