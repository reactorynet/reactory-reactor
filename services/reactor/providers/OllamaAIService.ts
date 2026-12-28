import Reactory from "@reactorynet/reactory-core";
import { service } from "@reactory/server-core/application/decorators/service";
import { Ollama, Message, Tool, ToolCall } from "ollama";
import {
  AIStreamingCapabilities,
  IAIPersona,
  type IOpenAIServiceProps,
} from "../../../types/service.types";
import {
  AIChatParams,
  AIChatCompletion,
} from "../../../types/model.types";
import AIPersonaProvider from "../AIPersonaProvider";
import AIProviderBase from "./AIProviderBase";
import { unnamedFilesNote } from "./sessionFiles";
import { sortByName } from "../promptCache";
import { AIProviderError } from "./AIProviderError";
import {
  toOllamaParams,
  structuredOutputDisablesTools,
} from "./providerConfigTranslators";
import {
  MacroComponentDefinition,
  MacroToolDefinition,
  ToolApprovalMode,
} from "../../../ai/openai/types/chat";
import { ObjectId } from "mongodb";
import ReactorMacroService from "./ReactorMacroService";
import { StreamingMode } from "../types/streaming.types";
import { StreamingSessionManager } from "../StreamingSessionManager";
import { StreamingTransportManager } from "../StreamingTransportManager";
import { StreamingEventFactory, StreamingEventIds } from "../streaming/StreamingEventFactory";
import { TokenPacer } from "../streaming/TokenPacer";

@service({
  id: "reactor.OllamaAIService@1.0.0",
  name: "Ollama AI Service",
  nameSpace: "reactor",
  description: "Service for managing Ollama AI requests using the official Ollama Node SDK",
  serviceType: "ai",
  dependencies: [
    { id: "core.ReactoryFileService@1.0.0", alias: "fileService" },
    { id: "core.UserService@1.0.0", alias: "userService" },
    { id: "core.FetchService@1.0.0", alias: "fetchService" },
    { id: "reactor.AIPersonaProvider@1.0.0", alias: "personaProvider" },
    { id: "reactor.ReactorMacroService@1.0.0", alias: "macroService" },
    { id: "reactor.StreamingTransportManager@1.0.0", alias: "streamingTransportManager" },
    { id: "reactor.StreamingSessionManager@1.0.0", alias: "streamingSessionManager" },
  ],
})
class OllamaAIService extends AIProviderBase {
  ai!: Ollama;
  fileService!: Reactory.Service.IReactoryFileService;
  userService!: Reactory.Service.IReactoryUserService;
  fetchService!: Reactory.Service.IFetchService;
  macroService!: ReactorMacroService;
  streamingMode: StreamingMode = StreamingMode.NONE;
  streamingSessionManager!: StreamingSessionManager;
  streamingTransportManager!: StreamingTransportManager;

  constructor(props: IOpenAIServiceProps, context: Reactory.Server.IReactoryContext) {
    super(props, context);
    this.streamingMode = props.streamingMode || StreamingMode.NONE;
  }

  async getStreamingCapabilities(): Promise<AIStreamingCapabilities> {
    return {
      supportsTokenStreaming: true,
      supportsToolStreaming: true,
      supportsFunctionStreaming: true,
      maxConcurrentStreams: 5,
      supportedFormats: ["json", "text", "sse"],
    };
  }

  protected async initializeClient(persona: IAIPersona): Promise<void> {
    const host =
      persona.config?.apiBaseURL ||
      this.props?.apiBaseURL ||
      process.env.OLLAMA_HOST ||
      "http://localhost:11434";

    this.ai = new Ollama({ host });
  }

  // --- Tool definitions ---

  private async getToolDefinitions(): Promise<Tool[]> {
    const tools: Tool[] = [];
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

    chatTools.forEach((tool: MacroToolDefinition) => {
      if (tool.type === "function") {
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

    return sortByName(tools, (tool) => tool.function?.name ?? "");
  }

  /**
   * How long Ollama keeps the model, and with it the prompt it can reuse, after a request. Sent
   * only when configured: the server has its own setting, which a request would override.
   */
  private keepAlive(): { keep_alive?: string } {
    const caching = this.promptCaching;
    return caching?.dialect === "ollama" && caching.ttlConfigured ? { keep_alive: caching.ttl } : {};
  }

  // --- Message building ---

  /**
   * Split message content (plain string or OpenAI-style content-parts array)
   * into Ollama's shape: text on `content`, images as a separate base64 array.
   *
   * Ollama's `Message` does not accept inline content parts — images must be
   * lifted onto `images`. Historical vision turns stored as
   * `[{type:'text'}, {type:'image_url'}]` are therefore converted rather than
   * silently stringified (which previously dropped every image).
   */
  private toOllamaContent(content: any): { text: string; images: string[] } {
    const images: string[] = [];

    if (typeof content === "string") return { text: content, images };

    if (Array.isArray(content)) {
      const texts: string[] = [];
      for (const part of content) {
        if (!part) continue;
        if (typeof part === "string") {
          if (part.trim()) texts.push(part);
          continue;
        }
        if (part.type === "image_url" && part.image_url?.url) {
          const b64 = this.dataUrlToBase64(part.image_url.url);
          if (b64) images.push(b64);
          continue;
        }
        if (typeof part.text === "string" && part.text.trim()) texts.push(part.text);
      }
      return { text: texts.join("\n"), images };
    }

    if (content && typeof content === "object" && typeof content.text === "string") {
      return { text: content.text, images };
    }

    return { text: content == null ? "" : String(content), images };
  }

  /**
   * Extract the raw base64 payload from a `data:` URL. Ollama expects bare
   * base64, not a data URL, and cannot fetch remote image URLs.
   */
  private dataUrlToBase64(url: string): string | null {
    const match = /^data:[^;]+;base64,(.+)$/.exec(url);
    return match ? match[1] : null;
  }

  private buildMessages(userMessage: string | any[]): Message[] {
    const messages: Message[] = [];
    const { history } = this.chatState;

    history.forEach((msg) => {
      if (!msg) return;

      if ((msg.role === "system" || msg.role === "user") && msg.content) {
        const { text, images } = this.toOllamaContent(msg.content);
        const entry: Message = { role: msg.role, content: text };
        if (images.length > 0) entry.images = images;
        messages.push(entry);
      } else if (msg.role === "assistant") {
        const toolCalls = (msg as any).tool_calls;
        if (toolCalls && Array.isArray(toolCalls) && toolCalls.length > 0) {
          // Ollama assistant messages with tool_calls
          const ollamaToolCalls: ToolCall[] = toolCalls.map((tc: any) => ({
            function: {
              name: tc.function?.name || tc.name || "",
              arguments: this.safeParseArgs(
                tc.function?.arguments ?? tc.args
              ),
            },
          }));
          messages.push({
            role: "assistant",
            content: this.toOllamaContent(msg.content).text,
            tool_calls: ollamaToolCalls,
          });
        } else if (msg.content) {
          messages.push({ role: "assistant", content: this.toOllamaContent(msg.content).text });
        }
      } else if (msg.role === "tool") {
        messages.push({
          role: "tool",
          content:
            typeof msg.content === "string"
              ? msg.content
              : JSON.stringify((msg as any).tool_results || msg.content || ""),
        });
      }
    });

    // The attachment message in the history already lists a file. A file no message names is
    // listed after the leading system messages, where it does not move from turn to turn.
    const filesNote = unnamedFilesNote(history, this.chatState.files);
    if (filesNote) {
      const firstTurn = messages.findIndex((entry) => entry.role !== "system");
      messages.splice(firstTurn < 0 ? messages.length : firstTurn, 0, { role: "system", content: filesNote });
    }

    const current = this.toOllamaContent(userMessage);
    const currentMessage: Message = { role: "user", content: current.text };
    if (current.images.length > 0) currentMessage.images = current.images;
    messages.push(currentMessage);

    return messages;
  }

  // --- Streaming request handling ---

  private async handleStreamingRequest(args: {
    sessionId: string;
    model: string;
    messages: Message[];
    tools: Tool[];
    messageId?: string;
    extra?: { format?: any; options?: Record<string, any> };
  }): Promise<AIChatCompletion> {
    const { sessionId, model, messages, tools, messageId, extra } = args;
    const ids: StreamingEventIds = {
      sessionId,
      conversationId: sessionId,
      messageId: messageId ?? "",
    };

    const pacerCfg = this.chatState?.persona?.config?.streamingPace ?? {};

    let accumulatedText = "";
    let accumulatedToolCallContent = "";

    const tokenPacer = new TokenPacer({
      ...pacerCfg,
      onFlush: async (text) => {
        const event = StreamingEventFactory.createTokenEvent(
          text,
          accumulatedText.length,
          ids
        );
        await this.streamingTransportManager.sendEventToSession(sessionId, event);
      },
    });

    let stream: AsyncIterable<any>;
    try {
      stream = await this.ai.chat({
        model,
        messages,
        tools: tools.length > 0 ? tools : undefined,
        stream: true,
        ...this.keepAlive(),
        ...(extra?.format !== undefined ? { format: extra.format } : {}),
        ...(extra?.options ? { options: extra.options } : {}),
      });
    } catch (error: any) {
      const errorEvent = StreamingEventFactory.createErrorEvent(
        error.code || "CONNECTION_ERROR",
        error.message || "Failed to connect to Ollama",
        { recoverable: false },
        ids
      );
      try {
        await this.streamingTransportManager.sendEventToSession(sessionId, errorEvent);
      } catch (_) { /* best-effort */ }
      throw new AIProviderError(
        `Failed to connect to Ollama: ${error.message || error.toString()}`
      );
    }

    // Accumulate tool calls across chunks — Ollama doesn't provide ids
    const toolCallsMap: Map<string, { name: string; arguments: string }> = new Map();
    const toolCallOrder: string[] = [];
    let finishReason = "stop";
    let streamUsage: any = undefined;

    try {
      for await (const chunk of stream) {
        const msg = chunk.message;
        if (chunk.prompt_eval_count !== undefined || chunk.eval_count !== undefined) {
          streamUsage = {
            promptTokens: chunk.prompt_eval_count || 0,
            completionTokens: chunk.eval_count || 0,
            totalTokens: (chunk.prompt_eval_count || 0) + (chunk.eval_count || 0),
          };
        }
        if (!msg) continue;

        if (msg.content) {
          accumulatedText += msg.content;
          tokenPacer.add(msg.content);
        }

        if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
          for (const tc of msg.tool_calls) {
            // Generate a stable id per tool call by position
            const tcId = new ObjectId().toString();
            const name = tc.function?.name || "";
            const args =
              typeof tc.function?.arguments === "string"
                ? tc.function.arguments
                : JSON.stringify(tc.function?.arguments ?? {});

            toolCallsMap.set(tcId, { name, arguments: args });
            toolCallOrder.push(tcId);
          }
        }

        if (chunk.done) {
          finishReason = chunk.done_reason || (toolCallOrder.length > 0 ? "tool_calls" : "stop");
        }
      }

      await tokenPacer.flush();
    } catch (streamError: any) {
      tokenPacer.destroy();
      const errorEvent = StreamingEventFactory.createErrorEvent(
        streamError.code || "STREAM_ERROR",
        streamError.message || "Stream interrupted",
        { recoverable: false },
        ids
      );
      try {
        await this.streamingTransportManager.sendEventToSession(sessionId, errorEvent);
      } catch (_) { /* best-effort */ }
      throw new AIProviderError(
        `Ollama stream interrupted: ${streamError.message || streamError.toString()}`
      );
    } finally {
      tokenPacer.destroy();
    }

    const resolvedToolCalls = toolCallOrder.map((id) => {
      const tc = toolCallsMap.get(id)!;
      return { id, name: tc.name, arguments: tc.arguments };
    });

    // Send tool_call events if not in AUTO mode.
    // isComplete is false — the tool data is assembled but not yet executed.
    const toolApprovalMode = this.chatState?.toolApprovalMode;
    if (toolApprovalMode !== ToolApprovalMode.AUTO) {
      for (const tc of resolvedToolCalls) {
        const event = StreamingEventFactory.createToolCallEvent(
          tc.id,
          tc.name,
          tc.arguments,
          false,
          undefined,
          ids
        );
        await this.streamingTransportManager.sendEventToSession(sessionId, event);
      }
    }

    const hasPendingAutoToolCalls =
      toolApprovalMode === ToolApprovalMode.AUTO && resolvedToolCalls.length > 0;

    if (!hasPendingAutoToolCalls) {
      const completionEvent = StreamingEventFactory.createCompletionEvent(
        accumulatedText,
        finishReason,
        undefined,
        ids
      );
      (completionEvent.data as any).responseLanguage = this.responseLanguageState?.responseLanguage;
      await this.streamingTransportManager.sendEventToSession(sessionId, completionEvent);
    }

    return {
      id: new ObjectId(),
      object: "chat.completion",
      created: new Date(),
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: accumulatedText || "",
            tool_calls:
              resolvedToolCalls.length > 0
                ? resolvedToolCalls.map((tc) => ({
                    id: tc.id,
                    type: "function" as const,
                    function: { name: tc.name, arguments: tc.arguments },
                  }))
                : [],
          },
          finish_reason: finishReason,
        },
      ],
      usage: streamUsage,
    };
  }

  // --- Non-streaming request ---

  private async handleNonStreamingRequest(
    model: string,
    messages: Message[],
    tools: Tool[],
    extra?: { format?: any; options?: Record<string, any> }
  ): Promise<AIChatCompletion> {
    const response = await this.ai.chat({
      model,
      messages,
      tools: tools.length > 0 ? tools : undefined,
      stream: false,
      ...this.keepAlive(),
      ...(extra?.format !== undefined ? { format: extra.format } : {}),
      ...(extra?.options ? { options: extra.options } : {}),
    });

    const msg = response.message;
    const toolCalls =
      msg.tool_calls?.map((tc: ToolCall) => ({
        id: new ObjectId().toString(),
        type: "function" as const,
        function: {
          name: tc.function.name,
          arguments:
            typeof tc.function.arguments === "string"
              ? tc.function.arguments
              : JSON.stringify(tc.function.arguments ?? {}),
        },
      })) ?? [];

    const nonStreamUsage =
      response.prompt_eval_count !== undefined || response.eval_count !== undefined
        ? {
            promptTokens: response.prompt_eval_count || 0,
            completionTokens: response.eval_count || 0,
            totalTokens:
              (response.prompt_eval_count || 0) + (response.eval_count || 0),
          }
        : undefined;

    return {
      id: new ObjectId(),
      object: "chat.completion",
      created: new Date(),
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: msg.content || "",
            tool_calls: toolCalls,
          },
          finish_reason: response.done_reason || (toolCalls.length > 0 ? "tool_calls" : "stop"),
        },
      ],
      usage: nonStreamUsage,
    };
  }

  // --- Retry helpers ---

  private isRetryableError(error: any): boolean {
    if (!error) return false;
    const msg = error.message?.toLowerCase() || "";
    if (
      msg.includes("rate limit") ||
      msg.includes("timeout") ||
      msg.includes("network") ||
      msg.includes("connection") ||
      msg.includes("service unavailable") ||
      msg.includes("internal server error")
    ) {
      return true;
    }
    // Malformed / invalid tool-call errors are retryable: modifyMessageForRetry
    // coaches the model to emit a well-formed call (or plain text) on retry.
    return this.isToolCallError(error);
  }

  /**
   * Detect a malformed / invalid tool-call error worth a coached retry.
   * Deliberately narrow so genuine tool *execution* failures (a tool that
   * throws) are not retried — those won't be fixed by re-prompting.
   */
  private isToolCallError(error: any): boolean {
    const msg = error?.message?.toLowerCase() || "";
    const mentionsTool = msg.includes("tool") || msg.includes("function");
    if (!mentionsTool) return false;
    const malformedSignals = [
      "malformed", "invalid", "parse", "arguments", "schema",
      "unexpected", "could not be processed",
    ];
    return malformedSignals.some((p) => msg.includes(p));
  }

  /**
   * Parse persisted tool-call arguments defensively. Local models (via Ollama)
   * can emit malformed tool calls, and those arguments may have been persisted
   * as an unparseable JSON string. This must never throw — a bad argument
   * string cannot be allowed to crash prompt building.
   */
  private safeParseArgs(args: unknown): Record<string, unknown> {
    if (args && typeof args === "object") {
      return args as Record<string, unknown>;
    }
    if (typeof args === "string") {
      try {
        const parsed = JSON.parse(args || "{}");
        return parsed && typeof parsed === "object" ? parsed : {};
      } catch {
        this.context.warn(
          "Failed to parse persisted Ollama tool-call arguments; using empty args",
          { args },
          "OllamaAIService.safeParseArgs"
        );
        return {};
      }
    }
    return {};
  }

  /**
   * Reshape the message on retry. Only coach the model for tool/function
   * related failures — transient (network / rate-limit) retries must re-send
   * the user's original message unchanged, since the message was not the
   * problem.
   */
  private modifyMessageForRetry(message: string | any[], lastError: any): string | any[] {
    // Multimodal turns pass through untouched — interpolating an array into the
    // template below would flatten it to a comma-joined string and drop images.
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
    params: AIChatParams & { persistState?: boolean }
  ): Promise<AIChatCompletion> {
    const {
      personaId,
      chatSessionId,
      message,
      persistState = true,
      streamingMode = StreamingMode.NONE,
      providerConfig,
    } = params;

    this.streamingMode = streamingMode;
    const maxRetries = 2;
    let lastError: any;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        if (!this.ai || (chatSessionId && this.chatState?.id !== chatSessionId)) {
          const persona = await this.personaProvider.getPersona(personaId);
          if (!persona) {
            throw new AIProviderError(`Persona ${personaId} not found`);
          }
          await this.initialize(chatSessionId ?? "", persona);
        }

        const model = this.chatState.modelId;
        const userMessage =
          attempt > 1 ? this.modifyMessageForRetry(message, lastError) : message;
        const messages = this.buildMessages(userMessage);
        const allTools = await this.getToolDefinitions();
        // Structured output (constrained `format`) is mutually exclusive with the
        // tool loop — suppress tools when it is requested without an explicit tool.
        const tools = structuredOutputDisablesTools(providerConfig) ? [] : allTools;
        const extra = toOllamaParams(providerConfig);

        let completion: AIChatCompletion;

        if (this.streamingMode === StreamingMode.SSE) {
          const messageId = new ObjectId();
          completion = await this.handleStreamingRequest({
            sessionId: this.chatState.id ?? "",
            model,
            messages,
            tools,
            messageId: messageId.toString(),
            extra,
          });
        } else {
          completion = await this.handleNonStreamingRequest(model, messages, tools, extra);
        }

        if (persistState) {
          await this.persistChatState();
        }

        return completion;
      } catch (error: any) {
        lastError = error;
        if (attempt < maxRetries && this.isRetryableError(error)) {
          this.context.warn(
            `Retry attempt ${attempt} for Ollama chat (${error.message})`,
            { error, attempt, maxRetries },
            "OllamaAIService.chat"
          );
          await new Promise((resolve) => setTimeout(resolve, Math.pow(2, attempt) * 1000));
          continue;
        }
        break;
      }
    }

    this.context.error(
      `Error in Ollama chat after ${maxRetries} attempts: ${lastError?.message ?? lastError?.toString()}`,
      { error: lastError, params },
      "OllamaAIService.chat"
    );

    throw new AIProviderError(
      lastError?.message || "Ollama provider request failed after retries"
    );
  }

  setStreamingSessionManager(sessionManager: StreamingSessionManager) {
    this.streamingSessionManager = sessionManager;
  }

  setStreamingTransportManager(transportManager: StreamingTransportManager) {
    this.streamingTransportManager = transportManager;
  }

  toString(includeVersion?: boolean): string {
    return `OllamaAIService${includeVersion ? "@1.0.0" : ""}`;
  }

  description?: string = "Ollama AI Service using the official Ollama Node SDK";
  tags?: string[] = ["ai", "ollama", "local"];
  nameSpace: string = "reactor";
  name: string = "OllamaAIService";
  version: string = "1.0.0";
}

export default OllamaAIService;
