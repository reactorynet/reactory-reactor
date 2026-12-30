import { type ProviderReplayState, markProviderResponseStarted, isProviderReplayUnsafe } from './providerReplaySafety';
import { validateFinalThinkingPayload } from '../thinking';
import Reactory from "@reactorynet/reactory-core";
import { service } from "@reactory/server-core/application/decorators/service";
import Anthropic from "@anthropic-ai/sdk";
import fs from "fs";
import path from "path";
import {
  AIChatParams,
  AIAudioChatParams,
  AIChatCompletion,
  AIChatCompletionUsage,
  ReactorProviderConfig,
} from "../../../types/model.types";
import {
  toAnthropicParams,
  structuredOutputDisablesTools,
} from "./providerConfigTranslators";
import { addToLatestQuestion } from "./claudeStructuredOutput";
import {
  loadProviders,
  findModelById,
  resolveSamplingSupport,
  resolveThinkingSupport,
  type ProviderConfig,
  type ModelThinkingMode,
} from "../../../ai/providers/provider-loader";
import {
  AICompletionStreamingData,
  AIErrorStreamingData,
  AIStreamingCapabilities,
  AITokenStreamingData,
  AIToolCallStreamingData,
  IAIPersona,
} from "../../../types/service.types";
import AIPersonaProvider from "../AIPersonaProvider";
import AIProviderBase from "./AIProviderBase";
import { AIProviderError } from "./AIProviderError";
import { normalizeAnthropicBaseURL, resolveRegistryEndpointUrl } from "./registryEndpoint";
import { IReactorProviderService } from "../../../types/service.types";
import { ObjectId } from "mongodb";
import ReactorMacroService from "./ReactorMacroService";
import {
  MacroToolDefinition,
  ToolApprovalMode,
} from "@reactory/server-modules/reactory-reactor/ai/openai/types/chat";
import {
  ReactorConversationHistory,
  ReactorConversationHistoryItem,
} from "@reactory/server-modules/reactory-reactor/models/ReactorChatState";
import { CompletionStreamingEvent, ErrorStreamingEvent, ReasoningStreamingEvent, RetryStreamingEvent, StreamingEvent, StreamingEventType, StreamingMode, TokenStreamingEvent, ToolCallStreamingEvent } from "../types/streaming.types";
import { StreamingSessionManager } from "../StreamingSessionManager";
import { StreamingTransportManager } from "../StreamingTransportManager";
import { StreamingEventFactory } from "../streaming/StreamingEventFactory";
import { withCompactionSummaries } from "../compaction";
import { orderToolResultsAfterCalls } from "./toolResultOrder";
import { placeFileContents } from "./sessionFiles";
import { completeToolIds } from "./toolIds";
import { isThinkingBindingMessage, sendWithThinkingRecovery } from "./thinkingRecovery";
import { anthropicMarker, sortByName } from "../promptCache";
import { blocksOf } from "../promptCacheMarkers";
import {
  resolveMaxToolIterations,
  TOOL_LOOP_TRUNCATED_FINISH_REASON,
  toolLoopTruncationFields,
} from "../toolIterations";

// Provider/model registry is loaded from providers.yaml once and cached for the
// process. It's the source of truth for per-model capabilities such as which
// sampling parameters a model accepts (see resolveSamplingSupport).
let cachedProviderRegistry: ProviderConfig[] | null = null;
function getProviderRegistry(): ProviderConfig[] {
  if (cachedProviderRegistry === null) {
    try {
      cachedProviderRegistry = loadProviders();
    } catch {
      cachedProviderRegistry = [];
    }
  }
  return cachedProviderRegistry;
}

// Fallback deny-list for models whose config isn't found in providers.yaml.
// The Anthropic Opus 4.7+/Sonnet 5/Fable 5 (and Mythos 5) family reject
// temperature/top_p/top_k with a 400. Matched by substring against the model id.
const NO_SAMPLING_MODEL_PATTERNS = [
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-sonnet-5",
  "claude-fable-5",
  "claude-mythos-5",
];

// Fallback thinking classification for models not found in providers.yaml.
// Adaptive families use `thinking: {type: "adaptive"}`; legacy families use
// `budget_tokens`. Anything else defaults to no thinking. Matched by substring.
const ADAPTIVE_THINKING_MODEL_PATTERNS = [
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-opus-4-6",
  "claude-sonnet-5",
  "claude-sonnet-4-6",
  "claude-fable-5",
  "claude-mythos-5",
];
const BUDGET_THINKING_MODEL_PATTERNS = [
  "claude-sonnet-4-5",
  "claude-sonnet-4",
  "claude-3-7-sonnet",
  "claude-3-5-sonnet",
];

/**
 * The sampling parameters that Messages used to accept, kept representable so
 * this service can talk about them without `any`.
 *
 * They are NOT sent: API version 2026-10-21 — the version the @anthropic-ai/sdk
 * 1.x client puts in `anthropic-version` — removed `temperature`, `top_p` and
 * `top_k` from the Messages request. `@anthropic-ai/sdk` dropped the three
 * fields from `MessageCreateParams` in the same release, which is what turns
 * "stop sending them" from a silent behavioural change into a compile error.
 * See buildRequestParams() for the live evidence and the single drop point.
 */
type SamplingParams = {
  temperature?: number;
  top_p?: number;
  top_k?: number;
};

@service({
  id: "reactor.AnthropicService@1.0.0",
  name: "Anthropic AI Service",
  nameSpace: "reactor",
  description: "Service for managing Anthropic AI API requests",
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
class AnthropicService extends AIProviderBase {
  providerService?: IReactorProviderService;
  anthropic: Anthropic;
  modelId: string;
  fileService: Reactory.Service.IReactoryFileService;
  userService: Reactory.Service.IReactoryUserService;
  fetchService: Reactory.Service.IFetchService;
  macroService: ReactorMacroService;
  streamingMode: StreamingMode = StreamingMode.NONE;
  streamingSessionManager: StreamingSessionManager;
  streamingTransportManager: StreamingTransportManager;

  constructor(props: any, context: Reactory.Server.IReactoryContext) {
    super(props, context);
    this.streamingMode = props.streamingMode || StreamingMode.NONE;
  }

  /** Requests name the persona's model (see `initializeClient`), not the conversation's. */
  public get requestModelId(): string | undefined {
    return this.modelId;
  }

  /**
   * Get streaming capabilities for Anthropic
   */
  async getStreamingCapabilities(): Promise<AIStreamingCapabilities> {
    return {
      supportsTokenStreaming: true,
      supportsToolStreaming: true,
      supportsFunctionStreaming: true,
      maxConcurrentStreams: 10,
      supportedFormats: ["json", "text", "sse"],
    };
  }

  protected async initializeClient(persona: IAIPersona): Promise<void> {
    // Any registry provider whose providerType is "anthropic" is served here, so
    // `persona.providerId` may be a gateway (e.g. "claude-gateway") rather than
    // Anthropic itself. A gateway takes its endpoint from its credentials or the
    // registry's `endpointUrl`, and never borrows ANTHROPIC_API_KEY,
    // ANTHROPIC_AUTH_TOKEN or ANTHROPIC_BASE_URL: those belong to api.anthropic.com.
    const providerId = `${persona.providerId ?? "anthropic"}`.trim().toLowerCase() || "anthropic";
    const isGateway = providerId !== "anthropic";

    // A sign-in provider (OAUTH_DEVICE) supplies an async key source; the SDK
    // calls it before every request, so a long turn keeps a current token.
    const keyProvider = persona.config?.apiKeyProvider;
    const apiKey: string | (() => Promise<string>) | undefined =
      typeof keyProvider === "function"
        ? keyProvider
        : persona.config?.apiKey || (isGateway ? undefined : process.env.ANTHROPIC_API_KEY);
    if (!apiKey) {
      throw new AIProviderError(
        isGateway
          ? `No credentials for provider '${providerId}'. Sign in to it, or save an API key for it.`
          : "Anthropic API key is not set",
      );
    }

    let baseURL: string | undefined = persona.config?.apiBaseURL || undefined;
    if (!baseURL && isGateway) {
      baseURL = await resolveRegistryEndpointUrl(this.providerService, providerId);
      if (!baseURL) {
        throw new AIProviderError(
          `Provider '${providerId}' has no base URL. Set 'endpointUrl' for it in providers.yaml ` +
          "(or $HOME/.reactor/providers.yaml), or save an endpoint with its credentials.",
        );
      }
    }

    this.anthropic = new Anthropic({
      apiKey,
      ...(baseURL ? { baseURL: normalizeAnthropicBaseURL(baseURL) } : {}),
      ...(isGateway ? { authToken: null } : {}),
      // OpenTelemetry is opt-out in @anthropic-ai/sdk 1.x: with no `openTelemetry`
      // option the client uses the GLOBAL tracer provider, and `propagation` defaults
      // to true, so it injects the global propagator's traceparent/tracestate/baggage
      // into every request to api.anthropic.com. This host depends on
      // @opentelemetry/sdk-node plus auto-instrumentations-node and the SDK's
      // @opentelemetry/api ^1.4.1 dedupes onto the host's ^1.9.0, so the day the host
      // starts a NodeSDK this module would begin sending trace context to a third
      // party with no change here. ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE=content
      // would additionally put prompts and completions on those spans.
      //
      // propagation:false keeps local spans for our own visibility while sending no
      // trace context outward - which is also what the SDK docs recommend when
      // undici is auto-instrumented, since that already propagates traceparent and
      // two sources would double the headers.
      openTelemetry: { propagation: false },
    });

    this.modelId = persona.modelId || process.env.ANTHROPIC_MODEL_ID || "claude-sonnet-4-5-20250929";
  }

  /**
   * Convert MacroToolDefinition[] to Anthropic tool format.
   * Anthropic tools use { name, description, input_schema } instead of OpenAI's
   * { type: "function", function: { name, description, parameters } } format.
   */
  private convertToolsToAnthropicFormat(tools?: MacroToolDefinition[]): Anthropic.Messages.Tool[] | undefined {
    if (!tools || tools.length === 0) return undefined;

    const seen = new Set<string>();
    const result: Anthropic.Messages.Tool[] = [];
    for (const tool of tools) {
      if (tool.type === "function" && tool.function?.name && !seen.has(tool.function.name)) {
        seen.add(tool.function.name);
        result.push({
          name: tool.function.name,
          description: tool.function.description || "",
          input_schema: (tool.function.parameters || { type: "object", properties: {} }) as Anthropic.Messages.Tool.InputSchema,
        });
      }
    }
    return result.length > 0 ? sortByName(result, (tool: any) => tool.name) : undefined;
  }

  /**
   * Convert chat history to Anthropic format.
   *
   * Key differences from OpenAI format:
   * - No "system" role in messages (handled via the `system` parameter)
   * - Tool calls are `tool_use` content blocks within assistant messages
   * - Tool results are `tool_result` content blocks within user messages
   * - A single message can contain multiple content blocks (text + tool_use)
   * - tool_use_id must match between tool_use and tool_result blocks
   */
    /**
   * Translate OpenAI-style/generic content blocks to Anthropic-compatible content blocks.
   * Specifically, translates type: "image_url" to type: "image" with base64 source.
   */
  private translateContentBlocks(content: any): any {
    if (!content) return "";
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content.map(block => {
        if (typeof block === "string") {
          return { type: "text", text: block };
        }
        if (block.type === "text") {
          return block;
        }
        if (block.type === "image_url" && block.image_url?.url) {
          const url = block.image_url.url;
          if (url.startsWith("data:")) {
            const match = url.match(/^data:([^;]+);base64,(.+)$/);
            if (match) {
              const media_type = match[1];
              const data = match[2];
              return {
                type: "image",
                source: {
                  type: "base64",
                  media_type: media_type as any,
                  data: data,
                },
              };
            }
          }
          // Fallback if it is a standard HTTP URL (not supported directly by Anthropic Messages API)
          return {
            type: "text",
            text: `[Image: ${url}]`,
          };
        }
        return block;
      });
    }
    if (typeof content === "object") {
      if (content.type === "image_url" && content.image_url?.url) {
        const url = content.image_url.url;
        if (url.startsWith("data:")) {
          const match = url.match(/^data:([^;]+);base64,(.+)$/);
          if (match) {
            const media_type = match[1];
            const data = match[2];
            return [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: media_type as any,
                  data: data,
                },
              }
            ];
          }
        }
        return [
          {
            type: "text",
            text: `[Image: ${url}]`,
          }
        ];
      }
      return content;
    }
    return content;
  }

  /**
   * Reads session files and converts supported file types (PDFs, images) to
   * Anthropic content blocks.
   */
  private fileContentBlocks(files: any[]): any[] {
    const blocks: any[] = [];
    for (const f of files) {
      const filePath = (f as any).path || (f as any).location;
      if (filePath && fs.existsSync(filePath)) {
        try {
          const stats = fs.statSync(filePath);
          // 32MB limit for Anthropic inline document blocks
          if (stats.size > 0 && stats.size <= 32 * 1024 * 1024) {
            const buf = fs.readFileSync(filePath);
            const base64Data = buf.toString("base64");
            const mimeType = f.mimetype || (filePath.endsWith(".pdf") ? "application/pdf" : "application/octet-stream");

            if (mimeType === "application/pdf") {
              blocks.push({
                type: "document",
                source: {
                  type: "base64",
                  media_type: "application/pdf",
                  data: base64Data,
                },
              });
              this.context.log(`Attached PDF ${f.filename || f.alias} (${stats.size} bytes) as document block to Anthropic`, {}, "AnthropicService");
            } else if (mimeType.startsWith("image/")) {
              blocks.push({
                type: "image",
                source: {
                  type: "base64",
                  media_type: mimeType,
                  data: base64Data,
                },
              });
              this.context.log(`Attached Image ${f.filename || f.alias} (${stats.size} bytes) as image block to Anthropic`, {}, "AnthropicService");
            }
          }
        } catch (err: any) {
          this.context.warn(`Failed to read file ${filePath} for Anthropic attachment: ${err.message}`, {}, "AnthropicService");
        }
      }
    }
    return blocks;
  }

  private convertHistoryToAnthropicFormat(history: ReactorConversationHistoryItem[]): Anthropic.Messages.MessageParam[] {
    history = completeToolIds(orderToolResultsAfterCalls(history));
    const messages: Anthropic.Messages.MessageParam[] = [];

    // Track tool_use_ids that already have a tool_result so we never
    // send duplicates — Anthropic rejects requests with more than one
    // tool_result per tool_use_id.
    const seenToolResultIds = new Set<string>();
    const { byMessage: filesByMessage } = placeFileContents(history, this.chatState?.files);

    for (let idx = 0; idx < history.length; idx++) {
      const msg = history[idx];
      // Skip system messages - handled via the system parameter
      if (msg.role === "system") continue;

      // Handle assistant messages (may contain text + tool_use blocks)
      if (msg.role === "assistant") {
        const contentBlocks: Anthropic.Messages.ContentBlockParam[] = [];

        // Add text content if present
        const textContent = this.extractTextContent(msg.content);
        if (textContent) {
          contentBlocks.push({ type: "text", text: textContent });
        }

        // Add tool_use blocks from tool_calls
        if ((msg as any).tool_calls && (msg as any).tool_calls.length > 0) {
          for (const toolCall of (msg as any).tool_calls) {
            const name = toolCall.function?.name || toolCall.name;
            const rawArgs = toolCall.function?.arguments || toolCall.arguments || {};
            // Anthropic expects input as an object, not a JSON string
            const input = typeof rawArgs === "string" ? this.safeParseJSON(rawArgs) : rawArgs;

            contentBlocks.push({
              type: "tool_use",
              id: toolCall.id || toolCall.tool_call_id,
              name,
              input,
            });
          }
        }

        if (contentBlocks.length > 0) {
          // Anthropic requires the assistant turn that carries a tool_use to
          // start with the thinking block(s) that produced it, replayed verbatim,
          // whenever thinking is enabled. Rebuilding the turn as [text, tool_use]
          // fails the follow-up (tool_result) request with
          // "Expected `thinking` or `redacted_thinking`, but found ...".
          // buildRequestParams strips these again if thinking is off for the request.
          const thinkingBlocks = this.extractThinkingBlocks(msg);
          messages.push({
            role: "assistant",
            content: [...thinkingBlocks, ...contentBlocks],
          });
        }
        continue;
      }

      // Handle tool result messages
      if (msg.role === "tool" || ((msg as any).tool_results && (msg as any).tool_results.length > 0)) {
        const toolResultBlocks: Anthropic.Messages.ToolResultBlockParam[] = [];

        if ((msg as any).tool_results && (msg as any).tool_results.length > 0) {
          for (const toolResult of (msg as any).tool_results) {
            const toolUseId = toolResult.tool_call_id || toolResult.id;
            // Skip duplicate results for the same tool_use_id
            if (seenToolResultIds.has(toolUseId)) continue;
            seenToolResultIds.add(toolUseId);

            const resultContent = toolResult.content || toolResult.result || "";
            toolResultBlocks.push({
              type: "tool_result",
              tool_use_id: toolUseId,
              content: typeof resultContent === "string" ? resultContent : JSON.stringify(resultContent),
              is_error: toolResult.is_error || false,
            });
          }
        }

        // If this is a tool-role message with direct content (single tool result)
        if (msg.role === "tool" && toolResultBlocks.length === 0) {
          const toolUseId = (msg as any).tool_call_id;
          if (!seenToolResultIds.has(toolUseId)) {
            seenToolResultIds.add(toolUseId);
            toolResultBlocks.push({
              type: "tool_result",
              tool_use_id: toolUseId,
              content: this.extractTextContent(msg.content) || "",
            });
          }
        }

        if (toolResultBlocks.length > 0) {
          messages.push({ role: "user", content: toolResultBlocks });
        }
        continue;
      }

      // Handle regular user messages
      let translatedContent: any = this.translateContentBlocks(msg.content);
      if (filesByMessage.has(idx)) {
        const fileBlocks = this.fileContentBlocks(filesByMessage.get(idx)!);
        if (fileBlocks.length > 0) {
          if (typeof translatedContent === "string") {
            translatedContent = [{ type: "text", text: translatedContent }, ...fileBlocks];
          } else if (Array.isArray(translatedContent)) {
            translatedContent = [...translatedContent, ...fileBlocks];
          } else if (translatedContent) {
            translatedContent = [translatedContent, ...fileBlocks];
          } else {
            translatedContent = fileBlocks;
          }
        }
      }
      if (translatedContent) {
        messages.push({ role: "user", content: translatedContent });
      }
    }

    // Ensure messages alternate correctly (Anthropic requires user/assistant alternation)
    const alternated = this.ensureMessageAlternation(messages);

    // Strip orphaned tool_result blocks whose tool_use_id doesn't appear
    // in the immediately preceding assistant message. Anthropic rejects these.
    return this.sanitizeToolCallsAndResults(alternated);
  }

  /**
   * Remove tool_result content blocks that reference tool_use_ids not present
   * in the immediately preceding assistant message. Anthropic requires each
   * tool_result to match a tool_use in the previous message.
   *
   * Also handles edge cases:
   * - tool_results in the very first message (no preceding assistant)
   * - tool_results merged with text blocks by ensureMessageAlternation
   * - empty messages after filtering
   */
  /**
   * Ensure all tool_use blocks in assistant messages have a matching tool_result
   * block in the immediately following user message. Strips any unpaired tool_use
   * or tool_result blocks to ensure Anthropic never rejects the history.
   */
  private sanitizeToolCallsAndResults(messages: Anthropic.Messages.MessageParam[]): Anthropic.Messages.MessageParam[] {
    const result: Anthropic.Messages.MessageParam[] = [];

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];

      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        const nextMsg = messages[i + 1];
        const validToolUseIds = new Set<string>();

        // Collect all valid tool_result IDs from the immediately following user message (if any)
        if (nextMsg && nextMsg.role === "user" && Array.isArray(nextMsg.content)) {
          for (const block of nextMsg.content as any[]) {
            if (block.type === "tool_result" && block.tool_use_id) {
              validToolUseIds.add(block.tool_use_id);
            }
          }
        }

        // Keep only tool_use blocks that have a matching tool_result in the next message,
        // plus any non-tool_use blocks (like text)
        const filteredContent = (msg.content as any[]).filter((block: any) => {
          if (block.type === "tool_use") {
            const hasResult = validToolUseIds.has(block.id);
            if (!hasResult) {
              this.context.log(
                `Stripping uncompleted tool_use block with id=${block.id} (name=${block.name}) because no matching tool_result was found in the next message.`,
                {},
                "AnthropicService.sanitizeToolCallsAndResults"
              );
            }
            return hasResult;
          }
          return true;
        });

        // If the assistant message has non-empty content after filtering, push it
        if (filteredContent.length > 0) {
          result.push({ ...msg, content: filteredContent });
        } else {
          this.context.log(
            `Removing empty assistant message at index ${i} after filtering uncompleted tool calls.`,
            {},
            "AnthropicService.sanitizeToolCallsAndResults"
          );
        }
        continue;
      }

      if (msg.role === "user" && Array.isArray(msg.content)) {
        // Collect valid tool_use IDs from the immediately preceding assistant message (if any)
        const prevMsg = result[result.length - 1];
        const validToolUseIds = new Set<string>();
        if (prevMsg && prevMsg.role === "assistant" && Array.isArray(prevMsg.content)) {
          for (const block of prevMsg.content as any[]) {
            if (block.type === "tool_use" && block.id) {
              validToolUseIds.add(block.id);
            }
          }
        }

        // Keep only tool_result blocks that have a matching tool_use in the preceding message,
        // plus any non-tool_result blocks
        const filteredContent = (msg.content as any[]).filter((block: any) => {
          if (block.type === "tool_result") {
            const hasUse = validToolUseIds.has(block.tool_use_id);
            if (!hasUse) {
              this.context.log(
                `Stripping orphaned tool_result block with tool_use_id=${block.tool_use_id} because no matching tool_use was found in the preceding assistant message.`,
                {},
                "AnthropicService.sanitizeToolCallsAndResults"
              );
            }
            return hasUse;
          }
          return true;
        });

        if (filteredContent.length > 0) {
          result.push({ ...msg, content: filteredContent });
        }
        continue;
      }

      result.push(msg);
    }

    return result;
  }



  /**
   * Recover the provider-native reasoning blocks stored on a history item.
   *
   * Only signed `thinking` blocks and `redacted_thinking` blocks can be replayed —
   * anything else (notably the flattened `thinking` string, which carries no
   * signature) is rejected by the API and is therefore dropped here rather than
   * being reconstructed into an invalid block.
   */
  private extractThinkingBlocks(msg: ReactorConversationHistoryItem): Anthropic.Messages.ContentBlockParam[] {
    const stored = (msg as any).thinking_blocks;
    if (!Array.isArray(stored) || stored.length === 0) return [];

    return stored
      .filter((block: any) => {
        if (!block) return false;
        if (block.type === "thinking") return typeof block.signature === "string" && block.signature.length > 0;
        if (block.type === "redacted_thinking") return typeof block.data === "string" && block.data.length > 0;
        return false;
      })
      .map((block: any) =>
        block.type === "thinking"
          ? { type: "thinking", thinking: block.thinking ?? "", signature: block.signature }
          : { type: "redacted_thinking", data: block.data }
      ) as Anthropic.Messages.ContentBlockParam[];
  }

  /**
   * Remove replayed reasoning blocks from the outbound messages.
   *
   * Thinking blocks are only valid when the request itself enables thinking; sending
   * them with thinking disabled (structured output, or a model/persona with thinking
   * off) is a 400. Assistant messages left with no content after stripping are
   * dropped, since an empty content array is also rejected.
   */
  private stripThinkingBlocks(
    messages: Anthropic.Messages.MessageParam[]
  ): Anthropic.Messages.MessageParam[] {
    const result: Anthropic.Messages.MessageParam[] = [];

    for (const msg of messages) {
      if (msg.role !== "assistant" || !Array.isArray(msg.content)) {
        result.push(msg);
        continue;
      }

      const filtered = (msg.content as any[]).filter(
        (block: any) => block?.type !== "thinking" && block?.type !== "redacted_thinking"
      );

      if (filtered.length === (msg.content as any[]).length) {
        result.push(msg);
      } else if (filtered.length > 0) {
        result.push({ ...msg, content: filtered as any });
      }
    }

    return result;
  }

  /**
   * Extract text content from various content formats
   */
  private extractTextContent(content: any): string | null {
    if (!content) return null;
    if (typeof content === "string") return content.trim() || null;
    if (Array.isArray(content)) {
      const texts = content
        .map(c => {
          if (typeof c === "string") return c;
          if (c.type === "text" && c.text) return c.text;
          return "";
        })
        .filter(Boolean);
      return texts.length > 0 ? texts.join("\n") : null;
    }
    if (typeof content === "object" && "text" in content) {
      return (content as any).text?.trim() || null;
    }
    return null;
  }

  /**
   * Safely parse JSON, returning the original string wrapped in an object on failure
   */
  private safeParseJSON(str: string): Record<string, unknown> {
    try {
      const parsed = JSON.parse(str);
      return typeof parsed === "object" && parsed !== null ? parsed : { value: parsed };
    } catch {
      return { raw: str };
    }
  }

  /**
   * Ensure messages alternate between user and assistant roles.
   * Anthropic requires strict alternation - consecutive same-role messages must be merged.
   */
  private ensureMessageAlternation(messages: Anthropic.Messages.MessageParam[]): Anthropic.Messages.MessageParam[] {
    if (messages.length === 0) return messages;

    const result: Anthropic.Messages.MessageParam[] = [];

    for (const msg of messages) {
      const last = result[result.length - 1];
      if (last && last.role === msg.role) {
        // Merge consecutive same-role messages
        const lastContent = Array.isArray(last.content)
          ? last.content
          : [{ type: "text" as const, text: last.content as string }];
        const currentContent = Array.isArray(msg.content)
          ? msg.content
          : [{ type: "text" as const, text: msg.content as string }];
        last.content = [...lastContent, ...currentContent] as any;
      } else {
        result.push({ ...msg });
      }
    }

    return result;
  }

  /**
   * Extract tool_use blocks from an Anthropic response
   */
  private extractToolUseBlocks(response: Anthropic.Messages.Message): Anthropic.Messages.ToolUseBlock[] {
    return response.content.filter(
      (block): block is Anthropic.Messages.ToolUseBlock => block.type === "tool_use"
    );
  }

  /**
   * Extract text content from an Anthropic response
   */
  private extractResponseText(response: Anthropic.Messages.Message): string {
    return response.content
      .filter((block): block is Anthropic.Messages.TextBlock => block.type === "text")
      .map(block => block.text)
      .join("");
  }

  /**
   * Execute a tool call via the macro service and return the result
   */
  private async executeToolCall(toolUseBlock: Anthropic.Messages.ToolUseBlock): Promise<Anthropic.Messages.ToolResultBlockParam> {
    try {
      const result = await this.macroService.executeTool(
        toolUseBlock.name,
        toolUseBlock.input as Record<string, unknown>,
        this.chatState
      );

      const content = typeof result === "string" ? result : JSON.stringify(result);
      return {
        type: "tool_result",
        tool_use_id: toolUseBlock.id,
        content,
      };
    } catch (error: any) {
      this.context.error(
        `Tool execution failed: ${toolUseBlock.name}`,
        { error, input: toolUseBlock.input },
        "AnthropicService.executeToolCall"
      );
      return {
        type: "tool_result",
        tool_use_id: toolUseBlock.id,
        content: `Error executing tool ${toolUseBlock.name}: ${error.message || error.toString()}`,
        is_error: true,
      };
    }
  }

  /**
   * Convert Anthropic tool_use blocks to the internal tool_calls format for history storage
   */
  private toolUseBlocksToToolCalls(blocks: Anthropic.Messages.ToolUseBlock[]): any[] {
    return blocks.map(block => ({
      id: block.id,
      type: "function",
      function: {
        name: block.name,
        // Default to {} so a no-argument tool never yields JSON.stringify(undefined)
        // === the JS value undefined (not a string), which is invalid downstream.
        arguments: JSON.stringify(block.input ?? {}),
      },
    }));
  }

  /**
   * Create a token streaming event
   */
  private createTokenEvent(
    content: string,
    delta: string,
    position: number,
    isComplete: boolean = false,
    sessionId?: string
  ): TokenStreamingEvent {
    // Delegate to the shared factory so the emitted event matches the shape all
    // other providers produce (flat data + conversationId populated).
    return StreamingEventFactory.createTokenEvent(
      delta,
      position,
      { sessionId, conversationId: sessionId },
    );
  }

  /**
   * Create a reasoning/thinking streaming event
   */
  private createReasoningEvent(
    content: string,
    delta: string,
    position: number,
    isComplete: boolean = false,
    sessionId?: string
  ): ReasoningStreamingEvent {
    return StreamingEventFactory.createReasoningEvent(
      delta,
      position,
      { sessionId, conversationId: sessionId },
    );
  }

  /**
   * Create a tool call streaming event
   */
  private createToolCallEvent(
    id: string,
    name: string,
    toolArguments: string,
    isComplete: boolean = false,
    result?: any,
    sessionId?: string
  ): ToolCallStreamingEvent {
    return StreamingEventFactory.createToolCallEvent(
      id,
      name,
      toolArguments,
      isComplete,
      result,
      { sessionId, conversationId: sessionId },
    );
  }

  /**
   * Create an error streaming event
   */
  private createErrorEvent(
    code: string,
    message: string,
    details?: any,
    sessionId?: string
  ): ErrorStreamingEvent {
    const errorData: AIErrorStreamingData = {
      code,
      message,
      details,
    };
    return this.createStreamingEvent(StreamingEventType.ERROR, errorData, sessionId) as ErrorStreamingEvent;
  }

  /**
   * Create a retry streaming event to inform the client of an upcoming retry
   */
  private createRetryEvent(
    attempt: number,
    maxAttempts: number,
    retryAfterMs: number,
    reason: string,
    sessionId?: string
  ): RetryStreamingEvent {
    return this.createStreamingEvent(StreamingEventType.RETRY, {
      attempt,
      maxAttempts,
      retryAfterMs,
      reason,
    }, sessionId) as RetryStreamingEvent;
  }

  /**
   * Extract a backoff delay from an Anthropic error.
   * Checks for a `retry-after` header (seconds) on 429 responses,
   * otherwise falls back to exponential backoff with jitter.
   */
  private getBackoffDelay(error: any, attempt: number): number {
    // Anthropic SDK errors expose headers on the error object
    const retryAfterHeader = error?.headers?.get?.('retry-after')
      ?? error?.headers?.['retry-after'];
    if (retryAfterHeader) {
      const seconds = Number(retryAfterHeader);
      if (!isNaN(seconds) && seconds > 0) {
        return seconds * 1000;
      }
    }
    // Exponential backoff: 2s, 4s, 8s, 16s, 32s capped at 60s
    const baseDelay = Math.min(Math.pow(2, attempt) * 1000, 60_000);
    // Add jitter: ±25%
    const jitter = baseDelay * 0.25 * (Math.random() * 2 - 1);
    return Math.max(1000, Math.round(baseDelay + jitter));
  }

  /**
   * Determine max retries based on error type.
   * Rate-limit errors (429) get more retries than other transient errors.
   */
  private getMaxRetries(error: any): number {
    if (error?.status === 429) return 5;
    return 2;
  }

  /**
   * Human-readable reason string for a retryable error
   */
  private getRetryReason(error: any): string {
    if (error?.status === 429) return 'Rate limited by provider';
    if (error?.status === 529 || error?.status === 503) return 'Provider overloaded';
    if (error?.status >= 500) return 'Provider server error';
    const msg = error?.message?.toLowerCase() || '';
    if (msg.includes('timeout')) return 'Request timed out';
    if (msg.includes('network') || msg.includes('connection')) return 'Network error';
    return 'Transient error';
  }

  /**
   * Create a completion streaming event
   */
  private createCompletionEvent(
    content: string,
    metadata: {
      totalTokens: number;
      promptTokens: number;
      completionTokens: number;
      finishReason: string;
      model: string;
      thinking?: string;
    },
    sessionId?: string
  ): CompletionStreamingEvent {
    // Delegate to the shared factory. The client's CompletionStreamingEvent
    // expects a FLAT { content, finishReason, thinking? } payload — the old
    // nested { content, metadata } shape caused the client to read an undefined
    // finishReason/thinking and fail to finalize the streamed message. Token
    // counts / model are carried on the method's return value and persisted
    // separately, so they are intentionally omitted from the SSE event.
    return StreamingEventFactory.createCompletionEvent(
      content,
      metadata.finishReason || "stop",
      metadata.thinking,
      { sessionId, conversationId: sessionId },
    );
  }

  /**
   * Create streaming event with consistent structure
   */
  private createStreamingEvent(
    type: StreamingEventType,
    data: any,
    sessionId?: string,
    conversationId?: string,
    messageId?: string
  ): StreamingEvent {
    return {
      type,
      timestamp: new Date(),
      sessionId: sessionId ?? "",
      // Default conversationId to the sessionId (matches StreamingEventFactory
      // and the other providers) so the client can route/group the event.
      conversationId: conversationId ?? sessionId ?? "",
      messageId: messageId ?? "",
      data,
    } as StreamingEvent;
  }

  /**
   * Build the common request parameters for Anthropic messages.create()
   */
  /**
   * Check if the current model supports extended thinking.
   */
  /**
   * Resolves how the current model does thinking (adaptive / budget / none),
   * plus adaptive effort/display. Consults providers.yaml first; on a config
   * miss, falls back to substring pattern matching. Cached per process.
   */
  private getThinkingSupport(): {
    mode: ModelThinkingMode;
    supported?: boolean;
    effort?: string;
    display?: "summarized" | "omitted";
  } {
    const found = findModelById(getProviderRegistry(), this.modelId);
    if (found) {
      return resolveThinkingSupport(found.model);
    }
    // Config miss — classify by known model families.
    if (ADAPTIVE_THINKING_MODEL_PATTERNS.some((m) => this.modelId.includes(m))) {
      return { mode: "adaptive", effort: "high", display: "summarized" };
    }
    if (BUDGET_THINKING_MODEL_PATTERNS.some((m) => this.modelId.includes(m))) {
      return { mode: "budget" };
    }
    return { mode: "none" };
  }

  /**
   * Resolves which sampling parameters (temperature / top_p / top_k) the current
   * model accepts. Consults providers.yaml first (the source of truth); if the
   * model isn't found there, falls back to a substring deny-list of known
   * families that reject sampling params with a 400. Cached per process.
   *
   * POLICY ONLY as of API version 2026-10-21: the wire rejects every sampling
   * parameter regardless of model, so nothing buildRequestParams() resolves here
   * is emitted. See the note there.
   *
   * It has NO production consumer since sampling stopped gating thinking (see
   * buildRequestParams). It is retained rather than deleted for two reasons: the
   * provider suites stub it, and it documents which models the registry still marks
   * sampling-capable — flags that are now policy metadata, not wire capability.
   * N1: `topK` has no reader at all; it is kept only so the return shape matches
   * resolveSamplingSupport(). Delete both together if the yaml schema drops topK.
   */
  private getSamplingSupport(): { temperature: boolean; topP: boolean; topK: boolean } {
    const found = findModelById(getProviderRegistry(), this.modelId);
    if (found) {
      return resolveSamplingSupport(found.model);
    }
    // Config miss — deny sampling for known no-sampling families, allow otherwise.
    const denied = NO_SAMPLING_MODEL_PATTERNS.some((m) => this.modelId.includes(m));
    return { temperature: !denied, topP: !denied, topK: !denied };
  }

  private buildRequestParams(
    messages: Anthropic.Messages.MessageParam[],
    persona: IAIPersona,
    options?: { stream?: boolean; providerConfig?: ReactorProviderConfig }
  ): Anthropic.Messages.MessageCreateParams {
    const providerConfig = options?.providerConfig;
    // Normalized augmented config → synthetic schema tool, tool_choice, sampling.
    const augmented = toAnthropicParams(providerConfig, this.modelId);
    
    const toolsList = (this.chatState?.tools !== undefined && this.chatState?.tools !== null)
      ? (this.chatState.tools as MacroToolDefinition[])
      : persona.tools;
    const personaTools = this.convertToolsToAnthropicFormat(toolsList);

    // The drop of sampling parameters is UNCONDITIONAL as of API version 2026-10-21:
    // the Messages endpoint accepts none of `temperature`, `top_p` or `top_k`, and
    // answers any of them with
    //   400 invalid_request_error "<param>: Extra inputs are not permitted"
    // for every model. Pinning the previous `anthropic-version: 2023-06-01` makes the
    // same request succeed, so this is a wire-version change, not a model-capability
    // one.
    //
    // Nothing in this method resolves sampling support any more, and nothing below
    // reads it. The `sampling:` flags in providers.yaml are POLICY METADATA only —
    // they no longer describe what can be put on the wire, and no caller value from
    // either source is emitted. The single drop point is the sweep at the end of this
    // method.

    // How this model does thinking (adaptive / budget / none). Thinking is disabled
    // for structured output only, and only where that is a forced tool_choice, which
    // conflicts with it. A native output format does not (see claudeStructuredOutput.ts).
    //
    // Sampling deliberately does NOT gate thinking. anthropic-version 2026-10-21
    // rejects temperature/top_p/top_k outright, so a caller's sampling value is
    // dropped before it reaches the wire and cannot influence the model — an
    // unsendable knob must therefore not cost the caller reasoning either.
    //
    // This replaces an earlier gate keyed on the providers.yaml sampling flags, which
    // made identical caller config disable thinking on a `temperature: true` model and
    // leave it on for a `temperature: false` one — i.e. the outcome depended on a flag
    // this upgrade itself declares wire-irrelevant. Pinned by tests on both flavours.
    const thinkingSupport = providerConfig?.modelThinking ?? this.getThinkingSupport();
    const enableThinking =
      thinkingSupport.supported !== false && thinkingSupport.mode !== "none" &&
      // An empty fragment means "send no thinking field", for a model that refuses `disabled`.
      (providerConfig?.resolvedThinking
        ? !!providerConfig.resolvedThinking.thinking && providerConfig.resolvedThinking.thinking.type !== "disabled"
        : persona.modelConfig?.enableThinking !== false) &&
      !providerConfig?.structuredOutput;

    const params: Anthropic.Messages.MessageCreateParams & SamplingParams = {
      model: this.modelId,
      max_tokens: providerConfig?.maxTokens ?? persona.modelConfig?.maxTokens ?? 16000,
      // Replayed reasoning blocks are only legal when this request enables
      // thinking; with thinking off they are a 400, so drop them here.
      messages: enableThinking ? messages : this.stripThinkingBlocks(messages),
      // Compaction summaries are `system` turns, which the history conversion skips because the
      // Messages API takes the system prompt as a parameter. Without this the model never saw one.
      system: withCompactionSummaries(this.createSystemPrompt(persona).content, this.chatState?.history),
    };

    if (enableThinking && thinkingSupport.mode === "adaptive") {
      // Adaptive thinking: Claude decides depth. budget_tokens is rejected (400);
      // depth is controlled via output_config.effort. display defaults to
      // "omitted" (empty reasoning text) on newer models, so honour the config.
      const thinking: Record<string, unknown> = { type: "adaptive" };
      if (thinkingSupport.display) thinking.display = thinkingSupport.display;
      (params as any).thinking = thinking;
      if (thinkingSupport.effort) {
        (params as any).output_config = { effort: thinkingSupport.effort };
      }
    } else if (enableThinking && thinkingSupport.mode === "budget") {
      // Legacy extended thinking. budget_tokens must be < max_tokens (min 1024).
      const requested = persona.modelConfig?.thinkingBudget || 10000;
      const budget = Math.max(
        1024,
        Math.min(requested, (params.max_tokens as number) - 1024)
      );
      (params as any).thinking = { type: "enabled", budget_tokens: budget };
    }
    // No `else` for persona sampling: the model's `temperature`/`topP` from providers.yaml
    // would once have been applied here and is now unsendable. The final sweep removes any
    // that a caller or a `raw` override merged in below.

    // Tools: structured output (without an explicit tool choice) replaces the
    // persona tools with the single forced schema tool. With a native format there is
    // no schema tool: the persona tools stay declared but switched off, because earlier
    // tool calls and thinking blocks in the history depend on the tool list.
    if (structuredOutputDisablesTools(providerConfig)) {
      params.tools = augmented.tool ? [augmented.tool as any] : personaTools;
      if (!augmented.tool && personaTools?.length) (params as any).tool_choice = { type: "none" };
    } else {
      const merged = [
        ...(personaTools || []),
        ...(augmented.tool ? [augmented.tool as any] : []),
      ];
      if (merged.length > 0) {
        params.tools = merged;
      }
    }

    if (augmented.tool_choice) {
      (params as any).tool_choice = augmented.tool_choice;
    }
    if (augmented.toolInstruction) {
      params.messages = addToLatestQuestion(
        params.messages, { type: "text", text: augmented.toolInstruction }, (block) => block?.type === "tool_result",
      );
    }

    // Caller sampling / max_tokens / stop_sequences override persona defaults.
    Object.assign(params, augmented.params);
    if (providerConfig?.resolvedThinking) {
      const resolved = providerConfig.resolvedThinking;
      if (resolved.thinking && resolved.thinking.type !== 'disabled' && augmented.tool_choice && augmented.tool_choice.type !== 'auto' && augmented.tool_choice.type !== 'none') {
        throw new Error('Thinking configuration conflicts with forced tool selection');
      }
      Object.assign(params, resolved);
    }
    if (augmented.outputFormat) {
      // Effort shares this field, and a `raw` format still wins.
      (params as any).output_config = { format: augmented.outputFormat, ...(params as any).output_config };
    }

    // The single drop point for sampling parameters. API version 2026-10-21
    // rejects all three for every model (400 "<param>: Extra inputs are not
    // permitted"), so none may leave this method — whether it arrived from the
    // persona config (providers.yaml), from the caller's providerConfig
    // (toAnthropicParams maps `temperature`/`topP` into `params`), or from a
    // `raw` override merged above. Keeping the drop here rather than at each
    // emission site means one guarantee, one place to read it.
    const stripped: string[] = [];
    if (params.temperature != null) {
      delete params.temperature;
      stripped.push("temperature");
    }
    if (params.top_p != null) {
      delete params.top_p;
      stripped.push("top_p");
    }
    if (params.top_k != null) {
      delete params.top_k;
      stripped.push("top_k");
    }
    if (stripped.length > 0) {
      this.context.debug(
        `Dropped sampling param(s) [${stripped.join(", ")}] for model ${this.modelId}: ` +
          `anthropic-version 2026-10-21 rejects them (400 "Extra inputs are not permitted")`,
        {},
        "AnthropicService.buildRequestParams"
      );
    }

    if (options?.stream) {
      (params as any).stream = true;
    }

    this.markPromptCache(params, persona, providerConfig?.raw?.system === undefined);
    validateFinalThinkingPayload('anthropic', params, this.modelId);
    return params;
  }

  /**
   * Adds the cache markers. The static one ends the part of the system prompt that every
   * conversation shares; tools come before it in the prompt, so it covers them too. The others
   * go on messages: see promptCacheMarkers.ts.
   */
  private markPromptCache(params: Anthropic.Messages.MessageCreateParams, persona: IAIPersona, ownSystem: boolean): void {
    if (this.promptCaching?.dialect !== "anthropic") return;
    const cache_control = anthropicMarker(this.promptCaching.ttl);
    // A system prompt set through `raw` replaces ours, and is the caller's to mark.
    const { stable, session } = ownSystem ? this.systemSections(persona) : { stable: "", session: "" };
    if (stable) {
      params.system = [
        { type: "text", text: stable, cache_control },
        ...(session ? [{ type: "text" as const, text: session }] : []),
      ];
    } else if (ownSystem && params.tools?.length) {
      const last = params.tools.length - 1;
      params.tools = params.tools.map((tool: any, i: number) => (i === last ? { ...tool, cache_control } : tool)) as typeof params.tools;
    }

    const { messages, ...head } = params;
    const headMarkers = (JSON.stringify([head.tools, head.system]).match(/"cache_control":\{/g) || []).length
      + ((params as any).cache_control ? 1 : 0);
    const markers = this.planMessageMarkers(messages, [head.tools, head.system], headMarkers, {
      cacheable: (block) => block?.type !== "thinking" && block?.type !== "redacted_thinking"
        && !(block?.type === "text" && !`${block.text ?? ""}`.trim()),
    });
    if (markers.length === 0) return;
    // The caller keeps `messages` for the next round of a tool loop, so only copies are marked.
    const marked = [...messages];
    for (const { message, block, ttl } of markers) {
      const content = [...blocksOf(marked[message].content)];
      content[block] = { ...content[block], cache_control: anthropicMarker(ttl) };
      marked[message] = { ...marked[message], content };
    }
    params.messages = marked;
  }

  /** Sends a request built from `messages`, with the recoveries a refused request allows. */
  private sendRequest<T>(messages: Anthropic.Messages.MessageParam[], send: () => Promise<T>): Promise<T> {
    return sendWithThinkingRecovery(messages, () => this.sendWithMarkerFallback(send), {
      isBindingError: (error) => error?.status === 400 && isThinkingBindingMessage(error?.message),
      isThinking: (block) => block?.type === "thinking" || block?.type === "redacted_thinking",
      isToolResult: (block) => block?.type === "tool_result",
      onRetry: (omitted, error) => this.context.warn(
        `Anthropic refused replayed thinking blocks; retrying without the reasoning of ${omitted}`,
        { error: error?.message, modelId: this.modelId, conversationId: this.chatState?.id },
        "AnthropicService.sendRequest",
      ),
    });
  }

  /**
   * Handle streaming request for Anthropic with tool support
   */
  private async handleStreamingRequest(args: {
    sessionId: string;
    message: string;
    persona: IAIPersona;
    history: ReactorConversationHistory;
    messageId?: string;
    providerConfig?: ReactorProviderConfig;
    /** A continuation after client-run tools: the results are in the history, there is no new message. */
    continuation?: boolean;
    replayState?: ProviderReplayState;
  }): Promise<{ content: string; finishReason: string; toolCalls: any[]; reasoning?: string; thinkingBlocks: any[]; usage?: AIChatCompletionUsage }> {
    const { sessionId, message, persona, history, messageId, providerConfig, continuation } = args;
    const structuredToolName = toAnthropicParams(providerConfig, this.modelId).structuredToolName;

    // getAIResponse appends the incoming user message to chatState.history before
    // calling us, so `history` already carries this turn — unconditionally pushing
    // it again sent the user's message to the API twice (duplicated context, and
    // billed twice). Only append it when the caller passed a history that does not
    // already end in a user turn. A continuation ends with the tool results (a
    // user turn of tool_result blocks); should they have been dropped as orphans,
    // a short nudge keeps the request valid rather than an empty user message.
    const messages = this.convertHistoryToAnthropicFormat(history);
    const lastMessage = messages[messages.length - 1];
    if (!lastMessage || lastMessage.role !== "user") {
      messages.push({ role: "user", content: continuation ? "Continue." : this.translateContentBlocks(message) });
    }

    let accumulatedText = "";
    let accumulatedReasoning = "";
    let totalTokens = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let finishReason = "stop";
    // Anthropic bills prompt tokens in three buckets: plain input, cache reads
    // (cheap) and cache writes (a premium). Anthropic's `input_tokens` excludes
    // both cache buckets, so the full prompt is their sum.
    let nonCachedInputTokens = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
    let cacheLongWriteTokens = 0;
    const collectedToolCalls: any[] = [];
    // Reasoning blocks captured verbatim (text + signature). Anthropic rejects a
    // tool-result turn whose assistant message dropped these, so they are
    // persisted alongside the tool_calls and replayed on the next request.
    const collectedThinkingBlocks: any[] = [];

    // Track current content blocks being streamed
    const currentBlocks: Map<number, {
      type: string;
      id?: string;
      name?: string;
      inputJson: string;
      thinkingText?: string;
      signature?: string;
      redactedData?: string;
    }> = new Map();

    const stream: any = await this.sendRequest(messages, async () =>
      this.anthropic.messages.create(this.buildRequestParams(messages, persona, { stream: true, providerConfig }) as any));

    for await (const chunk of stream as AsyncIterable<any>) {
      // A partial stream can already be visible to clients; never replay it.
      markProviderResponseStarted(args.replayState);
      switch (chunk.type) {
        case "message_start": {
          // Extract prompt usage from message_start, including the prompt-cache
          // buckets. Reading only `input_tokens` both dropped the cached tokens
          // from the total and made every cached turn look full-price.
          if (chunk.message?.usage) {
            nonCachedInputTokens = chunk.message.usage.input_tokens || 0;
            cacheReadTokens = chunk.message.usage.cache_read_input_tokens || 0;
            cacheCreationTokens = chunk.message.usage.cache_creation_input_tokens || 0;
            cacheLongWriteTokens = chunk.message.usage.cache_creation?.ephemeral_1h_input_tokens || 0;
          }
          break;
        }
        case "content_block_start": {
          const index = chunk.index;
          if (chunk.content_block?.type === "tool_use") {
            currentBlocks.set(index, {
              type: "tool_use",
              id: chunk.content_block.id,
              name: chunk.content_block.name,
              inputJson: "",
            });
            // No event yet: the client treats a tool_call event as a call to
            // run, so it is sent once, with its arguments, after the stream.
          } else if (chunk.content_block?.type === "thinking") {
            currentBlocks.set(index, {
              type: "thinking",
              inputJson: "",
              // Adaptive thinking with display:"omitted" streams a thinking block
              // whose text is empty but whose signature still must be replayed.
              thinkingText: chunk.content_block.thinking || "",
              signature: chunk.content_block.signature || undefined,
            });
          } else if (chunk.content_block?.type === "redacted_thinking") {
            currentBlocks.set(index, {
              type: "redacted_thinking",
              inputJson: "",
              redactedData: chunk.content_block.data,
            });
          } else if (chunk.content_block?.type === "text") {
            currentBlocks.set(index, { type: "text", inputJson: "" });
          }
          break;
        }
        case "content_block_delta": {
          const index = chunk.index;
          const block = currentBlocks.get(index);
          if (!block) break;

          if (chunk.delta?.type === "signature_delta") {
            // The signature arrives as its own delta on the thinking block and is
            // mandatory when the block is replayed — without it Anthropic 400s.
            block.signature = (block.signature || "") + (chunk.delta.signature || "");
            break;
          }

          if (chunk.delta?.type === "thinking_delta" && block.type === "thinking") {
            const delta = chunk.delta.thinking || "";
            block.thinkingText = (block.thinkingText || "") + delta;
            accumulatedReasoning += delta;
            const event = this.createReasoningEvent(
              delta,
              delta,
              accumulatedReasoning.length,
              false,
              sessionId
            );
            event.messageId = messageId;
            await this.streamingTransportManager.sendEventToSession(sessionId, event);
          } else if (chunk.delta?.type === "text_delta") {
            const delta = chunk.delta.text || "";
            accumulatedText += delta;
            const event = this.createTokenEvent(
              delta,
              delta,
              accumulatedText.length,
              false,
              sessionId
            );
            event.messageId = messageId;
            await this.streamingTransportManager.sendEventToSession(sessionId, event);
          } else if (chunk.delta?.type === "input_json_delta") {
            block.inputJson += chunk.delta.partial_json || "";
          }
          break;
        }
        case "content_block_stop": {
          const index = chunk.index;
          const block = currentBlocks.get(index);
          if (block?.type === "thinking") {
            // Only a signed block can be replayed; an unsigned one would be
            // rejected, so drop it rather than poison the next request.
            if (block.signature) {
              collectedThinkingBlocks.push({
                type: "thinking",
                thinking: block.thinkingText || "",
                signature: block.signature,
              });
            }
            currentBlocks.delete(index);
            break;
          }
          if (block?.type === "redacted_thinking" && block.redactedData) {
            collectedThinkingBlocks.push({
              type: "redacted_thinking",
              data: block.redactedData,
            });
            currentBlocks.delete(index);
            break;
          }
          if (block?.type === "tool_use" && block.id && block.name) {
            // Structured-output terminal bypass: the forced schema tool's accumulated
            // JSON is the response content, not an executable tool call.
            if (structuredToolName && block.name === structuredToolName) {
              accumulatedText += block.inputJson;
              currentBlocks.delete(index);
              break;
            }
            // Anthropic emits NO input_json_delta events for a tool_use block
            // that takes no arguments, so block.inputJson stays "". Emitting
            // arguments:"" produces invalid JSON downstream — the client and
            // executeMacro both call JSON.parse(arguments), and JSON.parse("")
            // throws "Unexpected end of JSON input". Normalize empty/whitespace
            // accumulations to "{}" so arguments is ALWAYS a valid JSON string.
            const normalizedArgs =
              block.inputJson && block.inputJson.trim().length > 0
                ? block.inputJson
                : "{}";
            collectedToolCalls.push({
              id: block.id,
              type: "function",
              function: {
                name: block.name,
                arguments: normalizedArgs,
              },
            });
          }
          currentBlocks.delete(index);
          break;
        }
        case "message_delta": {
          // Extract output token usage and stop reason. The final `usage` block
          // sometimes also carries the prompt-cache split, so it is read
          // defensively when present.
          if (chunk.usage) {
            completionTokens = chunk.usage.output_tokens || 0;
            if (typeof chunk.usage.cache_read_input_tokens === "number") {
              cacheReadTokens = chunk.usage.cache_read_input_tokens;
            }
            if (typeof chunk.usage.cache_creation_input_tokens === "number") {
              cacheCreationTokens = chunk.usage.cache_creation_input_tokens;
            }
            if (typeof chunk.usage.input_tokens === "number") {
              nonCachedInputTokens = chunk.usage.input_tokens;
            }
          }
          if (chunk.delta?.stop_reason) {
            finishReason = chunk.delta.stop_reason;
          }
          break;
        }
        case "message_stop": {
          // Message is complete
          break;
        }
      }
    }

    this.assertSchemaEnforced(finishReason);

    // Even an empty completed stream emits a completion event below. Fence
    // before that event, including an ambiguous transport acknowledgement.
    markProviderResponseStarted(args.replayState);

    // The full prompt is input + cache read + cache write; Anthropic's
    // `input_tokens` alone excludes both cache buckets.
    promptTokens = nonCachedInputTokens + cacheReadTokens + cacheCreationTokens;
    this.recordPromptCache({ promptTokens, cacheHitTokens: cacheReadTokens, cacheWriteTokens: cacheCreationTokens });
    totalTokens = promptTokens + completionTokens;

    // A turn cut off at the output limit would otherwise read as a finished (or
    // empty) answer. Streamed as text so the client shows it, and kept in the
    // content so the next turn knows the answer was cut short.
    if (finishReason === "max_tokens" && collectedToolCalls.length === 0) {
      const note = this.withOutputLimitNote(accumulatedText, finishReason).slice(accumulatedText.length);
      if (note) {
        accumulatedText += note;
        const event = this.createTokenEvent(note, note, accumulatedText.length, false, sessionId);
        event.messageId = messageId;
        await this.streamingTransportManager.sendEventToSession(sessionId, event);
      }
    }

    // The turn is NOT saved here. ReactorConversationService saves the returned
    // completion (tool calls, reasoning and the verbatim thinking blocks needed to
    // replay a tool turn, see convertHistoryToAnthropicFormat) into the message
    // store, as it does for OpenAIService. Writing it here went to the retired
    // embedded `history` array, which the message store strips: the turn was
    // lost and every tool result became an orphan.

    // Tool calls go to the client as OpenAIService sends them: one tool_call
    // event per call, with its full arguments, `isComplete: false` (not run
    // yet: the client prompts or runs it by approval mode). A start event with
    // empty arguments showed as a blank call, and a second `isComplete: true`
    // event marked it "completed" (true means the server already ran it). In
    // AUTO mode the conversation service runs the tools, so no tool_call events
    // are sent and the completion event waits for those runs.
    const autoMode = this.chatState?.toolApprovalMode === ToolApprovalMode.AUTO;
    if (!autoMode) {
      for (const call of collectedToolCalls) {
        const toolEvent = this.createToolCallEvent(call.id, call.function.name, call.function.arguments, false, undefined, sessionId);
        toolEvent.messageId = messageId;
        await this.streamingTransportManager.sendEventToSession(sessionId, toolEvent);
      }
    }

    if (!(autoMode && collectedToolCalls.length > 0)) {
      const completionEvent = this.createCompletionEvent(
        accumulatedText,
        { totalTokens, promptTokens, completionTokens, finishReason, model: this.modelId, thinking: accumulatedReasoning || undefined },
        sessionId
      );
      completionEvent.messageId = messageId;
      (completionEvent.data as any).responseLanguage = this.responseLanguageState?.responseLanguage;
      await this.streamingTransportManager.sendEventToSession(sessionId, completionEvent);
    }

    return {
      content: accumulatedText,
      finishReason,
      toolCalls: collectedToolCalls,
      reasoning: accumulatedReasoning || undefined,
      thinkingBlocks: collectedThinkingBlocks,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens,
        cacheHitTokens: cacheReadTokens,
        cacheMissTokens: nonCachedInputTokens + cacheCreationTokens,
        cacheWriteTokens: cacheCreationTokens,
        cacheLongWriteTokens,
        // One request: its total is the context size.
        contextTokens: totalTokens,
      },
    };
  }

  /**
   * Run the agentic tool loop: send message, execute any tool calls,
   * feed results back until the model produces a final response.
   *
   * The loop runs under the budget the CALLER requested, not a provider-side
   * constant. A fixed cap here silently overrode `maxToolIterations` on the
   * conversation document, so a workflow that asked for 60 (or 200) was
   * truncated at 25 and the truncation was indistinguishable from a finished
   * turn. Resolution order and the no-upward-clamp rule live in
   * `../toolIterations`.
   */
  private async runToolLoop(
    messages: Anthropic.Messages.MessageParam[],
    persona: IAIPersona,
    sessionId?: string,
    messageId?: string,
    providerConfig?: ReactorProviderConfig,
    replayState?: ProviderReplayState,
  ): Promise<{
    content: string;
    finishReason: string;
    toolCalls: any[];
    toolResults: any[];
    /** Model round-trips performed. Equals `maxToolIterations` when truncated. */
    iterations: number;
    /** Effective budget this loop ran under (never a hidden constant). */
    maxToolIterations: number;
    /**
     * Summed over every model request the loop made (cost and the usage
     * ledger), plus `contextTokens`: the prompt + completion of the LAST
     * request, which is the conversation's size as the model last saw it.
     */
    usage: { promptTokens: number; completionTokens: number; cacheHitTokens?: number | null; cacheMissTokens?: number | null; cacheWriteTokens?: number | null; cacheLongWriteTokens?: number | null; contextTokens: number };
  }> {
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalCacheHitTokens = 0;
    let totalCacheMissTokens = 0;
    let totalCacheWriteTokens = 0;
    let totalCacheLongWriteTokens = 0;
    let lastRequestTokens = 0;
    // Only the calls the loop EXECUTED. A schema tool, or a tool_use the model
    // left behind when it stopped for another reason, never ran.
    const allToolCalls: any[] = [];
    const allToolResults: any[] = [];
    // When structured output is requested we force a synthetic schema tool. Its
    // tool_use is the structured result — never an executable macro.
    const structuredToolName = toAnthropicParams(providerConfig, this.modelId).structuredToolName;

    // The budget comes from the conversation the provider loaded — the only
    // source there is. `chatState` is the snapshot `AIProviderBase.loadChatState`
    // built (which now carries `maxToolIterations`), and `chatStateModel` is the
    // live Mongoose document, consulted second so a budget changed mid-session is
    // honoured even when the snapshot predates it. No per-call override is offered:
    // the workflow and the chat UI both set the budget on the conversation, and an
    // unused parameter advertising an override nobody supplies is a misleading API.
    const maxToolIterations = resolveMaxToolIterations(
      (this.chatState as any)?.maxToolIterations ??
        (this.chatStateModel as any)?.maxToolIterations,
    );
    let iterations = 0;

    for (let iteration = 0; iteration < maxToolIterations; iteration++) {
      iterations = iteration + 1;
      const response = (await this.sendRequest(messages, async () =>
        this.anthropic.messages.create(this.buildRequestParams(messages, persona, { providerConfig })))) as Anthropic.Messages.Message;
      // Set before tool dispatch: even a thrown/ambiguous tool completion must
      // not restart this logical operation at either retry boundary.
      markProviderResponseStarted(replayState);

      // Accumulate usage, including the prompt-cache buckets. `input_tokens`
      // excludes both cache reads and writes, so the full prompt is the sum.
      if (response.usage) {
        const rawUsage = response.usage as any;
        const nonCachedInput = rawUsage.input_tokens || 0;
        const cacheRead = rawUsage.cache_read_input_tokens || 0;
        const cacheCreation = rawUsage.cache_creation_input_tokens || 0;
        totalPromptTokens += nonCachedInput + cacheRead + cacheCreation;
        totalCompletionTokens += rawUsage.output_tokens || 0;
        totalCacheHitTokens += cacheRead;
        totalCacheMissTokens += nonCachedInput + cacheCreation;
        this.recordPromptCache({
          promptTokens: nonCachedInput + cacheRead + cacheCreation, cacheHitTokens: cacheRead, cacheWriteTokens: cacheCreation,
        });
        totalCacheWriteTokens += cacheCreation;
        totalCacheLongWriteTokens += rawUsage.cache_creation?.ephemeral_1h_input_tokens || 0;
        lastRequestTokens = nonCachedInput + cacheRead + cacheCreation + (rawUsage.output_tokens || 0);
      }

      this.assertSchemaEnforced(response.stop_reason);
      const responseText = this.extractResponseText(response);
      const toolUseBlocks = this.extractToolUseBlocks(response);

      // Add assistant response to messages for context
      messages.push({ role: "assistant", content: response.content });

      // Structured-output terminal bypass: surface the forced schema tool's input
      // as the JSON result instead of dispatching it to the macro executor.
      if (structuredToolName) {
        const structuredBlock = toolUseBlocks.find(
          (b: any) => b.name === structuredToolName,
        );
        if (structuredBlock) {
          return {
            content: JSON.stringify((structuredBlock as any).input ?? {}),
            finishReason: "end_turn",
            toolCalls: allToolCalls,
            toolResults: allToolResults,
            iterations,
            maxToolIterations,
            usage: {
              promptTokens: totalPromptTokens,
              completionTokens: totalCompletionTokens,
              cacheHitTokens: totalCacheHitTokens,
              cacheMissTokens: totalCacheMissTokens,
              cacheWriteTokens: totalCacheWriteTokens,
              cacheLongWriteTokens: totalCacheLongWriteTokens,
              contextTokens: lastRequestTokens,
            },
          };
        }
      }

      // If no tool calls or stop reason is not tool_use, we're done
      if (response.stop_reason !== "tool_use" || toolUseBlocks.length === 0) {
        const finishReason = response.stop_reason || "end_turn";
        return {
          content: this.withOutputLimitNote(responseText, finishReason),
          finishReason,
          toolCalls: allToolCalls,
          toolResults: allToolResults,
          iterations,
          maxToolIterations,
          usage: {
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            cacheHitTokens: totalCacheHitTokens,
            cacheMissTokens: totalCacheMissTokens,
            cacheWriteTokens: totalCacheWriteTokens,
            cacheLongWriteTokens: totalCacheLongWriteTokens,
            contextTokens: lastRequestTokens,
          },
        };
      }

      // Execute all tool calls and collect results
      allToolCalls.push(...this.toolUseBlocksToToolCalls(toolUseBlocks));
      const toolResults: Anthropic.Messages.ToolResultBlockParam[] = [];
      for (const toolBlock of toolUseBlocks) {
        this.context.log(
          `Executing tool: ${toolBlock.name}`,
          { toolId: toolBlock.id },
          "AnthropicService.runToolLoop"
        );

        // Emit streaming event for tool execution if streaming
        if (this.streamingMode === StreamingMode.SSE && sessionId) {
          const toolEvent = this.createToolCallEvent(
            toolBlock.id,
            toolBlock.name,
            JSON.stringify(toolBlock.input),
            false,
            undefined,
            sessionId
          );
          toolEvent.messageId = messageId;
          await this.streamingTransportManager.sendEventToSession(sessionId, toolEvent);
        }

        const result = await this.executeToolCall(toolBlock);
        toolResults.push(result);

        allToolResults.push({
          tool_call_id: toolBlock.id,
          name: toolBlock.name,
          content: result.content,
          is_error: result.is_error || false,
        });

        // Emit streaming event for tool result
        if (this.streamingMode === StreamingMode.SSE && sessionId) {
          const toolEvent = this.createToolCallEvent(
            toolBlock.id,
            toolBlock.name,
            JSON.stringify(toolBlock.input),
            true,
            result.content,
            sessionId
          );
          toolEvent.messageId = messageId;
          await this.streamingTransportManager.sendEventToSession(sessionId, toolEvent);
        }
      }

      // Add tool results as a user message
      messages.push({ role: "user", content: toolResults });
    }

    // Exceeded max iterations. The message and the log line both name the
    // EFFECTIVE limit: a run that stops at a budget it cannot identify is the
    // same non-diagnosis as a run that stops silently.
    this.context.warn(
      `Tool loop exceeded ${maxToolIterations} iterations`,
      { maxToolIterations, iterations, provider: "anthropic" },
      "AnthropicService.runToolLoop"
    );
    return {
      content: `I've reached the maximum number of tool iterations (${maxToolIterations}). Here's what I have so far based on the tools I've used.`,
      finishReason: TOOL_LOOP_TRUNCATED_FINISH_REASON,
      toolCalls: allToolCalls,
      toolResults: allToolResults,
      iterations,
      maxToolIterations,
      usage: {
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        cacheHitTokens: totalCacheHitTokens,
        cacheMissTokens: totalCacheMissTokens,
        cacheWriteTokens: totalCacheWriteTokens,
        cacheLongWriteTokens: totalCacheLongWriteTokens,
        contextTokens: lastRequestTokens,
      },
    };
  }

  private async getAIResponse(
    message: string,
    role: "user" | "assistant" | "tool" | "system" = "user",
    messageId?: string,
    providerConfig?: ReactorProviderConfig,
    replayState?: ProviderReplayState,
    currentTurnMessageId?: string,
  ): Promise<AIChatCompletion> {
    try {
      // Use the persona already resolved and stored in chatState by initialize().
      // Re-fetching from personaProvider is fragile (may return a different shape
      // or fail for personas not registered at startup).
      const persona: IAIPersona = this.chatState.persona;
      if (!persona) {
        throw new AIProviderError(
          `No persona available in chat state for personaId ${this.chatState.personaId}`,
        );
      }

      // Tool results are in the history; the model takes the next step.
      if (role === "tool") {
        // On an SSE turn the client ran the tools (with the user's approval) and
        // continues here. Stream the next step back so the client stays in
        // control of any further tools, as OpenAIService does. A server-side
        // loop here ran tools unseen, without approval, and its calls were then
        // dispatched again by the client.
        if (this.streamingMode === StreamingMode.SSE) {
          const streamed = await this.handleStreamingRequest({
            sessionId: this.chatState.id,
            message,
            persona,
            history: this.chatState.history,
            messageId,
            providerConfig,
            replayState,
            continuation: true,
          });
          return this.withReasoning(
            this.buildCompletion(streamed.content, streamed.finishReason, streamed.toolCalls, streamed.usage),
            streamed.reasoning,
            streamed.thinkingBlocks,
          );
        }
        // Non-streaming callers (workflows, summaries) have no client to run
        // tools, so the loop runs them here.
        const messages = this.convertHistoryToAnthropicFormat(this.chatState.history);
        const result = await this.runToolLoop(messages, persona, this.chatState.id, messageId, providerConfig, replayState);
        return this.buildToolLoopCompletion(result, this.toLoopCompletionUsage(result.usage));
      }

      // Handle user messages
      if (role === "user") {
        // Reuse the logical input identity across transport retries, not text
        // equality (two distinct turns may contain the same text).
        const userConversationHistoryItem: ReactorConversationHistoryItem = {
          id: currentTurnMessageId || new ObjectId(),
          role: "user",
          content: message,
          timestamp: new Date(),
          tool_results: [],
        };
        if (!this.chatState.history.some(item =>
          String(item.id ?? (item as any)._id) === String(userConversationHistoryItem.id))) {
          this.chatState.history.push(userConversationHistoryItem);
        }

        const messages = this.convertHistoryToAnthropicFormat(this.chatState.history);

        if (this.streamingMode === StreamingMode.SSE) {
          const streamResult = await this.handleStreamingRequest({
            sessionId: this.chatState.id,
            message,
            persona,
            history: this.chatState.history,
            messageId,
            providerConfig,
            replayState,
          });

          // When streaming via SSE, tool_call events have already been sent
          // to the client. The client will execute the tools and call back
          // with role='tool' + continueAfterTools. Do NOT execute tools
          // server-side here — that causes dual execution and corrupted
          // conversation history.
          const streamUsage: AIChatCompletionUsage | undefined = streamResult.usage ? {
            promptTokens: streamResult.usage.promptTokens,
            completionTokens: streamResult.usage.completionTokens,
            totalTokens: streamResult.usage.totalTokens,
            cacheHitTokens: streamResult.usage.cacheHitTokens,
            cacheMissTokens: streamResult.usage.cacheMissTokens,
            cacheWriteTokens: streamResult.usage.cacheWriteTokens,
            ...(streamResult.usage.cacheLongWriteTokens ? { cacheLongWriteTokens: streamResult.usage.cacheLongWriteTokens } : {}),
            contextTokens: streamResult.usage.contextTokens,
          } : undefined;
          return this.withReasoning(
            this.buildCompletion(streamResult.content, streamResult.finishReason, streamResult.toolCalls, streamUsage),
            streamResult.reasoning,
            streamResult.thinkingBlocks,
          );
        }

        // Non-streaming path with tool loop
        const result = await this.runToolLoop(messages, persona, this.chatState.id, messageId, providerConfig, replayState);
        return this.buildToolLoopCompletion(result, this.toLoopCompletionUsage(result.usage));
      }

      // Handle other roles - just add to history without getting response
      const historyItem = {
        id: new ObjectId(),
        role,
        content: message,
        timestamp: new Date(),
        tool_results: [],
      } as ReactorConversationHistoryItem;

      this.chatState.history.push(historyItem);

      return this.buildCompletion("", "stop", []);
    } catch (error) {
      this.context.error(
        `Error in getAIResponse: ${error.message ?? error.toString()}`,
        { error },
        "AnthropicService.getAIResponse"
      );
      throw error;
    }
  }

  /**
   * Build a standardized AIChatCompletion response
   */
  /**
   * Hands a streamed turn's reasoning to ReactorConversationService, which saves
   * `reasoning` as the turn's thinking and the message's `thinking_blocks`
   * verbatim (signed blocks must be replayed on the next tool turn).
   */
  private withReasoning(completion: AIChatCompletion, reasoning?: string, thinkingBlocks?: any[]): AIChatCompletion {
    if (reasoning) (completion as any).reasoning = reasoning;
    if (thinkingBlocks && thinkingBlocks.length > 0) {
      (completion.choices[0].message as any).thinking_blocks = thinkingBlocks;
    }
    return completion;
  }

  private buildCompletion(content: string, finishReason: string, toolCalls: any[], usage?: AIChatCompletionUsage): AIChatCompletion {
    const completion: AIChatCompletion = {
      id: new ObjectId(),
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: {
            content,
            role: "assistant",
            tool_calls: toolCalls,
          },
          finish_reason: finishReason,
        },
      ],
      created: new Date(),
    };
    if (usage) {
      completion.usage = usage;
    }
    return completion;
  }

  /**
   * Claude 5.6 reports output that never matched the schema as a normal response. Its content can
   * be empty or cut short, so it is an error here, as it already is (a 400) on Amazon Bedrock.
   */
  private assertSchemaEnforced(stopReason?: string | null): void {
    if (stopReason !== "schema_enforcement_failed") return;
    throw new AIProviderError(
      `${this.modelId} could not complete a response that matches the requested schema. Sending the request again can succeed; `
        + "if it does not, check that the prompt and the schema ask for the same values.",
      { stopReason },
    );
  }

  /**
   * Appends a short note when the model stopped at its output limit, so a
   * truncated (or empty) answer is not mistaken for a finished one. The limit
   * is the caller's max_tokens, else the persona's maxTokens, else 16000
   * (see buildRequestParams).
   */
  private withOutputLimitNote(text: string, stopReason?: string | null): string {
    if (stopReason !== "max_tokens") return text;
    const note = "[The model reached its output limit before finishing. Ask it to continue, or raise the persona's maxTokens.]";
    return text.trim() ? `${text}\n\n${note}` : note;
  }

  /**
   * The completion usage of a server-side tool loop: tokens summed over every
   * request (what the turn cost), and `contextTokens` from the last request
   * (how large the conversation is). See `AIChatCompletionUsage.contextTokens`.
   */
  private toLoopCompletionUsage(
    usage?: Awaited<ReturnType<AnthropicService["runToolLoop"]>>["usage"],
  ): AIChatCompletionUsage | undefined {
    if (!usage) return undefined;
    return {
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.promptTokens + usage.completionTokens,
      cacheHitTokens: usage.cacheHitTokens,
      cacheMissTokens: usage.cacheMissTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      ...(usage.cacheLongWriteTokens ? { cacheLongWriteTokens: usage.cacheLongWriteTokens } : {}),
      contextTokens: usage.contextTokens,
    };
  }

  /**
   * Build the completion for a finished tool loop, marking the turn as
   * TRUNCATED when the loop ran out of budget.
   *
   * Every tool call the loop made has ALREADY been executed, so none is
   * reported as `tool_calls`: callers treat those as pending and would run
   * them a second time (a client replayed a whole loop's shell commands that
   * way). The executed calls are kept as a record under `executed_tool_calls`
   * on the message, which nothing dispatches.
   *
   * Without the marker a capped turn is indistinguishable from a finished one —
   * both carry content and no pending tool calls — so the conversation service
   * reports it as complete and a reviewer can approve a partial fix. The flags
   * mirror the shape `ReactorConversationService` already uses for its own
   * iteration limit, so both loops surface through the same pause path.
   */
  private buildToolLoopCompletion(
    result: {
      content: string;
      finishReason: string;
      toolCalls: any[];
      iterations: number;
      maxToolIterations: number;
    },
    usage?: AIChatCompletionUsage,
  ): AIChatCompletion {
    const completion = this.buildCompletion(
      result.content,
      result.finishReason,
      [],
      usage,
    );
    const loopMessage: any = completion.choices?.[0]?.message;
    if (loopMessage && result.toolCalls.length > 0) {
      loopMessage.executed_tool_calls = result.toolCalls.map((call) => ({ ...call, status: "completed" }));
    }

    if (result.finishReason !== TOOL_LOOP_TRUNCATED_FINISH_REASON) return completion;

    const fields = toolLoopTruncationFields({
      iterationsCompleted: result.iterations,
      maxToolIterations: result.maxToolIterations,
    });

    Object.assign(completion, fields);
    const message = completion.choices?.[0]?.message;
    if (message) Object.assign(message, fields);

    return completion;
  }

  async chat(
    params: AIChatParams & { persistState?: boolean; currentTurnMessageId?: string; onResponseStarted?: () => void }
  ): Promise<AIChatCompletion> {
    const {
      personaId,
      chatSessionId,
      message,
      role = "user",
      tool_name,
      tool_args,
      tool_call_id,
      persistState = true,
      streamingMode = StreamingMode.NONE,
      providerConfig,
    } = params;

    let lastError: any;
    let maxRetries = 2;
    this.streamingMode = streamingMode;
    // Per invocation, not provider-instance state: nested/concurrent calls must
    // never reset another operation's replay fence.
    const replayState: ProviderReplayState = { responseStarted: false, onResponseStarted: params.onResponseStarted };
    const messageId = new ObjectId();
    const currentTurnMessageId = params.currentTurnMessageId || new ObjectId().toHexString();

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        // Initialize if needed
        if (
          !this.anthropic ||
          (chatSessionId && this.chatState?.id !== chatSessionId)
        ) {
          const persona = await this.personaProvider.getPersona(personaId);
          if (!persona) {
            throw new AIProviderError(`Persona ${personaId} not found`);
          }
          await this.initialize(chatSessionId, persona);
        }

        const response = await this.getAIResponse(message, role, messageId.toString(), providerConfig, replayState, currentTurnMessageId);
        markProviderResponseStarted(replayState);

        // Add AI response to history (only when NOT already persisted by
        // handleStreamingRequest — otherwise we create duplicate entries
        // that produce duplicate tool_result blocks on the next turn).
        if (response.choices && response.choices.length > 0 && !(response as any).__persisted) {
          this.chatState.history.push({
            id: messageId,
            timestamp: new Date(),
            tool_calls: response.choices[0].message.tool_calls ?? [],
            tool_results: [],
            role: "assistant",
            content: response.choices[0].message.content,
          } as ReactorConversationHistoryItem);
        }

        // Skip persistChatState when processAIResponse in the conversation
        // service will handle persistence.  The full-document overwrite in
        // persistChatState races with the $push operations done by
        // processAIResponse and executeMacro, causing duplicate history
        // entries on the next load.
        if (persistState && !(response as any).__persisted) {
          await this.persistChatState();
        }

        return response;
      } catch (error: any) {
        lastError = error;

        // On first retryable error, adjust maxRetries based on error type
        // (rate-limit errors get more retries)
        if (attempt === 1) {
          maxRetries = this.getMaxRetries(error);
        }

        if (!replayState.responseStarted && !isProviderReplayUnsafe(error) && attempt < maxRetries && this.isRetryableError(error)) {
          const backoffDelay = this.getBackoffDelay(error, attempt);
          const reason = this.getRetryReason(error);

          this.context.warn(
            `${reason} — retry ${attempt}/${maxRetries} in ${backoffDelay}ms (${error.message})`,
            { error, attempt, maxRetries, backoffDelay },
            "AnthropicService.chat"
          );

          // Send retry event to client via SSE so they see feedback
          if (this.streamingMode === StreamingMode.SSE && chatSessionId) {
            const retryEvent = this.createRetryEvent(
              attempt,
              maxRetries,
              backoffDelay,
              reason,
              chatSessionId
            );
            await this.streamingTransportManager.sendEventToSession(chatSessionId, retryEvent)
              .catch((err) => this.context.warn(
                `Failed to send retry SSE event: ${err.message}`,
                { err },
                "AnthropicService.chat"
              ));
          }

          await new Promise((resolve) => setTimeout(resolve, backoffDelay));
          continue;
        }

        break;
      }
    }

    this.context.error(
      `Error in chat after ${maxRetries} attempts: ${lastError?.message ?? lastError?.toString()}`,
      { error: lastError, params },
      "AnthropicService.chat",
    );

    // Surface the error to the caller so the conversation service can
    // return a proper ReactorErrorResponse to the client.
    // Preserve the fence and original transport error across the adapter throw.
    // The caller cannot infer replay safety merely from a 503/timeout message.
    const failure = new AIProviderError(lastError?.message || "AI provider request failed after retries");
    Object.assign(failure, {
      cause: lastError,
      replayUnsafe: replayState.responseStarted || isProviderReplayUnsafe(lastError),
    });
    throw failure;
  }

  /**
   * Determine if an error is retryable
   */
  private isRetryableError(error: any): boolean {
    if (!error || isProviderReplayUnsafe(error)) return false;

    // Check for Anthropic SDK error status codes
    if (error.status) {
      const retryableStatuses = [429, 500, 502, 503, 504, 529];
      if (retryableStatuses.includes(error.status)) return true;
    }

    const errorMessage = error.message?.toLowerCase() || "";
    const errorCode = String(error.code || "").toLowerCase();

    const retryablePatterns = [
      "rate limit",
      "timeout",
      "network",
      "connection",
      "temporary",
      "service unavailable",
      "internal server error",
      "bad gateway",
      "gateway timeout",
      "throttling",
      "throttled",
      "overloaded",
    ];

    return retryablePatterns.some(
      (pattern) => errorMessage.includes(pattern) || errorCode.includes(pattern)
    );
  }

  // chatAudio and speech2Text are inherited from AIProviderBase
  // which delegates to the SpeechService

  // Dependency injection setters
  setFileService(fileService: Reactory.Service.IReactoryFileService) {
    this.fileService = fileService;
  }

  setUserService(userService: Reactory.Service.IReactoryUserService) {
    this.userService = userService;
  }

  setFetchService(fetchService: Reactory.Service.IFetchService) {
    this.fetchService = fetchService;
  }

  setPersonaProvider(personaProvider: AIPersonaProvider) {
    this.personaProvider = personaProvider;
  }

  setMacroService(macroService: ReactorMacroService) {
    this.macroService = macroService;
  }

  setStreamingSessionManager(streamingSessionManager: StreamingSessionManager) {
    this.streamingSessionManager = streamingSessionManager;
  }

  setStreamingTransportManager(streamingTransportManager: StreamingTransportManager) {
    this.streamingTransportManager = streamingTransportManager;
  }

  toString(includeVersion?: boolean): string {
    return `AnthropicService${includeVersion ? "@1.0.0" : ""}`;
  }

  description = "Service for managing Anthropic AI API requests";
  tags = ["ai", "anthropic", "claude"];
  nameSpace = "reactor";
  name = "AnthropicService";
  version = "1.0.0";
}

export default AnthropicService;
