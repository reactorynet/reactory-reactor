import { validateFinalThinkingPayload } from '../thinking';
import Reactory from "@reactorynet/reactory-core";
import { service } from "@reactory/server-core/application/decorators/service";
import {
  AIStreamingCapabilities,
  AIStreamingEvent,
  IAIPersona,
  type IOpenAIServiceProps,
} from "../../../types/service.types";
import {
  AIChatParams,
  AIChatCompletion,
  AIImage,
  AIImageGenerationParams,
  AIListResponse,
} from "../../../types/model.types";
import OpenAI, { ClientOptions } from "openai";
import AIPersonaProvider from "../AIPersonaProvider";
import AIProviderBase from "./AIProviderBase";
import { unnamedFilesNote } from "./sessionFiles";
import { completeToolIds } from "./toolIds";
import { conversationCacheKey, sortByName, withBreakpoint, withoutCacheFields } from "../promptCache";
import { extractUsage } from "../usagePricing";
import { splitSessionInstructions } from "../language/responseLanguage";
import { AIProviderError } from "./AIProviderError";
import {
  toOpenAIParams,
  structuredOutputDisablesTools,
} from "./providerConfigTranslators";
import { ReactorProviderConfig } from "../../../types/model.types";
import {
  MacroComponentDefinition,
  MacroToolDefinition,
  ToolApprovalMode,
} from "../../../ai/openai/types/chat";
import {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources";
import { ObjectId } from "mongodb";
import {
  ReactorConversationHistoryItem,
} from "@reactory/server-modules/reactory-reactor/models/ReactorChatState";
import ReactorMacroService from "./ReactorMacroService";
import {
  StreamingMode,
  ErrorStreamingEvent,
} from "../types/streaming.types";
import { StreamingSessionManager } from "../StreamingSessionManager";
import { StreamingTransportManager } from "../StreamingTransportManager";
import { StreamingEventFactory, StreamingEventIds } from "../streaming/StreamingEventFactory";
import { TokenPacer } from "../streaming/TokenPacer";
import { IReactorProviderService } from "../../../types/service.types";
import { resolveRegistryEndpointUrl } from "./registryEndpoint";
import { isAzureV1BaseURL, usesResponsesApi } from "./openaiEndpoints";
import {
  isReasoningReplayRefusal,
  isSummaryRefusal,
  requestedEffort,
  responseItemsOf,
  toChatCompletion,
  toChatStream,
  toResponsesRequest,
} from "./openaiResponses";
import { ChatSessionResourceManager } from "../ChatSessionResourceManager";

/**
 * Provider ids that have their own endpoint/credential branch in
 * `OpenAIService.initializeClient` (besides `openai`, which owns the default).
 * Keep in sync with the `switch` there.
 */
export const DEDICATED_OPENAI_COMPATIBLE_PROVIDER_IDS: readonly string[] = Object.freeze([
  "xai",
  "copilot",
  "azure-openai",
  "ollama",
  "llamacpp",
  "vllm",
  "deepseek",
]);

/**
 * True for a provider id that OpenAIService serves without a dedicated branch:
 * an operator-defined OpenAI-compatible endpoint (e.g. a gateway). Such a
 * provider takes its base URL from its credentials or the registry's
 * `endpointUrl`, and never borrows OpenAI's base URL or key.
 */
export function isGenericOpenAICompatibleProvider(providerId?: string | null): boolean {
  const id = `${providerId ?? ""}`.trim().toLowerCase();
  if (!id || id === "openai") return false;
  return !DEDICATED_OPENAI_COMPATIBLE_PROVIDER_IDS.includes(id);
}

@service({
  id: "reactor.OpenAIService@1.0.0",
  name: "OpenAI Service",
  nameSpace: "reactor",
  description: "Service for managing OpenAI-compatible API requests (OpenAI, xAI, GitHub Copilot, Azure OpenAI)",
  serviceType: "ai",
  dependencies: [
    { id: "core.ReactoryFileService@1.0.0", alias: "fileService" },
    { id: "core.UserService@1.0.0", alias: "userService" },
    { id: "core.FetchService@1.0.0", alias: "fetchService" },
    { id: "reactor.AIPersonaProvider@1.0.0", alias: "personaProvider" },
    { id: "reactor.ReactorMacroService@1.0.0", alias: "macroService" },
    { id: "reactor.StreamingTransportManager@1.0.0", alias: "streamingTransportManager" },
    { id: "reactor.StreamingSessionManager@1.0.0", alias: "streamingSessionManager" },
    { id: "reactor.ReactorProviderService@1.0.0", alias: "providerService" },
  ],
})
class OpenAIService extends AIProviderBase {

  ai!: OpenAI;
  fileService!: Reactory.Service.IReactoryFileService;
  userService!: Reactory.Service.IReactoryUserService;
  fetchService!: Reactory.Service.IFetchService;
  macroService!: ReactorMacroService;
  streamingMode: StreamingMode = StreamingMode.NONE;
  streamingSessionManager!: StreamingSessionManager;
  streamingTransportManager!: StreamingTransportManager;
  providerService!: IReactorProviderService;

  /** Cached model config from the provider registry */
  private _resolvedModelConfig: { supportedTools?: string[]; capabilities?: string[] } | null = null;

  /** The provider and base URL the client was built for. */
  private endpoint: { providerId?: string; baseURL?: string | null } = {};
  /** The organization may not read reasoning summaries, so they are no longer asked for. */
  private summariesRefused = false;

  constructor(props: IOpenAIServiceProps, context: Reactory.Server.IReactoryContext) {
    super(props, context);
    this.streamingMode = props.streamingMode || StreamingMode.NONE;
  }

  /**
   * Resolve the model config from the provider registry.
   */
  private async resolveModelConfig(): Promise<{ supportedTools?: string[]; capabilities?: string[] }> {
    if (this._resolvedModelConfig) return this._resolvedModelConfig;
    const modelId = this.chatState?.modelId || "";
    if (!modelId || !this.providerService) return {};
    try {
      const providers = await this.providerService.getProviders();
      for (const p of providers) {
        const model = p.models?.find((m: any) => m.id === modelId);
        if (model) {
          this._resolvedModelConfig = {
            supportedTools: model.supportedTools || [],
            capabilities: model.capabilities || [],
          };
          return this._resolvedModelConfig;
        }
      }
    } catch {
      // Fall through — assume function calling is supported
    }
    return {};
  }

  /** Check if the active model supports function calling based on provider config */
  private async modelSupportsFunctionCalling(): Promise<boolean> {
    const config = await this.resolveModelConfig();
    // If no config found (model not in registry), default to true for backward compatibility
    if (!config.supportedTools) return true;
    return config.supportedTools.includes("function-calling");
  }

  /**
   * Get streaming capabilities for this provider
   */
  async getStreamingCapabilities(): Promise<AIStreamingCapabilities> {
    return {
      supportsTokenStreaming: true,
      supportsToolStreaming: true,
      supportsFunctionStreaming: true,
      maxConcurrentStreams: 10,
      supportedFormats: ['json', 'text', 'sse'],
    };
  }

  /**
   * Initialize the OpenAI-compatible client based on providerId.
   * Supports OpenAI, xAI, and Ollama endpoints.
   */
  protected async initializeClient(persona: IAIPersona): Promise<void> {
    // Reset cached model config for the new session/model
    this._resolvedModelConfig = null;
    const { apiKey, apiOrganizationId, apiBaseURL } = this.props;
    const { providerId } = persona;

    const openAIArgs: ClientOptions = {
      apiKey: apiKey || process.env.OPENAI_API_KEY,
      organization: apiOrganizationId,
      baseURL: apiBaseURL || process.env.OPENAI_API_BASE_URL,
    };

    // Normalize so provider IDs are matched case-insensitively; a registry id
    // like "Ollama"/"Vllm" must resolve to the same endpoint config as its
    // lowercase provider type, otherwise it falls through to the OpenAI default.
    switch (providerId?.toLowerCase()) {
      case "xai":
        openAIArgs.baseURL = apiBaseURL || process.env.XAI_API_BASE_URL || "https://api.x.ai/v1";
        openAIArgs.apiKey = apiKey || process.env.X_AI_API_KEY;
        delete openAIArgs.organization;
        break;
      case "copilot":
        openAIArgs.baseURL = apiBaseURL || process.env.GITHUB_COPILOT_API_URL || "https://models.inference.ai.azure.com";
        openAIArgs.apiKey = apiKey || process.env.GITHUB_TOKEN;
        delete openAIArgs.organization;
        break;
      case "azure-openai": {
        const endpoint = apiBaseURL || process.env.AZURE_OPENAI_ENDPOINT || "";
        const apiVersion = process.env.AZURE_OPENAI_API_VERSION || "2024-02-15-preview";
        // An endpoint saved as `.../openai/v1` is complete.
        if (isAzureV1BaseURL(endpoint)) openAIArgs.baseURL = endpoint;
        else openAIArgs.baseURL = endpoint ? `${endpoint.replace(/\/$/, '')}/openai` : undefined;
        openAIArgs.apiKey = apiKey || process.env.AZURE_OPENAI_API_KEY;
        openAIArgs.defaultQuery = { 'api-version': apiVersion };
        delete openAIArgs.organization;
        break;
      }
      case "ollama":
        openAIArgs.baseURL = apiBaseURL || process.env.OLLAMA_API_BASE_URL || "http://localhost:11434/v1";
        openAIArgs.apiKey = apiKey || process.env.OLLAMA_API_KEY || "ollama-no-key";
        delete openAIArgs.organization;
        break;
      case "llamacpp":
        openAIArgs.baseURL = apiBaseURL || process.env.LLAMA_CPP_API_URL || "http://localhost:8080";
        openAIArgs.apiKey = apiKey || process.env.LLAMA_CPP_API_KEY || "llamacpp-no-key";
        delete openAIArgs.organization;
        break;
      case "vllm":
        openAIArgs.baseURL = apiBaseURL || process.env.VLLM_API_BASE_URL || "http://localhost:8000";
        openAIArgs.apiKey = apiKey || process.env.VLLM_API_KEY || "vllm-no-key";
        delete openAIArgs.organization;
        break;
      case "deepseek":
        openAIArgs.baseURL = apiBaseURL || process.env.DEEPSEEK_API_BASE_URL || "https://api.deepseek.com/v1";
        openAIArgs.apiKey = apiKey || process.env.DEEPSEEK_API_KEY || "deepseek-no-key";
        delete openAIArgs.organization;
        break;
      default:
        if (isGenericOpenAICompatibleProvider(providerId)) {
          // An operator-defined OpenAI-compatible provider. Its base URL comes
          // from its credentials (persona.config below) or the registry, and it
          // must never fall back to OpenAI's base URL or OPENAI_API_KEY.
          openAIArgs.baseURL = apiBaseURL || undefined;
          openAIArgs.apiKey = apiKey || undefined;
        } else {
          // Default to OpenAI-compatible endpoint
          openAIArgs.baseURL = apiBaseURL || process.env.OPENAI_API_BASE_URL || "https://api.openai.com/v1";
          openAIArgs.apiKey = apiKey || process.env.OPENAI_API_KEY;
        }
        delete openAIArgs.organization;
        break;
    }

    // Apply persona-specific configuration overrides
    if (persona.config) {
      if (persona.config.apiKey) openAIArgs.apiKey = persona.config.apiKey;
      if (persona.config.apiOrg) openAIArgs.organization = persona.config.apiOrg;
      if (persona.config.apiBaseURL) openAIArgs.baseURL = persona.config.apiBaseURL;
    }
    // Azure's version 1 API has no `api-version`. Checked here because credentials can name it too.
    if (isAzureV1BaseURL(openAIArgs.baseURL)) delete openAIArgs.defaultQuery;

    // A credential source that issues short-lived keys supplies an async key
    // provider. The SDK calls it before every request (including retries late in
    // a long turn), so it wins over the `apiKey` snapshot. A non-function value
    // (e.g. from JSON config) is ignored.
    const keyProvider = persona.config?.apiKeyProvider;
    if (typeof keyProvider === "function") {
      openAIArgs.apiKey = keyProvider;
    }

    // Generic providers: when the credentials carried no endpoint, use the
    // registry's (env-interpolated) `endpointUrl`. Providers with a dedicated
    // branch keep their own defaults - e.g. ollama's registry URL lacks the
    // `/v1` its branch adds.
    const isGenericProvider = isGenericOpenAICompatibleProvider(providerId);
    if (isGenericProvider && !openAIArgs.baseURL) {
      openAIArgs.baseURL = await this.resolveRegistryEndpointUrl(providerId);
    }
    if (isGenericProvider && !openAIArgs.baseURL) {
      // Without a base URL the SDK would default to api.openai.com and send
      // this provider's key there. Fail the turn instead.
      throw new AIProviderError(
        `Provider '${providerId}' has no base URL. Set 'endpointUrl' for it in providers.yaml ` +
        "(or $HOME/.reactor/providers.yaml), or save an endpoint with its credentials.",
      );
    }

    // R3 — stop OpenAI credentials and headers leaking to third-party endpoints.
    //
    // openai 7 (and 4.x) destructure their options with DEFAULTS that read the
    // environment:
    //   apiKey       = readEnv('OPENAI_API_KEY')  ?? null
    //   organization = readEnv('OPENAI_ORG_ID')   ?? null
    //   project      = readEnv('OPENAI_PROJECT_ID') ?? null
    // A `undefined` apiKey therefore makes the SDK reach for OPENAI_API_KEY, so an
    // xai / copilot / azure-openai persona with no family key would send the OPENAI key
    // as `Authorization: Bearer` to api.x.ai, models.inference.ai.azure.com or whatever
    // `persona.config.apiBaseURL` points at. `delete openAIArgs.organization` has the same
    // shape: absent means "read OPENAI_ORG_ID", not "send nothing".
    //
    // An explicit `null` is what the SDK treats as "no value": apiKey null fails loudly
    // at construction instead of borrowing a key, and organization/project null suppress
    // the env read entirely.
    //
    // v7 also reads OPENAI_CUSTOM_HEADERS and merges it into defaultHeaders for every
    // client (4.87.3 has no such read), so any header configured for OpenAI would reach
    // every provider. It is dropped for every non-OpenAI endpoint by pinning
    // defaultHeaders, since the module sets none of its own.
    const openAIDefaultBaseURL = process.env.OPENAI_API_BASE_URL || "https://api.openai.com/v1";
    const isFirstPartyOpenAI = !openAIArgs.baseURL || openAIArgs.baseURL === openAIDefaultBaseURL;
    if (!isFirstPartyOpenAI) {
      openAIArgs.apiKey = openAIArgs.apiKey ? openAIArgs.apiKey : null;
      openAIArgs.organization = null;
      openAIArgs.project = null;
      // adminAPIKey is the third credential the v7 constructor accepts:
      //   if (!apiKey && !adminAPIKey && !workloadIdentity) throw
      // Leaving it undefined lets the SDK default read OPENAI_ADMIN_KEY, so on a host that
      // exports it the client CONSTRUCTS successfully and the chat call then fails with
      // "Could not resolve authentication method" instead of "Missing credentials".
      // Nulling it makes the fail-loud claim in this block actually true. (The admin key is
      // never sent anyway - chat completions are bearer-only - so this is about the error,
      // not a leak.)
      openAIArgs.adminAPIKey = null;
      // OPENAI_CUSTOM_HEADERS is read and merged by the SDK for EVERY client (new in
      // v7). buildHeaders treats a null value as "delete this header", so naming the
      // env header keys explicitly is what actually suppresses them - an empty object
      // would leave the SDK-merged values in place.
      const suppressedHeaders: Record<string, null> = {};
      for (const line of (process.env.OPENAI_CUSTOM_HEADERS || "").split("\n")) {
        const colon = line.indexOf(":");
        if (colon > 0) suppressedHeaders[line.slice(0, colon).trim()] = null;
      }
      openAIArgs.defaultHeaders = {
        ...(openAIArgs.defaultHeaders ?? {}),
        ...suppressedHeaders,
      } as any;
    }

    // Bound time-to-first-byte and make retries observable.
    //
    // Before this, the client was constructed with `baseURL`/`apiKey` only, so the
    // SDK defaults applied: a 10 minute timeout and 2 *silent* retries per request.
    // A provider that accepted the connection and then never emitted a byte produced
    // no log line for up to ~30 minutes — indistinguishable from a wedged process.
    //
    // `maxRetries: 0` moves retrying to the one layer that logs it
    // (`chat()`'s loop, which already reports `Retry attempt N`), so there is exactly
    // one retry policy in play and every attempt appears in the record. The timeout
    // is applied to the response headers only, so long streams are unaffected.
    openAIArgs.timeout = this.providerTimeoutMs();
    openAIArgs.maxRetries = 0;

    this.endpoint = { providerId, baseURL: openAIArgs.baseURL };
    this.ai = new OpenAI(openAIArgs);
  }

  /** True when requests go to `/responses` instead of `/chat/completions`. */
  private get usesResponses(): boolean {
    return usesResponsesApi(this.endpoint?.providerId, this.endpoint?.baseURL, this.chatState?.modelId);
  }

  /**
   * The registry's `endpointUrl` for a provider, if any. Matches the id
   * case-insensitively, since conversations carry a lowercased provider id while
   * registry ids may be mixed case (e.g. "Gateway").
   */
  private async resolveRegistryEndpointUrl(providerId: string): Promise<string | undefined> {
    return resolveRegistryEndpointUrl(this.providerService, providerId);
  }

  // --- Tool definitions ---

  private async getToolsDefinitions(): Promise<ChatCompletionTool[]> {
    const tools: ChatCompletionTool[] = [];
    let chatTools = this.chatState?.tools;

    if (chatTools === undefined || chatTools === null) {
      const macros = await this.macroService.listMacrosForPersona(this.chatState.personaId);
      const dynamicTools: MacroToolDefinition[] = [];
      macros.forEach((macro: MacroComponentDefinition<unknown>) => {
        if (macro.tools) {
          macro.tools.forEach((tool: MacroToolDefinition) => {
            if (tool.type === "function") {
              dynamicTools.push(tool);
            }
          });
        }
      });
      chatTools = dynamicTools;
    }

    const seen = new Set<string>();
    chatTools.forEach((tool: MacroToolDefinition) => {
      if (tool.type === "function" && tool.function?.name) {
        if (seen.has(tool.function.name)) return;
        seen.add(tool.function.name);
        const { function: func } = tool;
        tools.push({
          type: "function",
          function: {
            name: func.name,
            description: func.description || "",
            parameters: func.parameters as Record<string, unknown>,
          },
        });
      }
    });

    return sortByName(tools, (tool: any) => tool.function.name);
  }

  // --- Prompt building ---

  private async createPrompt(
    message: string | any[],
    providerConfig?: ReactorProviderConfig,
  ): Promise<OpenAI.Chat.Completions.ChatCompletionCreateParams> {
    const { chatState } = this;
    const { modelId } = chatState;
    const history = completeToolIds(chatState.history);
    const usesResponses = this.usesResponses;

    const systemMessages: ChatCompletionMessageParam[] = [];
    const conversationMessages: ChatCompletionMessageParam[] = [];

    history.forEach((msg) => {
      if (!msg) return;

      if (msg.role === "system" && msg.content) {
        systemMessages.push({ role: "system", content: msg.content as string });
      } else if (msg.role === "user" && msg.content) {
        // Content may be a plain string OR an array of multimodal content parts
        // (e.g. [{ type: "text", ... }, { type: "image_url", ... }]) — preserve
        // it verbatim so historical vision turns keep the image parts.
        conversationMessages.push({ role: "user", content: msg.content as any });
      } else if (msg.role === "assistant") {
        const toolCalls = (msg as any).tool_calls;
        // Not a chat completions field: `toResponsesRequest` uses it to send the reasoning back.
        const items = usesResponses ? responseItemsOf((msg as any).thinking_blocks) : undefined;
        const replay: Record<string, unknown> = items ? { response_items: items } : {};
        if (toolCalls && Array.isArray(toolCalls) && toolCalls.length > 0) {
          conversationMessages.push({
            role: "assistant",
            content: (msg.content as string) || null,
            tool_calls: toolCalls.map((tc: any) => ({
              id: tc.id?.toString() || tc._id?.toString(),
              type: "function" as const,
              function: {
                name: tc.function?.name || tc.name,
                arguments: typeof tc.function?.arguments === "string"
                  ? tc.function.arguments
                  : JSON.stringify(tc.function?.arguments ?? tc.args ?? {}),
              },
            })),
            ...replay,
          });
        } else if (msg.content) {
          conversationMessages.push({ role: "assistant", content: msg.content as string, ...replay });
        }
      } else if (msg.role === "tool") {
        const toolCallId = (msg as any).tool_call_id;
        if (toolCallId) {
          conversationMessages.push({
            role: "tool",
            tool_call_id: toolCallId,
            content: typeof msg.content === "string"
              ? msg.content
              : JSON.stringify((msg as any).tool_results || msg.content || ""),
          });
        }
      }
    });

    // The attachment message in the history already lists a file, so only files no message names
    // are listed here. System messages stay at the front, because some providers enforce "system
    // first" (Jinja templates).
    const filesNote = unnamedFilesNote(history, chatState.files);
    if (filesNote) systemMessages.push({ role: "system", content: filesNote });

    // System messages first, then conversation history, then the current user turn.
    const messages: ChatCompletionMessageParam[] = [
      ...systemMessages,
      ...conversationMessages,
    ];

    messages.push({
      role: "user",
      content: message as any,
    });

    // Last thing before the payload leaves: guarantee the tool-call closure invariant the provider
    // enforces. Placed here, not earlier, so it also covers the current turn's appended message.
    const payloadMessages = this.closeToolCallGaps(messages);

    // Augmented per-request config (structured output, sampling, reasoning, tool_choice).
    const augmented = toOpenAIParams(providerConfig);
    if (!usesResponses && providerConfig?.resolvedThinking?.reasoning) {
      // The level was chosen for the registry's endpoint, but the credentials point to one that
      // would refuse it.
      delete augmented.reasoning;
      this.warnToSessionLog(
        "OpenAIService: the thinking level was not sent, because this endpoint has no Responses API. The model uses its own default.",
        { provider: this.endpoint?.providerId, model: modelId, sessionId: chatState.id },
      );
    }

    const tools = await this.getToolsDefinitions();
    const supportsFunctionCalling = await this.modelSupportsFunctionCalling();
    // Structured output is mutually exclusive with the tool loop — when a caller
    // requests it (without an explicit tool choice) we do not attach tools.
    const attachTools =
      supportsFunctionCalling &&
      tools.length > 0 &&
      !structuredOutputDisablesTools(providerConfig);

    const base: OpenAI.Chat.Completions.ChatCompletionCreateParams = attachTools
      ? {
          model: modelId,
          messages: payloadMessages,
          tools,
          parallel_tool_calls: true,
          tool_choice: "auto",
        }
      : {
          model: modelId,
          messages: payloadMessages,
        };

    // Merge augmented config last so callers can override defaults (e.g. tool_choice).
    const payload = { ...base, ...augmented };
    validateFinalThinkingPayload('openai', payload, modelId);
    return this.withPromptCache(payload);
  }

  /** Undefined without a conversation: one key for all of those would send them to one server. */
  private get conversationKey(): string | undefined {
    const id = this.chatState?.id;
    return id ? conversationCacheKey(`${id}`) : undefined;
  }

  /**
   * Adds the cache fields. OpenAI marks the last message by itself, so explicit breakpoints go on
   * the part of the system prompt that every conversation shares and on the anchors of a long
   * conversation.
   */
  private withPromptCache<T extends OpenAI.Chat.Completions.ChatCompletionCreateParams>(payload: T): T {
    const dialect = this.promptCaching?.dialect;
    if (dialect !== "openai-key" && dialect !== "openai-breakpoints") return payload;
    const key = this.conversationKey;
    const keyed: T = { ...(key ? { prompt_cache_key: key } : {}), ...payload };
    if (dialect === "openai-key") return keyed;

    const messages: any[] = [...keyed.messages];
    const first = messages[0];
    if (first?.role === "system" && typeof first.content === "string") {
      const { stable, session } = splitSessionInstructions(first.content);
      if (stable.trim()) {
        messages[0] = withBreakpoint({
          ...first,
          content: [{ type: "text", text: stable }, ...(session ? [{ type: "text", text: `\n${session}` }] : [])],
        }, 0);
      }
    }

    // Tool calls and ids are not content, but a cached prefix includes them.
    const firstTurn = messages.findIndex((message) => message.role !== "system");
    const head = firstTurn < 0 ? messages : messages.slice(0, firstTurn);
    // The Responses API takes no breakpoint on assistant text, so that type is not cacheable below.
    const textType = (role: string) => (role === "assistant" && this.usesResponses ? "output_text" : "text");
    const wire = messages.slice(head.length).map(({ role, content, ...rest }) => ({
      role,
      content: [
        ...(typeof content === "string" ? [{ type: textType(role), text: content }] : Array.isArray(content) ? content : []),
        ...(Object.keys(rest).length > 0 ? [{ type: "fields", ...rest }] : []),
      ],
    }));
    // Counts the marker OpenAI places itself, on the last message, among the four.
    const markers = this.planMessageMarkers(wire, [keyed.tools, head], 1, {
      cacheable: (part) => part?.type === "text" && !!`${part.text ?? ""}`.trim(),
    });
    for (const marker of markers) {
      if (marker.kind !== "anchor") continue;
      const index = head.length + marker.message;
      messages[index] = withBreakpoint(messages[index], marker.block);
    }
    return { ...keyed, messages };
  }

  /** Sends a request, and once more without its cache fields if the endpoint refuses them. */
  private createCompletion(prompt: any): Promise<any> {
    const marked = this.marksPromptCache;
    return this.sendWithMarkerFallback(async () => {
      // Only after a refusal. With caching off, a cache field in the request is the caller's own.
      const request = marked && !this.marksPromptCache ? withoutCacheFields(prompt) : prompt;
      if (this.usesResponses) return this.createResponse(request);
      const conversation = this.promptCaching?.dialect === "xai" ? this.conversationKey : undefined;
      return conversation
        ? this.ai.chat.completions.create(request, { headers: { "x-grok-conv-id": conversation } })
        : this.ai.chat.completions.create(request);
    });
  }

  /**
   * Sends a chat payload to the Responses API and returns the chat completion, or its stream.
   * Sends it again without the reasoning of earlier turns, or without asking for a summary, when
   * that is what the API refused. Both refusals come before any output.
   */
  private async createResponse(chat: any): Promise<any> {
    const sessionId = this.chatState?.id;
    let replayReasoning = true;
    for (;;) {
      const { request, dropped } = toResponsesRequest(chat, { replayReasoning, summary: !this.summariesRefused });
      if (dropped.length > 0) {
        this.warnToSessionLog("OpenAIService: left out settings this model does not take", { model: chat.model, dropped, sessionId });
      }
      try {
        const response = await this.ai.responses.create(request as any, { timeout: this.providerTimeoutMs(chat) });
        return chat.stream ? toChatStream(response, chat.model) : toChatCompletion(response, chat.model);
      } catch (error: any) {
        if (request.reasoning?.summary && isSummaryRefusal(error)) {
          this.summariesRefused = true;
          this.warnToSessionLog("OpenAIService: reasoning summaries were refused; continuing without them", { error: error?.message, sessionId });
        } else if (replayReasoning && request.input.some((item: any) => item.type === "reasoning") && isReasoningReplayRefusal(error)) {
          replayReasoning = false;
          this.warnToSessionLog("OpenAIService: earlier reasoning was refused; sending the request without it", { error: error?.message, sessionId });
        } else {
          throw error;
        }
      }
    }
  }

  /** Notes where the request's markers are, with the usage the provider reported. */
  private recordCompletionUsage(usage: any): void {
    if (usage) this.recordPromptCache(extractUsage({ usage }));
  }

  /**
   * Emit a provider warning to the global context AND to this conversation's
   * `session.log`.
   *
   * WHY THIS EXISTS
   * ---------------
   * `this.context.warn(...)` goes to the server log. The per-conversation log
   * (`REACTORY_DATA/profiles/{userId}/chats/{personaId}/{conversationId}/session.log`)
   * is a *different* winston logger owned by `ChatSessionResourceManager`, and the two
   * never cross. A provider has no reference to `ReactorConversationService`, so before
   * this helper every diagnostic a provider emitted was invisible in the very file an
   * investigation of a wedged conversation reads — which is how a synthetic "no result
   * recorded" placeholder could be sent on every request of a stuck session with no
   * trace in that session's log.
   *
   * `ChatSessionResourceManager` keeps a static registry keyed by conversationId, so the
   * manager for `this.chatState.id` is reachable from here without a new dependency.
   * Both writes are guarded: logging must never be the thing that fails a request.
   */
  private warnToSessionLog(message: string, meta?: Record<string, unknown>): void {
    this.logToSession("warn", message, meta);
  }

  /**
   * Emit a provider diagnostic to the global context AND to this conversation's
   * `session.log`.
   *
   * Why both: `this.context.*` lands in the server log, while the per-conversation
   * `session.log` (owned by `ChatSessionResourceManager`) is the artefact an
   * investigation of a wedged conversation actually reads. Until now only WARN
   * crossed that boundary, so every INFO diagnostic a provider emitted about a
   * request — whether it was dispatched, when the first byte arrived — was
   * invisible in exactly the file where its absence was being interpreted as
   * "the provider was silent". Both writes are guarded: logging must never be the
   * thing that fails a request.
   */
  private logToSession(
    level: "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ): void {
    try {
      const logger = (this.context as any)?.[level];
      if (typeof logger === "function") logger.call(this.context, message, meta);
    } catch {
      // Nothing useful left to do — never propagate out of a log call.
    }

    const conversationId = this.chatState?.id ? String(this.chatState.id) : "";
    if (!conversationId) return;

    try {
      const sessionLogger: any = ChatSessionResourceManager.forSession(conversationId);
      const sessionLog = sessionLogger?.[level];
      if (typeof sessionLog === "function") sessionLog.call(sessionLogger, message, meta);
    } catch {
      // as above
    }
  }

  /**
   * Deadline for the provider to *start* answering, in milliseconds.
   *
   * This bounds time-to-first-byte, not the whole turn. The OpenAI SDK clears its
   * own timer as soon as the fetch promise resolves (i.e. response headers), so a
   * long stream is not truncated by it — see `fetchWithTimeout` in
   * `openai/core.js`. The same is true of the `Promise.race` guards below, which
   * only cover the pre-stream phase.
   *
   * Why this exists: with no timeout configured the SDK default is 10 minutes per
   * attempt with 2 silent retries, so a provider that accepts a request and never
   * answers looks exactly like a hung process for up to ~30 minutes. That is the
   * observation that opened REACTORY-302016408/20261104/523706518 — 4 min 17 s of
   * total silence with no log line either way.
   */
  private providerTimeoutMs(prompt?: any): number {
    const configured = Number(process.env.REACTOR_PROVIDER_TIMEOUT_MS);
    if (Number.isFinite(configured) && configured > 0) return configured;
    // At these levels a model can think for minutes without sending anything.
    if (this.usesResponses && ["high", "xhigh", "max"].includes(requestedEffort(prompt) ?? "")) return 600_000;
    return 180_000;
  }

  /**
   * Make the payload satisfy the tool-call closure invariant the provider enforces.
   *
   * THE INVARIANT IS ABOUT ORDER. THIS IS THE PART THAT IS EASY TO GET WRONG
   *
   * OpenAI-compatible endpoints reject a transcript with
   *
   *   `400 An assistant message with 'tool_calls' must be followed by tool messages responding to
   *    each 'tool_call_id'. (insufficient tool messages following tool_calls message)`
   *
   * and the error is *not retryable*, so one violation makes every later turn on that conversation
   * fail identically and permanently. Reading the message suggests the requirement is that each
   * call is *answered*; it is not. It is that the call is immediately **followed** by its results,
   * before any other message. A transcript in which every call has a result, but one result sits
   * later than its call, fails exactly the same way — and looks fine to any check that only counts
   * matches. That gap was real: the first version of this guard keyed on "is this call answered
   * anywhere", passed its own test helper (which *did* check adjacency), and left a live session
   * broken because the result existed four messages too late.
   *
   * So the rule here is positional. Tool results are re-emitted **by ownership**: walk the
   * transcript, and after each assistant message that carries `tool_calls`, emit that message's
   * results in call order — taking each result from wherever it was, and synthesising one only when
   * the call genuinely has no result anywhere. Anything left over answers no call and is discarded.
   *
   * WHY RELOCATING IS RIGHT, NOT MERELY CONVENIENT
   *
   * A result belongs to the call it answers. If the store has it four messages late, the transcript
   * is already wrong and cannot be sent at all; putting it back with its call is the *more* faithful
   * reconstruction, and the alternative — synthesising "no result was recorded" for a call that DID
   * produce a result — would throw away the tool's actual output and mislead the model. Where does
   * the mis-ordering come from? Concurrent turns appending to one conversation (see
   * `ReactorConversationService.sendMessage`, which claims the `processing` flag but historically did
   * not consult it), so the store legitimately holds interleaved appends.
   *
   * WHAT IT DELIBERATELY DOES NOT DO
   *
   * It does **not** repair the stored transcript. Everything here is in-payload, so the real defect
   * stays visible to the store's own checks and to the message log. A guard that wrote back would
   * erase the evidence of the bug that caused the malformation — and, for the ordering case, would
   * silently rewrite conversation history on every request.
   */
  private closeToolCallGaps(
    messages: ChatCompletionMessageParam[]
  ): ChatCompletionMessageParam[] {
    const PLACEHOLDER =
      "[No result was recorded for this tool call. The tool did not report an output — treat the call as unavailable and continue without its result.]";

    const input = messages as any[];

    // Results are placed by ownership, so index them by the call they answer first. One result per
    // call is all the provider accepts, so a repeat is not usable and is reported instead of placed.
    const resultsById = new Map<string, any>();
    const duplicateResultIds: string[] = [];
    const unkeyedResultCount = { n: 0 };
    for (const raw of input) {
      if (raw?.role !== "tool") continue;
      const id = raw?.tool_call_id ? String(raw.tool_call_id) : null;
      if (!id) {
        unkeyedResultCount.n += 1;
        continue;
      }
      if (resultsById.has(id)) {
        duplicateResultIds.push(id);
        continue;
      }
      resultsById.set(id, raw);
    }

    // Which results were ALREADY in the right place? Used only for reporting, so a transcript that
    // merely needed synthesis is not described as having been reordered (and vice versa).
    const alreadyAdjacent = new Set<string>();
    for (let i = 0; i < input.length; i += 1) {
      const message = input[i];
      if (message?.role !== "assistant" || !Array.isArray(message.tool_calls)) continue;
      let cursor = i + 1;
      for (const call of message.tool_calls) {
        const following = input[cursor];
        if (
          following?.role === "tool" &&
          call?.id &&
          String(following.tool_call_id) === String(call.id)
        ) {
          alreadyAdjacent.add(String(call.id));
          cursor += 1;
        }
      }
    }

    const out: ChatCompletionMessageParam[] = [];
    const synthesised: Array<{ id: string; name: string }> = [];
    const relocated: string[] = [];
    const consumed = new Set<string>();

    for (const message of input) {
      // Tool results are never emitted in place; they are emitted by the loop below, attached to the
      // call that owns them. Anything still unconsumed at the end answered no call.
      if (message?.role === "tool") continue;

      out.push(message);

      if (
        message?.role !== "assistant" ||
        !Array.isArray(message.tool_calls) ||
        message.tool_calls.length === 0
      ) {
        continue;
      }

      // Immediately after the call: its results, in the order the model asked for them. This is what
      // makes the invariant structural rather than something a later pass has to verify.
      for (const call of message.tool_calls) {
        const id = call?.id ? String(call.id) : null;
        if (!id) continue;

        const existing = resultsById.get(id);
        if (existing) {
          out.push(existing);
          consumed.add(id);
          if (!alreadyAdjacent.has(id)) relocated.push(id);
        } else {
          out.push({
            role: "tool",
            tool_call_id: id,
            content: PLACEHOLDER,
          } as ChatCompletionMessageParam);
          synthesised.push({ id, name: call?.function?.name || call?.name || "unknown" });
        }
      }
    }

    const orphanedResults = [
      ...Array.from(resultsById.keys()).filter((id) => !consumed.has(id)),
      ...duplicateResultIds,
    ];

    if (synthesised.length > 0) {
      // This warning USED to go to the global context only, so it never reached
      // `session.log` — the one file someone actually reads when a conversation wedges.
      // A placeholder result is never a normal event: it means a tool call reached the
      // provider with no result anywhere in the stored transcript, i.e. a turn discarded
      // a batch (see `describeAbandonedToolCalls`) or a result was lost. The place that
      // has to show that is the session's own log, next to the dispatch lines.
      //
      // Routing only — the closure logic above is untouched, the placeholder is still
      // synthesised, and the stored transcript is still left alone so the defect stays
      // visible in the store.
      //
      // The sibling warnings below (reordered / orphaned results) are deliberately left on
      // context-only logging: they report duplicate and mis-ordered results, which a
      // separate work package owns, and mixing that reporting in here would make two
      // changes indistinguishable in review.
      this.warnToSessionLog(
        "OpenAIService: tool call(s) had no result anywhere in the transcript; sent a synthetic 'no result recorded' result in-payload. The stored transcript was NOT modified — the gap is real and should be investigated.",
        {
          count: synthesised.length,
          toolCalls: synthesised.map((c) => `${c.name}(${c.id})`),
          toolCallIds: synthesised.map((c) => c.id),
          sessionId: this.chatState?.id,
        }
      );
    }

    if (relocated.length > 0) {
      this.context.warn(
        "OpenAIService: tool result(s) were not adjacent to their tool call; moved them into position in-payload so the request is valid. This is an ORDERING defect (the store holds the results later than their calls — typically interleaved appends from overlapping turns), not a missing result. The stored transcript was NOT modified.",
        {
          count: relocated.length,
          toolCallIds: relocated,
          sessionId: this.chatState?.id,
        }
      );
    }

    if (orphanedResults.length > 0 || unkeyedResultCount.n > 0) {
      this.context.warn(
        "OpenAIService: dropped tool result(s) answering no tool call (including duplicate results for one call, which providers accept only once).",
        {
          count: orphanedResults.length + unkeyedResultCount.n,
          toolCallIds: orphanedResults,
          unkeyed: unkeyedResultCount.n,
          sessionId: this.chatState?.id,
        }
      );
    }

    return out;
  }

  // --- Streaming request handling ---

  /**
   * Handles a streaming AI request using TokenPacer + StreamingEventFactory,
   * sending token, reasoning, tool_call, and completion events to the client
   * at a normalised cadence.
   */
  private async handleStreamingRequest(args: {
    sessionId: string;
    prompt: OpenAI.Chat.Completions.ChatCompletionCreateParams;
    messageId?: string;
  }): Promise<OpenAI.Chat.Completions.ChatCompletion> {
    const { sessionId, prompt, messageId } = args;
    const ids: StreamingEventIds = {
      sessionId,
      conversationId: sessionId,
      messageId: messageId ?? "",
    };

    // Resolve per-persona pacing configuration
    const pacerCfg = this.chatState?.persona?.config?.streamingPace ?? {};

    // -- Create pacers for tokens and reasoning --
    let accumulatedText = "";
    let accumulatedReasoning = "";

    const tokenPacer = new TokenPacer({
      ...pacerCfg,
      onFlush: async (text) => {
        const event = StreamingEventFactory.createTokenEvent(
          text, accumulatedText.length, ids,
        );
        await this.streamingTransportManager.sendEventToSession(sessionId, event);
      },
    });

    const reasoningPacer = new TokenPacer({
      minChunkSize: pacerCfg.minChunkSize ?? 20,
      maxChunkSize: pacerCfg.maxChunkSize ?? 120,
      targetIntervalMs: pacerCfg.targetIntervalMs,
      flushTimeoutMs: pacerCfg.flushTimeoutMs,
      onFlush: async (text) => {
        const event = StreamingEventFactory.createReasoningEvent(
          text, accumulatedReasoning.length, ids,
        );
        await this.streamingTransportManager.sendEventToSession(sessionId, event);
      },
    });

    // -- Open the streaming API connection --
    //
    // Everything from here to the first byte used to be unobservable: no line
    // before the request, none when the first chunk arrived, none at completion.
    // A provider that accepted the request and then never answered therefore
    // produced total silence for as long as the SDK permitted (10 minutes × 2
    // silent retries), which is indistinguishable from a wedged process. These
    // three lines are the measurement that splits that question in half.
    const requestStartedAt = Date.now();
    const requestId = new ObjectId().toString().slice(-8);
    const timeoutMs = this.providerTimeoutMs(prompt);
    const providerId = this.chatState?.persona?.providerId ?? null;
    const requestMessages = (prompt as any)?.messages;
    const requestModel = (prompt as any)?.model ?? this.chatState?.modelId ?? null;

    let payloadBytes: number | null = null;
    try {
      payloadBytes = Buffer.byteLength(JSON.stringify(prompt), "utf8");
    } catch {
      payloadBytes = null;
    }

    this.logToSession("info", "[provider-request] dispatching streaming request", {
      requestId,
      provider: providerId,
      model: requestModel,
      messageCount: Array.isArray(requestMessages) ? requestMessages.length : null,
      lastMessageRole: Array.isArray(requestMessages) && requestMessages.length > 0
        ? requestMessages[requestMessages.length - 1]?.role ?? null
        : null,
      toolCount: Array.isArray((prompt as any)?.tools) ? (prompt as any).tools.length : 0,
      payloadBytes,
      estimatedPromptTokens: payloadBytes === null ? null : Math.ceil(payloadBytes / 4),
      timeoutMs,
      sessionId,
    });

    let stream: Awaited<ReturnType<typeof this.ai.chat.completions.create>>;
    let headersTimer: NodeJS.Timeout | undefined;
    try {
      stream = await Promise.race([
        this.createCompletion({
          ...prompt,
          stream: true,
          stream_options: { include_usage: true },
        }),
        // Belt and braces over the SDK's own timeout: that one only starts once
        // `fetch` is called, so a stall before dispatch would still be silent.
        new Promise<never>((_, reject) => {
          headersTimer = setTimeout(() => {
            reject(
              new AIProviderError(
                `Provider ${providerId ?? "unknown"} did not respond within ${timeoutMs} ms ` +
                `(no response headers; model=${String(requestModel)}).`,
              ),
            );
          }, timeoutMs);
        }),
      ]);
      this.logToSession("info", "[provider-request] response headers received", {
        requestId,
        provider: providerId,
        model: requestModel,
        elapsedMs: Date.now() - requestStartedAt,
        sessionId,
      });
    } catch (error: any) {
      const errorEvent = StreamingEventFactory.createErrorEvent(
        error.code || error.status || "CONNECTION_ERROR",
        error.message || "Failed to connect to AI provider",
        { recoverable: false },
        ids,
      );
      try {
        await this.streamingTransportManager.sendEventToSession(sessionId, errorEvent);
      } catch (_) { /* transport may not be available */ }
      throw new AIProviderError(
        `Failed to connect to AI provider: ${error.message || error.toString()}`,
      );
    } finally {
      if (headersTimer) clearTimeout(headersTimer);
    }

    const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
    let currentToolCall: { id?: string; name?: string; arguments?: string } | null = null;
    let finishReason: string | null = null;
    let completionId: string | null = null;
    let thinkingBlocks: any[] | undefined;
    let model = "";
    let streamUsage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null = null;

    // Idle watchdog. Headers are not an answer: a provider can accept the
    // request, send 200, and then emit nothing — and it can also go silent part
    // way through a stream. Either way the turn hangs for as long as the socket
    // lives. The timer is armed at dispatch and re-armed on every chunk, so it
    // measures silence rather than total duration.
    //
    // When the deadline expires the request is aborted and the turn is *ended*
    // (with an error event the client can act on) instead of left to the SDK.
    let chunkCount = 0;
    let firstChunkAt: number | null = null;
    let lastChunkAt: number | null = null;
    let timedOut = false;
    let watchdog: NodeJS.Timeout | undefined;

    const armWatchdog = (delayMs: number) => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        timedOut = true;
        this.warnToSessionLog(
          chunkCount === 0
            ? "[provider-stream] no chunk received before the deadline; aborting the provider request and ending the turn"
            : "[provider-stream] stream went silent mid-response; aborting the provider request and ending the turn",
          {
            requestId,
            provider: providerId,
            model: requestModel,
            sessionId,
            chunkCount,
            silentForMs: lastChunkAt === null ? null : Date.now() - lastChunkAt,
            elapsedMs: Date.now() - requestStartedAt,
            timeoutMs,
          },
        );
        try {
          (stream as any)?.controller?.abort?.();
        } catch {
          // best effort — the iterator also ends when the socket closes
        }
      }, delayMs);
    };

    armWatchdog(Math.max(1_000, timeoutMs - (Date.now() - requestStartedAt)));

    try {
      for await (const chunk of stream) {
        chunkCount += 1;
        lastChunkAt = Date.now();
        // Re-arm against silence, not against total duration: a long answer is
        // not a stalled one.
        armWatchdog(timeoutMs);
        if (firstChunkAt === null) {
          firstChunkAt = Date.now();
          this.logToSession("info", "[provider-stream] first chunk received", {
            requestId,
            provider: providerId,
            model: requestModel,
            sessionId,
            elapsedMs: firstChunkAt - requestStartedAt,
            chunkCount,
          });
        }

        // Usage arrives on a FINAL chunk whose `choices` array is empty when
        // `stream_options.include_usage` is set (OpenAI, xAI, Azure and the local
        // OpenAI-compatible servers all do this). It must be read BEFORE the
        // "no choice" early-continue below, otherwise every streamed turn reports
        // no usage at all and the caller has nothing to price the turn with.
        if ((chunk as any).usage) {
          streamUsage = (chunk as any).usage;
          this.recordCompletionUsage(streamUsage);
        }

        if ((chunk as any).thinking_blocks) thinkingBlocks = (chunk as any).thinking_blocks;

        const choice = chunk.choices[0];
        if (!choice) continue;

        if (!completionId && chunk.id) completionId = chunk.id;
        if (!model && chunk.model) model = chunk.model;

        const delta = choice.delta;

        // Feed content tokens into the pacer
        if (delta?.content) {
          accumulatedText += delta.content;
          tokenPacer.add(delta.content);
        }

        // Feed reasoning/thinking tokens
        // OpenAI o1/o3 uses `reasoning_content`, xAI Grok uses `reasoning`
        const reasoningContent = (delta as any)?.reasoning_content
          || (delta as any)?.reasoning;
        if (reasoningContent) {
          accumulatedReasoning += reasoningContent;
          reasoningPacer.add(reasoningContent);
        }

        // Accumulate tool calls from deltas
        if (delta?.tool_calls) {
          for (const tc of delta.tool_calls) {
            if (tc.id) {
              if (currentToolCall?.id && currentToolCall?.name) {
                toolCalls.push({
                  id: currentToolCall.id,
                  name: currentToolCall.name,
                  arguments: currentToolCall.arguments || "",
                });
              }
              currentToolCall = {
                id: tc.id,
                name: tc.function?.name || "",
                arguments: tc.function?.arguments || "",
              };
            } else if (currentToolCall && tc.function) {
              if (tc.function.name) {
                currentToolCall.name = (currentToolCall.name || "") + tc.function.name;
              }
              if (tc.function.arguments) {
                currentToolCall.arguments = (currentToolCall.arguments || "") + tc.function.arguments;
              }
            }
          }
        }

        if (choice.finish_reason) {
          finishReason = choice.finish_reason;
        }

      }

      // Flush remaining buffered tokens after stream ends
      await tokenPacer.flush();
      await reasoningPacer.flush();
    } catch (streamError: any) {
      tokenPacer.destroy();
      reasoningPacer.destroy();
      const errorEvent = StreamingEventFactory.createErrorEvent(
        streamError.code || "STREAM_ERROR",
        streamError.message || "Stream interrupted",
        { recoverable: false },
        ids,
      );
      try {
        await this.streamingTransportManager.sendEventToSession(sessionId, errorEvent);
      } catch (_) { /* best-effort */ }
      throw new AIProviderError(
        `AI provider stream interrupted: ${streamError.message || streamError.toString()}`,
      );
    } finally {
      if (watchdog) {
        clearTimeout(watchdog);
        watchdog = undefined;
      }
      tokenPacer.destroy();
      reasoningPacer.destroy();
    }

    if (timedOut && !finishReason) {
      finishReason = "provider_timeout";
      const timeoutEvent = StreamingEventFactory.createErrorEvent(
        "PROVIDER_TIMEOUT",
        `Provider ${providerId ?? "unknown"} produced no output within ${timeoutMs} ms; ` +
        `the request was aborted and the turn was ended. Retrying usually succeeds.`,
        { recoverable: true },
        ids,
      );
      try {
        await this.streamingTransportManager.sendEventToSession(sessionId, timeoutEvent);
      } catch (_) { /* best effort */ }
    }

    this.logToSession(timedOut ? "warn" : "info", "[provider-stream] stream finished", {
      requestId,
      provider: providerId,
      model: requestModel,
      sessionId,
      elapsedMs: Date.now() - requestStartedAt,
      chunkCount,
      firstChunkMs: firstChunkAt === null ? null : firstChunkAt - requestStartedAt,
      finishReason,
      timedOut,
      textLength: accumulatedText.length,
      reasoningLength: accumulatedReasoning.length,
      toolCallCount: toolCalls.length,
      promptTokens: streamUsage?.prompt_tokens ?? null,
      completionTokens: streamUsage?.completion_tokens ?? null,
    });

    // Flush final tool call
    if (currentToolCall?.id && currentToolCall?.name) {
      toolCalls.push({
        id: currentToolCall.id,
        name: currentToolCall.name,
        arguments: currentToolCall.arguments || "",
      });
    }

    // Send tool_call events to client (suppress only in AUTO mode — server handles those).
    // isComplete is false because the tool has not been executed yet — the client will
    // prompt the user (PROMPT/PLAN) or auto-execute (SAFE_AUTO) based on the approval mode.
    const toolApprovalMode = this.chatState?.toolApprovalMode;
    if (toolApprovalMode !== ToolApprovalMode.AUTO) {
      for (const tc of toolCalls) {
        const event = StreamingEventFactory.createToolCallEvent(
          tc.id, tc.name, tc.arguments, false, undefined, ids,
        );
        await this.streamingTransportManager.sendEventToSession(sessionId, event);
      }
    }

    // Send completion event (defer in AUTO mode with pending tool calls)
    const hasPendingAutoToolCalls =
      toolApprovalMode === ToolApprovalMode.AUTO && toolCalls.length > 0;

    if (!hasPendingAutoToolCalls) {
      const completionEvent = StreamingEventFactory.createCompletionEvent(
        accumulatedText,
        finishReason || "stop",
        accumulatedReasoning || undefined,
        ids,
      );
      (completionEvent.data as any).responseLanguage = this.responseLanguageState?.responseLanguage;
      await this.streamingTransportManager.sendEventToSession(sessionId, completionEvent);
    }

    // Reconstruct a ChatCompletion-shaped result for the caller
    return {
      id: completionId || new ObjectId().toString(),
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: accumulatedText || null,
          tool_calls: toolCalls.length > 0
            ? toolCalls.map((tc) => ({
                id: tc.id,
                type: "function" as const,
                function: { name: tc.name, arguments: tc.arguments },
              }))
            : undefined,
          ...(thinkingBlocks ? { thinking_blocks: thinkingBlocks } : {}),
        },
        finish_reason: finishReason || "stop",
      }],
      usage: streamUsage
        ? {
            promptTokens: streamUsage.prompt_tokens,
            completionTokens: streamUsage.completion_tokens,
            totalTokens: streamUsage.total_tokens,
            prompt_tokens: streamUsage.prompt_tokens,
            completion_tokens: streamUsage.completion_tokens,
            total_tokens: streamUsage.total_tokens,
            // Prompt-cache split, carried through verbatim so cost is priced at
            // the hit/miss rates. OpenAI reports cached tokens under
            // `prompt_tokens_details.cached_tokens`; DeepSeek reports
            // `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`. Reading
            // only the token totals here is what made every cache-heavy turn
            // look ~10x over the provider's own bill.
            prompt_tokens_details: (streamUsage as any).prompt_tokens_details,
            promptTokensDetails: (streamUsage as any).prompt_tokens_details,
            prompt_cache_hit_tokens: (streamUsage as any).prompt_cache_hit_tokens,
            prompt_cache_miss_tokens: (streamUsage as any).prompt_cache_miss_tokens,
            promptCacheHitTokens: (streamUsage as any).prompt_cache_hit_tokens,
            promptCacheMissTokens: (streamUsage as any).prompt_cache_miss_tokens,
          }
        : undefined,
      // Carry reasoning through for persistence by the conversation service
      reasoning: accumulatedReasoning || undefined,
    } as any;
  }

  // --- AI response ---

  /**
   * Decide whether a message carries content worth sending to the model.
   *
   * Handles BOTH plain string content and multimodal (array) content parts:
   * a `text` part counts when it holds non-whitespace text, an `image_url` part
   * counts when it carries a url, and unknown part types are retained so future
   * modalities are never silently dropped.
   *
   * This is deliberately permissive. The previous string-only check discarded
   * every vision turn, which (a) silently stripped the screenshot from the
   * prompt and (b) tripped the "has a user message" guard below — surfacing as
   * `AI-PROVIDER-500 No valid messages found in prompt` whenever the
   * image-bearing turn was the only user message in the prompt.
   */
  private hasRenderableContent(msg: any): boolean {
    if (!msg) return false;
    // Tool results and assistant tool-call turns are valid regardless of content.
    if (msg.role === "tool") return true;
    if (msg.role === "assistant" && msg.tool_calls?.length > 0) return true;

    const content = msg.content;
    if (typeof content === "string") return content.trim() !== "";

    if (Array.isArray(content)) {
      return content.some((part: any) => {
        if (!part) return false;
        if (typeof part === "string") return part.trim() !== "";
        if (part.type === "text") {
          return typeof part.text === "string" && part.text.trim() !== "";
        }
        if (part.type === "image_url") return !!part.image_url?.url;
        // Unknown/new part types: keep the message rather than drop the turn.
        return true;
      });
    }

    return false;
  }

  private async getAIResponse(
    prompt: OpenAI.Chat.Completions.ChatCompletionCreateParams,
    messageId?: string,
  ): Promise<OpenAI.Chat.Completions.ChatCompletion> {
    // Filter out empty/invalid messages
    if (prompt.messages && Array.isArray(prompt.messages)) {
      prompt.messages = prompt.messages.filter(
        (msg: OpenAI.ChatCompletionMessageParam) =>
          this.hasRenderableContent(msg),
      );

      if (
        prompt.messages.length === 0 ||
        !prompt.messages.some((msg) => msg.role === "user")
      ) {
        throw new AIProviderError("No valid messages found in prompt");
      }
    }

    if (this.streamingMode === StreamingMode.SSE) {
      return await this.handleStreamingRequest({
        sessionId: this.chatState.id ?? "",
        prompt,
        messageId,
      });
    }

    // Same request boundary as the streaming path: log before dispatch and after
    // the response, so a silent non-streaming call is attributable rather than
    // inferred. The timeout comes from the client (`initializeClient`) and covers
    // headers only.
    const requestStartedAt = Date.now();
    const requestId = new ObjectId().toString().slice(-8);
    const requestMessages = (prompt as any)?.messages;
    let payloadBytes: number | null = null;
    try {
      payloadBytes = Buffer.byteLength(JSON.stringify(prompt), "utf8");
    } catch {
      payloadBytes = null;
    }

    this.logToSession("info", "[provider-request] dispatching non-streaming request", {
      requestId,
      provider: this.chatState?.persona?.providerId ?? null,
      model: (prompt as any)?.model ?? this.chatState?.modelId ?? null,
      messageCount: Array.isArray(requestMessages) ? requestMessages.length : null,
      payloadBytes,
      estimatedPromptTokens: payloadBytes === null ? null : Math.ceil(payloadBytes / 4),
      timeoutMs: this.providerTimeoutMs(prompt),
      sessionId: this.chatState.id ?? "",
    });

    const response = await this.createCompletion(prompt) as OpenAI.Chat.Completions.ChatCompletion;
    this.recordCompletionUsage(response?.usage);

    this.logToSession("info", "[provider-request] non-streaming response received", {
      requestId,
      elapsedMs: Date.now() - requestStartedAt,
      finishReason: response?.choices?.[0]?.finish_reason ?? null,
      sessionId: this.chatState.id ?? "",
    });

    return response;
  }

  // --- Normalize to AIChatCompletion ---

  private normalizeCompletion(
    response: OpenAI.Chat.Completions.ChatCompletion,
  ): AIChatCompletion {
    const completion: AIChatCompletion = {
      id: new ObjectId(),
      object: "chat.completion",
      created: new Date(),
      choices: response.choices.map((choice) => ({
        index: choice.index,
        message: {
          role: choice.message.role,
          content: choice.message.content || "",
          tool_calls: choice.message.tool_calls
            ? choice.message.tool_calls.map((tc) => ({
                id: tc.id,
                type: tc.type,
                // openai 7 types a tool call as a discriminated union (function |
                // custom). The reactor only ever sends function tools, so a `custom`
                // call cannot be dispatched; it is normalised to an empty function
                // instead of being dropped, which keeps the ids 1:1 with the response.
                // `!tc.function` is the same load-bearing guard as in factory.ts: an
                // OpenAI-compatible provider can pass through a typeless call with no
                // function payload, and reading tc.function.name would throw.
                function:
                  tc.type === "custom" || !tc.function
                    ? { name: "", arguments: "" }
                    : { name: tc.function.name, arguments: tc.function.arguments },
              }))
            : [],
          // Saved with the turn, so that the next request can send its reasoning back.
          ...((choice.message as any).thinking_blocks ? { thinking_blocks: (choice.message as any).thinking_blocks } : {}),
        },
        finish_reason: choice.finish_reason || "stop",
      })),
    };
    if (this.usesResponses && (response as any).reasoning) {
      (completion as any).reasoning = (response as any).reasoning;
    }
    if (response.usage) {
      completion.usage = {
        promptTokens: response.usage.prompt_tokens,
        completionTokens: response.usage.completion_tokens,
        totalTokens: response.usage.total_tokens,
        // Prompt-cache split; see the streaming path for why these are carried.
        prompt_tokens_details: (response.usage as any).prompt_tokens_details,
        promptTokensDetails: (response.usage as any).prompt_tokens_details,
        prompt_cache_hit_tokens: (response.usage as any).prompt_cache_hit_tokens,
        prompt_cache_miss_tokens: (response.usage as any).prompt_cache_miss_tokens,
        promptCacheHitTokens: (response.usage as any).prompt_cache_hit_tokens,
        promptCacheMissTokens: (response.usage as any).prompt_cache_miss_tokens,
      };
    }
    return completion;
  }

  // --- Retry helpers ---

  private isRetryableError(error: any): boolean {
    if (!error) return false;
    const msg = error.message?.toLowerCase() || "";
    const code = error.code?.toLowerCase() || "";
    const retryablePatterns = [
      "rate limit", "timeout", "timed out", "network", "connection",
      "econnreset", "temporary", "service unavailable", "internal server error",
      "bad gateway", "gateway timeout",
    ];
    if (retryablePatterns.some((p) => msg.includes(p) || code.includes(p))) {
      return true;
    }
    // Malformed / invalid tool-call errors are retryable: modifyMessageForRetry
    // coaches the model to emit a well-formed call (or plain text) on retry.
    return this.isToolCallError(error);
  }

  /**
   * Detect a malformed / invalid tool-call error worth a coached retry.
   * Deliberately narrow so genuine tool *execution* failures (e.g. a tool that
   * throws) are not retried — those won't be fixed by re-prompting.
   */
  private isToolCallError(error: any): boolean {
    const msg = error?.message?.toLowerCase() || "";
    const code = String(error?.code || "").toLowerCase();
    const mentionsTool =
      msg.includes("tool") || msg.includes("function") ||
      code.includes("tool") || code.includes("function");
    if (!mentionsTool) return false;
    const malformedSignals = [
      "malformed", "invalid", "parse", "arguments", "schema",
      "unexpected", "could not be processed",
    ];
    return malformedSignals.some((p) => msg.includes(p) || code.includes(p));
  }

  private modifyMessageForRetry(message: string | any[], lastError: any): string | any[] {
    // Multimodal turns must pass through untouched: interpolating an array into
    // the template below would flatten it to a comma-joined string and drop
    // every image part on the retry.
    if (typeof message !== "string") return message;

    const errorMsg = lastError?.message?.toLowerCase() || "";
    if (errorMsg.includes("tool") || errorMsg.includes("function")) {
      return (
        "SYSTEM NOTICE: your previous tool call could not be processed. " +
        "If you call a tool, use an exact declared tool name and provide arguments " +
        "as a single valid JSON object matching its schema; otherwise answer in plain text. " +
        `Now respond to: ${message}`
      );
    }
    return message;
  }

  // --- Public chat method ---

  async chat(
    params: AIChatParams & { persistState?: boolean },
  ): Promise<AIChatCompletion> {
    const {
      personaId,
      chatSessionId,
      message,
      role = "user",
      persistState = true,
      streamingMode = StreamingMode.NONE,
      providerConfig,
    } = params;

    const maxRetries = 2;
    let lastError: any;
    this.streamingMode = streamingMode;

    // Breadcrumb at the provider entry point. Without it, "LLM provider resolved"
    // is the last line before the network call whether the turn died in prompt
    // construction or in the provider itself — two very different defects.
    this.logToSession("info", "[provider-chat] entering provider call", {
      personaId,
      chatSessionId: chatSessionId ?? null,
      sessionId: this.chatState?.id ?? null,
      role,
      messageKind: typeof message === "string" ? "string" : Array.isArray(message) ? "parts" : typeof message,
      messageLength: typeof message === "string" ? message.length : null,
      streamingMode,
      historyLength: this.chatState?.history?.length ?? null,
    });

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        // Re-initialize if needed
        if (!this.ai || (chatSessionId && this.chatState?.id !== chatSessionId)) {
          const persona = await this.personaProvider.getPersona(personaId);
          if (!persona) {
            throw new AIProviderError(`Persona ${personaId} not found`);
          }
          await this.initialize(chatSessionId ?? "", persona);
        }

        const modifiedMessage = attempt > 1
          ? this.modifyMessageForRetry(message, lastError)
          : message;

        const messageId = new ObjectId();
        const prompt = await this.createPrompt(modifiedMessage, providerConfig);
        const response = await this.getAIResponse(prompt, messageId.toString());
        const completion = this.normalizeCompletion(response);

        // NOTE: We do NOT push the user message or assistant response to chatState.history here.
        // ReactorConversationService owns persistence of all conversation turns via atomic
        // $push operations and processAIResponse(). Pushing here would cause duplicates because:
        //   1. sendMessage() already $push-ed the user/tool message before calling us.
        //   2. loadChatState() loaded that message into this.chatState.history during initialize().
        //   3. processAIResponse() will $push the assistant response after we return.
        // Only persist if the caller explicitly opts in (e.g. standalone usage).
        if (persistState) {
          await this.persistChatState();
        }

        return completion;
      } catch (error: any) {
        lastError = error;
        if (attempt < maxRetries && this.isRetryableError(error)) {
          this.context.warn(
            `Retry attempt ${attempt} for OpenAI chat (${error.message})`,
            { error, attempt, maxRetries },
            "OpenAIService.chat",
          );
          const backoffDelay = Math.pow(2, attempt) * 1000;
          await new Promise((resolve) => setTimeout(resolve, backoffDelay));
          continue;
        }
        break;
      }
    }

    this.context.error(
      `Error in chat after ${maxRetries} attempts: ${lastError?.message ?? lastError?.toString()}`,
      { error: lastError, params },
      "OpenAIService.chat",
    );

    // Surface the error to the caller so the conversation service can
    // return a proper ReactorErrorResponse to the client.
    throw new AIProviderError(
      lastError?.message || "AI provider request failed after retries",
    );
  }

  // --- Service dependency setters ---

  setStreamingSessionManager(streamingSessionManager: StreamingSessionManager) {
    this.streamingSessionManager = streamingSessionManager;
  }

  setStreamingTransportManager(streamingTransportManager: StreamingTransportManager) {
    this.streamingTransportManager = streamingTransportManager;
  }

  async generateImage(params: AIImageGenerationParams): Promise<AIListResponse<AIImage>> {
    const persona = this.chatState?.persona;
    if (!this.ai) {
      await this.initializeClient(persona);
    }

    const response = await this.ai.images.generate({
      model: params.model || "dall-e-3",
      prompt: params.prompt,
      n: params.n || 1,
      size: (params.size as any) || "1024x1024",
      response_format: (params.response_format as any) || "b64_json",
    });

    const images: AIImage[] = (response.data || []).map((img) => ({
      b64_json: img.b64_json,
      url: img.url,
    }));

    return { data: images };
  }

  // --- IReactoryService interface ---

  toString(includeVersion?: boolean): string {
    return `OpenAIService${includeVersion ? "@1.0.0" : ""}`;
  }

  description?: string = "OpenAI-compatible AI Service (OpenAI, xAI, GitHub Copilot, Azure OpenAI)";
  tags?: string[] = ["ai", "openai", "xai", "copilot", "azure-openai"];
  nameSpace: string = "reactor";
  name: string = "OpenAIService";
  version: string = "1.0.0";
}

export default OpenAIService;
