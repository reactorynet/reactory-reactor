import { validateFinalThinkingPayload } from '../thinking';
import Reactory from "@reactorynet/reactory-core";
import { service } from "@reactory/server-core/application/decorators/service";
import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  type ContentBlock,
  type ConverseCommandInput,
  type ConverseCommandOutput,
  type ConverseStreamCommandInput,
  type InferenceConfiguration,
  type Message,
  type OutputConfig,
  type Tool,
  type ToolChoice,
  type ToolUseBlock,
} from "@aws-sdk/client-bedrock-runtime";
import fs from "fs";
import {
  AIChatParams,
  AIChatCompletion,
  AIChatCompletionUsage,
  ReactorProviderConfig,
} from "../../../types/model.types";
import { structuredOutputDisablesTools, toBedrockConverseParams } from "./providerConfigTranslators";
import { isBedrockGptModel } from "./openaiEndpoints";
import { addToLatestQuestion } from "./claudeStructuredOutput";
import {
  loadProviders,
  findModelById,
  resolveThinkingSupport,
  type ProviderConfig,
  type ProviderModelConfig,
} from "../../../ai/providers/provider-loader";
import {
  AIStreamingCapabilities,
  IAIPersona,
  IReactorProviderService,
} from "../../../types/service.types";
import AIPersonaProvider from "../AIPersonaProvider";
import AIProviderBase from "./AIProviderBase";
import { AIProviderError } from "./AIProviderError";
import { findRegistryProvider } from "./registryEndpoint";
import { orderToolResultsAfterCalls } from "./toolResultOrder";
import { sendWithThinkingRecovery } from "./thinkingRecovery";
import { placeFileContents } from "./sessionFiles";
import { completeToolIds } from "./toolIds";
import { bedrockMarker, sortByName } from "../promptCache";
import { BedrockTextSplitter, writesInlineThinkingTags } from "./bedrockTextSplitter";
import {
  describeBedrockError,
  getBedrockRuntimeClient,
  isAwsCredentialError,
  isThinkingBindingError,
  resolveBedrockConnectionSettings,
  type BedrockConnectionSettings,
} from "./bedrockClient";
import { ObjectId } from "mongodb";
import ReactorMacroService from "./ReactorMacroService";
import { MacroToolDefinition, ToolApprovalMode } from "@reactory/server-modules/reactory-reactor/ai/openai/types/chat";
import {
  ReactorConversationHistory,
  ReactorConversationHistoryItem,
} from "@reactory/server-modules/reactory-reactor/models/ReactorChatState";
import {
  CompletionStreamingEvent,
  ReasoningStreamingEvent,
  RetryStreamingEvent,
  StreamingEvent,
  StreamingEventType,
  StreamingMode,
  TokenStreamingEvent,
  ToolCallStreamingEvent,
} from "../types/streaming.types";
import { StreamingSessionManager } from "../StreamingSessionManager";
import { StreamingTransportManager } from "../StreamingTransportManager";
import { StreamingEventFactory } from "../streaming/StreamingEventFactory";
import { withCompactionSummaries } from "../compaction";
import { awsSsoSignInHint } from "./awsSso";
import {
  resolveMaxToolIterations,
  TOOL_LOOP_TRUNCATED_FINISH_REASON,
  toolLoopTruncationFields,
} from "../toolIterations";

// The provider/model registry (providers.yaml plus ~/.reactor/providers.yaml),
// loaded once per process: the source of per-model output limits, sampling
// support and thinking modes.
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

/** Converse image formats, by MIME type. Anything else is described in text. */
const IMAGE_FORMATS: Record<string, "png" | "jpeg" | "gif" | "webp"> = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/jpg": "jpeg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** Converse document formats, by MIME type. */
const DOCUMENT_FORMATS: Record<string, "pdf" | "csv" | "doc" | "docx" | "xls" | "xlsx" | "html" | "txt" | "md"> = {
  "application/pdf": "pdf",
  "text/csv": "csv",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "text/html": "html",
  "text/plain": "txt",
  "text/markdown": "md",
};

/** Converse limits for inline attachments. */
const MAX_IMAGE_BYTES = 3_750_000;
const MAX_DOCUMENT_BYTES = 4_500_000;

/**
 * Claude families that reject `temperature`/`top_p` with a 400. Used when a
 * model is not in the registry; the registry's `sampling` flags win otherwise.
 */
const NO_SAMPLING_MODEL_PATTERNS = ["claude-opus-4-7", "claude-opus-4-8", "claude-opus-5", "claude-sonnet-5", "claude-fable-5", "claude-mythos-5"];

/** Default output limit when neither the persona nor the registry sets one. */
const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_ANTHROPIC_MAX_TOKENS = 16000;

/**
 * Reads an attachment through a single file descriptor, so the size check and
 * the read see the same file: checking a path and then reading it again by path
 * would let the file be swapped in between. Returns null when the file is
 * missing, not a regular file, empty, or larger than `maxBytes`.
 */
export function readAttachment(filePath: string, maxBytes: number): Buffer | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return null;
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = fs.readSync(fd, buffer, offset, stat.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset === 0) return null;
    // The file shrank while it was read: keep only what was read.
    return offset === stat.size ? buffer : Buffer.from(buffer.subarray(0, offset));
  } catch (error: any) {
    if (error?.code === "ENOENT") return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

interface TurnUsage {
  /** Summed over every request of the turn: right for cost and the usage ledger. */
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  /** The part of `cacheMissTokens` that was written to the cache. */
  cacheWriteTokens: number;
  /** The part of `cacheWriteTokens` with a one-hour lifetime. */
  cacheLongWriteTokens: number;
  /** Prompt + completion of the LAST request: the conversation's size, not a sum. */
  contextTokens: number;
}

/**
 * Amazon Bedrock through the Converse API, so one service serves every Bedrock
 * text model (Anthropic Claude, Amazon Nova, OpenAI, Qwen, Mistral, ...) with
 * the same request shape, tool use, streaming and usage reporting.
 *
 * Authentication is AWS Signature V4 with the server's AWS credentials; the
 * provider's `aws` settings choose the region and, optionally, a profile and a
 * role to assume (see bedrockClient.ts). Any registry provider whose
 * providerType is `bedrock` is routed here.
 *
 * Behaviour mirrors AnthropicService: non-streaming turns run the tool loop on
 * the server; SSE turns stream text, reasoning and tool calls, and the client
 * executes the tools and continues with role "tool".
 */
@service({
  id: "reactor.AWSBedrockService@1.0.0",
  name: "AWS Bedrock Service",
  nameSpace: "reactor",
  description: "Amazon Bedrock models through the Converse API",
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
class AWSBedrockService extends AIProviderBase {
  providerService?: IReactorProviderService;
  bedrockClient: BedrockRuntimeClient;
  connectionSettings?: BedrockConnectionSettings;
  /** The provider id the connection settings came from. */
  providerId?: string;
  modelId: string;
  fileService: Reactory.Service.IReactoryFileService;
  userService: Reactory.Service.IReactoryUserService;
  fetchService: Reactory.Service.IFetchService;
  macroService: ReactorMacroService;
  streamingMode: StreamingMode = StreamingMode.NONE;
  streamingSessionManager: StreamingSessionManager;
  streamingTransportManager: StreamingTransportManager;
  /**
   * The user turn getAIResponse added to the history for the current chat call. A retry of
   * that call finds it at the end of the history and does not add it again.
   */
  private pendingUserTurn?: ReactorConversationHistoryItem;

  constructor(props: any, context: Reactory.Server.IReactoryContext) {
    super(props, context);
    this.streamingMode = props.streamingMode || StreamingMode.NONE;
  }

  /** Requests name the persona's model (see `initializeClient`), not the conversation's. */
  public get requestModelId(): string | undefined {
    return this.modelId;
  }

  async getStreamingCapabilities(): Promise<AIStreamingCapabilities> {
    return {
      supportsTokenStreaming: true,
      supportsToolStreaming: true,
      supportsFunctionStreaming: true,
      maxConcurrentStreams: 10,
      supportedFormats: ["json", "text", "sse"],
    };
  }

  /**
   * Resolves the region, profile and role from the provider's registry entry
   * (any providerType `bedrock` provider, e.g. one per region) and takes the
   * shared client for them. Credentials are loaded lazily by the client.
   */
  protected async initializeClient(persona: IAIPersona): Promise<void> {
    const providerId = `${persona.providerId ?? ""}`.trim() || "amazon-bedrock";
    const provider = await findRegistryProvider(this.providerService, providerId);
    let settings: BedrockConnectionSettings;
    try {
      settings = resolveBedrockConnectionSettings(provider ?? { id: providerId });
    } catch (error: any) {
      throw new AIProviderError(error?.message || String(error));
    }

    const modelId = `${persona.modelId || process.env.AWS_BEDROCK_MODEL_ID || ""}`.trim();
    if (!modelId) {
      throw new AIProviderError(
        `No model selected for Amazon Bedrock provider '${providerId}'. Pick a model, or set AWS_BEDROCK_MODEL_ID.`,
      );
    }

    this.connectionSettings = settings;
    this.providerId = providerId;
    this.bedrockClient = getBedrockRuntimeClient(settings);
    this.modelId = modelId;
  }

  // ---------------------------------------------------------------------------
  // Registry lookups
  // ---------------------------------------------------------------------------

  private findModelConfig(): ProviderModelConfig | undefined {
    return findModelById(getProviderRegistry(), this.modelId)?.model;
  }

  /** True for Anthropic models, whose ids contain `anthropic.` (e.g. `eu.anthropic.claude-...`). */
  private isAnthropicModel(): boolean {
    return /(^|\.)anthropic\./.test(this.modelId);
  }

  // ---------------------------------------------------------------------------
  // Content conversion
  // ---------------------------------------------------------------------------

  /** A Converse image block from a `data:` URL, or null when it cannot be inlined. */
  private dataUrlToImageBlock(url: string): ContentBlock | null {
    const match = /^data:([^;,]+);base64,(.+)$/.exec(url);
    if (!match) return null;
    const format = IMAGE_FORMATS[match[1].toLowerCase()];
    if (!format) return null;
    const bytes = Buffer.from(match[2], "base64");
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return null;
    return { image: { format, source: { bytes } } } as ContentBlock;
  }

  /**
   * Converts OpenAI-style message content (a string or content parts) into
   * Converse content blocks. Blank text is dropped (Converse rejects it).
   * Images that cannot be inlined (remote URLs, unsupported formats, too
   * large) become a short text note instead of disappearing.
   */
  private toConverseContentBlocks(content: any): ContentBlock[] {
    if (content == null) return [];
    if (typeof content === "string") {
      return content.trim() ? [{ text: content } as ContentBlock] : [];
    }
    const parts = Array.isArray(content) ? content : [content];
    const blocks: ContentBlock[] = [];
    for (const part of parts) {
      if (!part) continue;
      if (typeof part === "string") {
        if (part.trim()) blocks.push({ text: part } as ContentBlock);
        continue;
      }
      if (part.type === "image_url" && part.image_url?.url) {
        const url = String(part.image_url.url);
        const image = this.dataUrlToImageBlock(url);
        blocks.push(image ?? ({ text: `[Image: ${url.startsWith("data:") ? "inline image not supported" : url}]` } as ContentBlock));
        continue;
      }
      if (typeof part.text === "string" && part.text.trim()) {
        blocks.push({ text: part.text } as ContentBlock);
      }
    }
    return blocks;
  }

  /** Plain text of a content value, or null when it has none. */
  private extractTextContent(content: any): string | null {
    if (!content) return null;
    if (typeof content === "string") return content.trim() || null;
    if (Array.isArray(content)) {
      const texts = content
        .map((c) => (typeof c === "string" ? c : c?.type === "text" && c.text ? c.text : ""))
        .filter(Boolean);
      return texts.length > 0 ? texts.join("\n") : null;
    }
    if (typeof content === "object" && typeof content.text === "string") {
      return content.text.trim() || null;
    }
    return null;
  }

  /**
   * A document name Converse accepts: letters, digits, single spaces, hyphens,
   * parentheses and square brackets.
   */
  private toDocumentName(fileName: string, index: number): string {
    const base = fileName.replace(/\.[^.]+$/, "");
    const cleaned = base
      .replace(/[^A-Za-z0-9\s\-()[\]]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 100);
    return cleaned || `document ${index + 1}`;
  }

  /**
   * Session files (images and documents) as Converse blocks. A document without a
   * usable name is numbered by its place in the session, so the name is the same
   * in every request.
   */
  private fileContentBlocks(files: any[]): ContentBlock[] {
    const blocks: ContentBlock[] = [];
    const attached: any[] = Array.isArray(this.chatState?.files) ? this.chatState.files : [];

    files.forEach((f: any) => {
      const index = attached.indexOf(f);
      const filePath = f?.path || f?.location;
      if (!filePath || typeof filePath !== "string") return;
      const mimeType = `${f.mimetype || (filePath.endsWith(".pdf") ? "application/pdf" : "")}`.toLowerCase();
      const imageFormat = IMAGE_FORMATS[mimeType];
      const documentFormat = DOCUMENT_FORMATS[mimeType];
      if (!imageFormat && !documentFormat) return;
      try {
        const bytes = readAttachment(filePath, imageFormat ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES);
        if (!bytes) return;
        if (imageFormat) {
          blocks.push({ image: { format: imageFormat, source: { bytes } } } as ContentBlock);
        } else {
          blocks.push({
            document: {
              format: documentFormat,
              name: this.toDocumentName(`${f.filename || f.alias || filePath.split("/").pop() || ""}`, index),
              source: { bytes },
            },
          } as ContentBlock);
        }
      } catch (err: any) {
        this.context.warn(`Failed to read file ${filePath} for Bedrock attachment: ${err.message}`, {}, "AWSBedrockService");
      }
    });
    return blocks;
  }

  private safeParseJSON(str: string): Record<string, unknown> {
    try {
      const parsed = JSON.parse(str);
      return typeof parsed === "object" && parsed !== null ? parsed : { value: parsed };
    } catch {
      return { raw: str };
    }
  }

  /**
   * Reasoning blocks stored on an assistant turn, as Converse blocks. Only
   * signed reasoning text and redacted reasoning can be replayed.
   */
  private extractReasoningBlocks(msg: ReactorConversationHistoryItem): ContentBlock[] {
    const stored = (msg as any).thinking_blocks;
    if (!Array.isArray(stored)) return [];
    const blocks: ContentBlock[] = [];
    for (const block of stored) {
      if (block?.type === "thinking" && typeof block.signature === "string" && block.signature) {
        blocks.push({ reasoningContent: { reasoningText: { text: block.thinking ?? "", signature: block.signature } } } as ContentBlock);
      } else if (block?.type === "redacted_thinking" && typeof block.data === "string" && block.data) {
        blocks.push({ reasoningContent: { redactedContent: Buffer.from(block.data, "base64") } } as ContentBlock);
      }
    }
    return blocks;
  }

  /**
   * Converts the transcript to Converse messages.
   *
   * - System turns are dropped (the system prompt is a request field).
   * - Assistant tool calls become `toolUse` blocks; tool results become
   *   `toolResult` blocks in a user turn, one per tool call id.
   * - Consecutive same-role turns are merged, unpaired tool blocks are removed,
   *   and leading assistant turns are dropped: Converse requires the
   *   conversation to start with a user turn and to alternate.
   */
  private convertHistoryToConverseFormat(history: ReactorConversationHistoryItem[]): Message[] {
    history = completeToolIds(orderToolResultsAfterCalls(history));
    const messages: Message[] = [];
    const seenToolResultIds = new Set<string>();
    const { byMessage: filesByMessage } = placeFileContents(history, this.chatState?.files);

    for (let idx = 0; idx < history.length; idx++) {
      const msg = history[idx];
      if (!msg || msg.role === "system") continue;

      if (msg.role === "assistant") {
        const blocks: ContentBlock[] = [];
        const text = this.extractTextContent(msg.content);
        if (text) blocks.push({ text } as ContentBlock);
        for (const toolCall of (msg as any).tool_calls || []) {
          const name = toolCall?.function?.name || toolCall?.name;
          if (!name) continue;
          const rawArgs = toolCall.function?.arguments ?? toolCall.arguments ?? {};
          blocks.push({
            toolUse: {
              toolUseId: toolCall.id || toolCall.tool_call_id,
              name,
              input: typeof rawArgs === "string" ? this.safeParseJSON(rawArgs || "{}") : rawArgs,
            },
          } as ContentBlock);
        }
        if (blocks.length > 0) {
          messages.push({ role: "assistant", content: [...this.extractReasoningBlocks(msg), ...blocks] });
        }
        continue;
      }

      if (msg.role === "tool" || ((msg as any).tool_results && (msg as any).tool_results.length > 0)) {
        const results: ContentBlock[] = [];
        for (const toolResult of (msg as any).tool_results || []) {
          const toolUseId = toolResult?.tool_call_id || toolResult?.id;
          if (!toolUseId || seenToolResultIds.has(toolUseId)) continue;
          seenToolResultIds.add(toolUseId);
          const raw = toolResult.content ?? toolResult.result ?? "";
          const text = typeof raw === "string" ? raw : JSON.stringify(raw);
          results.push({
            toolResult: {
              toolUseId,
              content: [{ text: text || "(no output)" }],
              status: toolResult.is_error ? "error" : "success",
            },
          } as ContentBlock);
        }
        if (msg.role === "tool" && results.length === 0) {
          const toolUseId = (msg as any).tool_call_id;
          if (toolUseId && !seenToolResultIds.has(toolUseId)) {
            seenToolResultIds.add(toolUseId);
            results.push({
              toolResult: { toolUseId, content: [{ text: this.extractTextContent(msg.content) || "(no output)" }] },
            } as ContentBlock);
          }
        }
        if (results.length > 0) messages.push({ role: "user", content: results });
        continue;
      }

      let blocks = this.toConverseContentBlocks(msg.content);
      if (filesByMessage.has(idx)) {
        blocks = [...blocks, ...this.fileContentBlocks(filesByMessage.get(idx)!)];
      }
      if (blocks.length > 0) messages.push({ role: "user", content: blocks });
    }

    const alternated = this.ensureMessageAlternation(messages);
    let paired = this.sanitizeToolBlocks(alternated);
    // Converse needs a user turn first. Dropping a leading assistant turn orphans the tool
    // results that answered it, and Bedrock rejects the whole request for them ("Expected
    // toolResult blocks at messages.0.content"), so pair again after every drop. A transcript
    // that lost its opening turns (a bad truncation) otherwise fails on every message after it.
    for (let guard = 0; guard < paired.length + 1; guard++) {
      while (paired.length > 0 && paired[0].role !== "user") paired.shift();
      if (paired.length === 0 || !(paired[0].content || []).some((block: any) => block?.toolResult)) break;
      paired = this.sanitizeToolBlocks(paired);
    }
    return paired;
  }

  /** Merges consecutive same-role messages; Converse requires alternation. */
  private ensureMessageAlternation(messages: Message[]): Message[] {
    const result: Message[] = [];
    for (const msg of messages) {
      const last = result[result.length - 1];
      if (last && last.role === msg.role) {
        last.content = [...(last.content || []), ...(msg.content || [])];
      } else {
        result.push({ role: msg.role, content: [...(msg.content || [])] });
      }
    }
    return result;
  }

  /**
   * Keeps a `toolUse` only when the next user turn answers it, and a
   * `toolResult` only when the previous assistant turn asked for it. Converse
   * rejects either kind of orphan. Messages left empty are dropped.
   */
  private sanitizeToolBlocks(messages: Message[]): Message[] {
    const result: Message[] = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.role === "assistant") {
        const next = messages[i + 1];
        const answered = new Set<string>(
          next?.role === "user"
            ? (next.content || []).map((b: any) => b?.toolResult?.toolUseId).filter(Boolean)
            : [],
        );
        const content = (msg.content || []).filter((b: any) => !b?.toolUse || answered.has(b.toolUse.toolUseId));
        if (content.some((b: any) => !b?.reasoningContent)) result.push({ ...msg, content });
        continue;
      }
      const prev = result[result.length - 1];
      const asked = new Set<string>(
        prev?.role === "assistant"
          ? (prev.content || []).map((b: any) => b?.toolUse?.toolUseId).filter(Boolean)
          : [],
      );
      const content = (msg.content || []).filter((b: any) => !b?.toolResult || asked.has(b.toolResult.toolUseId));
      if (content.length > 0) result.push({ ...msg, content });
    }
    // Dropping an empty message can make two user turns adjacent again.
    return this.ensureMessageAlternation(result);
  }

  /** Removes reasoning blocks, which are only valid when the request enables thinking. */
  private stripReasoningBlocks(messages: Message[]): Message[] {
    return messages
      .map((msg) =>
        msg.role === "assistant"
          ? { ...msg, content: (msg.content || []).filter((b: any) => !b?.reasoningContent) }
          : msg,
      )
      .filter((msg) => (msg.content || []).length > 0);
  }

  /** Sends a request built from `messages`, with the recoveries a refused request allows. */
  private sendRequest<T>(messages: Message[], send: () => Promise<T>): Promise<T> {
    return sendWithThinkingRecovery(messages, () => this.sendWithMarkerFallback(send), {
      isBindingError: isThinkingBindingError,
      isThinking: (block) => !!block?.reasoningContent,
      isToolResult: (block) => !!block?.toolResult,
      onRetry: (omitted, error) => this.context.warn(
        `Amazon Bedrock refused replayed thinking blocks; retrying without the reasoning of ${omitted}`,
        { error: error?.message, modelId: this.modelId, conversationId: this.chatState?.id },
        "AWSBedrockService.sendRequest",
      ),
    });
  }

  /**
   * Rewrites tool blocks as text. Converse refuses `toolUse`/`toolResult`
   * blocks in a request that declares no tools, which is the case when tools
   * are switched off for a turn that follows tool use.
   */
  private flattenToolBlocks(messages: Message[]): Message[] {
    const flattened = messages.map((msg) => ({
      ...msg,
      content: (msg.content || []).map((b: any): ContentBlock => {
        if (b?.toolUse) {
          return { text: `[Called tool ${b.toolUse.name} with ${JSON.stringify(b.toolUse.input ?? {})}]` } as ContentBlock;
        }
        if (b?.toolResult) {
          const text = (b.toolResult.content || []).map((c: any) => c?.text ?? JSON.stringify(c?.json ?? "")).join("\n");
          return { text: `[Tool result: ${text}]` } as ContentBlock;
        }
        return b;
      }),
    }));
    return this.ensureMessageAlternation(flattened);
  }

  /** MacroToolDefinition[] as Converse tool specs, unique by name. */
  private convertTools(tools?: MacroToolDefinition[]): Tool[] {
    const seen = new Set<string>();
    const result: Tool[] = [];
    for (const tool of tools || []) {
      const name = tool?.type === "function" ? tool.function?.name : undefined;
      if (!name || seen.has(name)) continue;
      seen.add(name);
      result.push({
        toolSpec: {
          name,
          description: tool.function.description || name,
          inputSchema: { json: (tool.function.parameters || { type: "object", properties: {} }) as any },
        },
      } as Tool);
    }
    return sortByName(result, (tool: any) => tool.toolSpec.name);
  }

  // ---------------------------------------------------------------------------
  // Request building
  // ---------------------------------------------------------------------------

  /**
   * Sampling is opt-in on Bedrock: models differ widely (reasoning models and
   * recent Claude families reject temperature/top_p). A persona's defaults are
   * sent only when the registry marks the model as accepting them; a caller's
   * explicit value is sent unless the registry, or a known no-sampling Claude
   * family, says the model rejects it.
   */
  private resolveSampling(
    persona: IAIPersona,
    overrides: { temperature?: number; topP?: number },
    thinkingEnabled: boolean,
  ): { temperature?: number; topP?: number } {
    if (thinkingEnabled) return {};
    const declared = this.findModelConfig()?.sampling;
    const denyFamily = NO_SAMPLING_MODEL_PATTERNS.some((p) => this.modelId.includes(p));
    const pick = (flag: boolean | undefined, override?: number, personaValue?: number): number | undefined => {
      if (typeof override === "number") {
        return flag === false || (flag === undefined && denyFamily) ? undefined : override;
      }
      return flag === true && typeof personaValue === "number" ? personaValue : undefined;
    };
    const temperature = pick(declared?.temperature, overrides.temperature, persona.modelConfig?.temperature);
    const topP = pick(declared?.topP, overrides.topP, persona.modelConfig?.topP);
    return {
      ...(temperature !== undefined ? { temperature } : {}),
      ...(topP !== undefined ? { topP } : {}),
    };
  }

  /**
   * Extended thinking, for Anthropic models whose registry entry enables it.
   * Thinking is off for forced tool choices, which Claude does not combine with
   * thinking. Structured output is one, except on models that take the schema natively.
   */
  private resolveThinkingFields(
    persona: IAIPersona,
    maxTokens: number,
    forcedTool: boolean,
    providerConfig?: ReactorProviderConfig,
  ): Record<string, any> | undefined {
    if (providerConfig?.resolvedThinking) {
      if (forcedTool && providerConfig.resolvedThinking.thinking && providerConfig.resolvedThinking.thinking.type !== 'disabled') throw new Error('Thinking conflicts with forced tool selection');
      return providerConfig.resolvedThinking.thinking?.type === 'disabled' ? undefined : providerConfig.resolvedThinking;
    }
    if (!this.isAnthropicModel() || forcedTool || persona.modelConfig?.enableThinking === false) return undefined;
    const thinking = providerConfig?.modelThinking ?? resolveThinkingSupport(this.findModelConfig());
    if (providerConfig?.modelThinking?.supported === false) return undefined;
    if (thinking.mode === "adaptive") {
      return {
        thinking: { type: "adaptive", ...(thinking.display ? { display: thinking.display } : {}) },
        ...(thinking.effort ? { output_config: { effort: thinking.effort } } : {}),
      };
    }
    if (thinking.mode === "budget") {
      const requested = persona.modelConfig?.thinkingBudget || 10000;
      const budget = Math.max(1024, Math.min(requested, maxTokens - 1024));
      return { thinking: { type: "enabled", budget_tokens: budget } };
    }
    return undefined;
  }

  private buildConverseInput(
    messages: Message[],
    persona: IAIPersona,
    providerConfig?: ReactorProviderConfig,
  ): ConverseCommandInput {
    const augmented = toBedrockConverseParams(providerConfig, this.modelId);
    const toolsList = (this.chatState?.tools ?? persona.tools) as MacroToolDefinition[] | undefined;

    let tools: Tool[] = [];
    if (structuredOutputDisablesTools(providerConfig)) {
      tools = augmented.tool ? [augmented.tool as Tool] : [];
    } else if (!augmented.disableTools) {
      tools = [...this.convertTools(toolsList), ...(augmented.tool ? [augmented.tool as Tool] : [])];
    }

    const model = this.findModelConfig();
    const maxTokens =
      augmented.inferenceConfig.maxTokens ||
      persona.modelConfig?.maxTokens ||
      model?.maxOutputTokens ||
      (this.isAnthropicModel() ? DEFAULT_ANTHROPIC_MAX_TOKENS : DEFAULT_MAX_TOKENS);

    const forcedTool = !!augmented.toolChoice && !("auto" in (augmented.toolChoice as any));
    const thinkingFields = this.resolveThinkingFields(persona, maxTokens, forcedTool, providerConfig);

    // GPT gets no reasoning back: the stored blocks can be Claude's, from before a model switch.
    const replayReasoning = !!thinkingFields && !isBedrockGptModel(this.modelId);
    let outbound = replayReasoning ? messages : this.stripReasoningBlocks(messages);
    if (tools.length === 0) outbound = this.flattenToolBlocks(outbound);
    if (augmented.toolInstruction) {
      outbound = addToLatestQuestion(outbound, { text: augmented.toolInstruction }, (block) => !!block?.toolResult);
    }

    const inferenceConfig: InferenceConfiguration = {
      maxTokens,
      ...this.resolveSampling(persona, augmented.inferenceConfig, !!thinkingFields),
      ...(augmented.inferenceConfig.stopSequences ? { stopSequences: augmented.inferenceConfig.stopSequences } : {}),
    };

    // Compaction summaries are `system` turns, which the history conversion drops because Converse
    // takes the system prompt as a request field. Without this the model never saw a summary.
    const systemText = withCompactionSummaries(this.createSystemPrompt(persona).content, this.chatState?.history);
    const additional: Record<string, any> = { ...(thinkingFields || {}), ...(augmented.additionalModelRequestFields || {}), ...(providerConfig?.resolvedThinking || {}) };
    let outputConfig: OutputConfig | undefined;
    if (augmented.textFormat) {
      outputConfig = { textFormat: augmented.textFormat };
      // Converse builds Claude's `output_config` from this field, so effort goes here too rather
      // than in a second `output_config` among the additional fields.
      const { effort, ...rest } = additional.output_config ?? {};
      if (effort) outputConfig.effort = effort;
      if (Object.keys(rest).length) additional.output_config = rest;
      else delete additional.output_config;
    }

    const input: ConverseCommandInput = {
      modelId: this.modelId,
      messages: outbound,
      ...(systemText && `${systemText}`.trim() ? { system: [{ text: `${systemText}` }] } : {}),
      inferenceConfig,
      ...(tools.length > 0
        ? { toolConfig: { tools, ...(augmented.toolChoice ? { toolChoice: augmented.toolChoice as ToolChoice } : {}) } }
        : {}),
      ...(outputConfig ? { outputConfig } : {}),
      ...(Object.keys(additional).length > 0 ? { additionalModelRequestFields: additional } : {}),
    };
    this.markPromptCache(input, persona);
    validateFinalThinkingPayload('bedrock', input, this.modelId);
    return input;
  }

  /**
   * Adds the cache points. The static one ends the part of the system prompt that every
   * conversation shares. On Claude, tools come before it in the prompt, so it covers them too.
   */
  private markPromptCache(input: ConverseCommandInput, persona: IAIPersona): void {
    const caching = this.promptCaching;
    if (!caching || !this.marksPromptCache) return;
    const marker = bedrockMarker(caching.dialect === "bedrock-claude" ? caching.ttl : "5m");
    const { stable, session } = this.systemSections(persona);
    if (stable) {
      input.system = [{ text: stable }, marker, ...(session ? [{ text: session }] : [])];
    }
    const markTools = caching.dialect === "bedrock-system-tools" || (caching.dialect === "bedrock-claude" && !stable);
    if (markTools && input.toolConfig?.tools?.length) {
      input.toolConfig = { ...input.toolConfig, tools: [...input.toolConfig.tools, marker as Tool] };
    }
    if (caching.dialect !== "bedrock-claude") return;

    const head = [input.toolConfig?.tools, input.system];
    const headMarkers = head.flatMap((part: any) => part || []).filter((block: any) => block?.cachePoint).length;
    const messages = input.messages || [];
    const markers = this.planMessageMarkers(messages, head, headMarkers, {
      cacheable: (block) => !block?.reasoningContent && !(typeof block?.text === "string" && !block.text.trim()),
    });
    if (markers.length === 0) return;
    // The caller keeps `messages` for the next round of a tool loop, so only copies are marked.
    // Going backwards keeps the positions of the markers still to be placed.
    const marked = [...messages];
    for (const { message, block, ttl } of [...markers].reverse()) {
      const content = [...(marked[message].content || [])];
      content.splice(block + 1, 0, bedrockMarker(ttl) as ContentBlock);
      marked[message] = { ...marked[message], content };
    }
    input.messages = marked;
  }

  // ---------------------------------------------------------------------------
  // Responses
  // ---------------------------------------------------------------------------

  private readUsage(usage: any): TurnUsage {
    const input = usage?.inputTokens || 0;
    const cacheRead = usage?.cacheReadInputTokens || 0;
    const cacheWrite = usage?.cacheWriteInputTokens || 0;
    const promptTokens = input + cacheRead + cacheWrite;
    const completionTokens = usage?.outputTokens || 0;
    return {
      promptTokens,
      completionTokens,
      cacheHitTokens: cacheRead,
      cacheMissTokens: input + cacheWrite,
      cacheWriteTokens: cacheWrite,
      cacheLongWriteTokens: (usage?.cacheDetails || [])
        .filter((detail: any) => detail?.ttl === "1h")
        .reduce((sum: number, detail: any) => sum + (detail.inputTokens || 0), 0),
      contextTokens: promptTokens + completionTokens,
    };
  }

  private toolUseToToolCall(toolUse: ToolUseBlock): ToolCall {
    return {
      id: toolUse.toolUseId || new ObjectId().toHexString(),
      type: "function",
      function: { name: toolUse.name || "", arguments: JSON.stringify(toolUse.input ?? {}) },
    };
  }

  private async executeToolCall(toolUse: ToolUseBlock): Promise<{ text: string; isError: boolean }> {
    try {
      const result = await this.macroService.executeTool(
        toolUse.name as string,
        (toolUse.input ?? {}) as Record<string, unknown>,
        this.chatState,
      );
      return { text: typeof result === "string" ? result : JSON.stringify(result), isError: false };
    } catch (error: any) {
      this.context.error(`Tool execution failed: ${toolUse.name}`, { error, input: toolUse.input }, "AWSBedrockService.executeToolCall");
      return { text: `Error executing tool ${toolUse.name}: ${error?.message || String(error)}`, isError: true };
    }
  }

  private async sendEvent(sessionId: string | undefined, event: StreamingEvent, messageId?: string): Promise<void> {
    if (!sessionId || !this.streamingTransportManager) return;
    if (messageId) (event as any).messageId = messageId;
    await this.streamingTransportManager.sendEventToSession(sessionId, event as any);
  }

  private toolCallEvent(id: string, name: string, args: string, isComplete: boolean, result: any, sessionId: string): ToolCallStreamingEvent {
    return StreamingEventFactory.createToolCallEvent(id, name, args, isComplete, result, { sessionId, conversationId: sessionId });
  }

  private createStreamingEvent(type: StreamingEventType, data: any, sessionId?: string): StreamingEvent {
    return {
      type,
      timestamp: new Date(),
      sessionId: sessionId ?? "",
      conversationId: sessionId ?? "",
      messageId: "",
      data,
    } as StreamingEvent;
  }

  /**
   * Agentic tool loop for non-streaming turns: call Converse, run the tools it
   * asks for, feed the results back, until it answers without tools or the
   * conversation's tool budget runs out.
   */
  private async runToolLoop(
    messages: Message[],
    persona: IAIPersona,
    sessionId?: string,
    messageId?: string,
    providerConfig?: ReactorProviderConfig,
  ): Promise<{
    content: string;
    finishReason: string;
    toolCalls: ToolCall[];
    toolResults: any[];
    reasoning?: string;
    iterations: number;
    maxToolIterations: number;
    usage: TurnUsage;
  }> {
    const usage: TurnUsage = { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, cacheWriteTokens: 0, cacheLongWriteTokens: 0, contextTokens: 0 };
    // Only calls that actually ran: not the structured-output schema tool, and
    // not a call in a final response that stopped for another reason.
    const allToolCalls: ToolCall[] = [];
    const allToolResults: any[] = [];
    const structuredToolName = toBedrockConverseParams(providerConfig, this.modelId).structuredToolName;
    const maxToolIterations = resolveMaxToolIterations(
      (this.chatState as any)?.maxToolIterations ?? (this.chatStateModel as any)?.maxToolIterations,
    );
    let reasoning = "";
    let iterations = 0;

    for (let iteration = 0; iteration < maxToolIterations; iteration++) {
      iterations = iteration + 1;
      const response: ConverseCommandOutput = await this.sendRequest(messages, async () =>
        this.bedrockClient.send(new ConverseCommand(this.buildConverseInput(messages, persona, providerConfig))),
      );

      const turn = this.readUsage(response.usage);
      usage.promptTokens += turn.promptTokens;
      usage.completionTokens += turn.completionTokens;
      usage.cacheHitTokens += turn.cacheHitTokens;
      usage.cacheMissTokens += turn.cacheMissTokens;
      usage.cacheWriteTokens += turn.cacheWriteTokens;
      usage.cacheLongWriteTokens += turn.cacheLongWriteTokens;
      // Each round re-sends the whole history, so the last request is the conversation's size.
      usage.contextTokens = turn.contextTokens;
      this.recordPromptCache(turn);

      const content = response.output?.message?.content || [];
      for (const b of content) {
        const r = b.reasoningContent?.reasoningText?.text;
        if (r) reasoning += r;
      }
      // Nova writes its reasoning inline as <thinking> tags; keep it out of the answer.
      // The assistant turn below is replayed to the model unchanged.
      const split = BedrockTextSplitter.split(
        content.map((b) => b.text || "").join(""),
        writesInlineThinkingTags(this.modelId),
      );
      const text = split.text;
      reasoning += split.reasoning;
      const toolUses = content.map((b) => b.toolUse).filter((t): t is ToolUseBlock => !!t?.name);
      messages.push({ role: "assistant", content });

      if (structuredToolName) {
        const structured = toolUses.find((t) => t.name === structuredToolName);
        if (structured) {
          return {
            content: JSON.stringify(structured.input ?? {}),
            finishReason: "end_turn",
            toolCalls: allToolCalls,
            toolResults: allToolResults,
            reasoning: reasoning || undefined,
            iterations,
            maxToolIterations,
            usage,
          };
        }
      }

      if (response.stopReason !== "tool_use" || toolUses.length === 0) {
        return {
          content: this.withOutputLimitNote(text, response.stopReason),
          finishReason: response.stopReason || "end_turn",
          toolCalls: allToolCalls,
          toolResults: allToolResults,
          reasoning: reasoning || undefined,
          iterations,
          maxToolIterations,
          usage,
        };
      }

      allToolCalls.push(...toolUses.map((t) => this.toolUseToToolCall(t)));
      const results: ContentBlock[] = [];
      for (const toolUse of toolUses) {
        const id = toolUse.toolUseId as string;
        const args = JSON.stringify(toolUse.input ?? {});
        this.context.log(`Executing tool: ${toolUse.name}`, { toolId: id }, "AWSBedrockService.runToolLoop");
        if (this.streamingMode === StreamingMode.SSE && sessionId) {
          await this.sendEvent(sessionId, this.toolCallEvent(id, toolUse.name as string, args, false, undefined, sessionId), messageId);
        }
        const result = await this.executeToolCall(toolUse);
        results.push({
          toolResult: { toolUseId: id, content: [{ text: result.text || "(no output)" }], status: result.isError ? "error" : "success" },
        } as ContentBlock);
        allToolResults.push({ tool_call_id: id, name: toolUse.name, content: result.text, is_error: result.isError });
        if (this.streamingMode === StreamingMode.SSE && sessionId) {
          await this.sendEvent(sessionId, this.toolCallEvent(id, toolUse.name as string, args, true, result.text, sessionId), messageId);
        }
      }
      messages.push({ role: "user", content: results });
    }

    this.context.warn(
      `Tool loop exceeded ${maxToolIterations} iterations`,
      { maxToolIterations, iterations, provider: "bedrock" },
      "AWSBedrockService.runToolLoop",
    );
    return {
      content: `I've reached the maximum number of tool iterations (${maxToolIterations}). Here's what I have so far based on the tools I've used.`,
      finishReason: TOOL_LOOP_TRUNCATED_FINISH_REASON,
      toolCalls: allToolCalls,
      toolResults: allToolResults,
      reasoning: reasoning || undefined,
      iterations,
      maxToolIterations,
      usage,
    };
  }

  /**
   * SSE turn: streams text, reasoning and tool calls to the session. Tools are
   * NOT executed here; the client runs them and continues with role "tool".
   * An assistant turn that calls tools is persisted before the completion
   * event, so tool results the client saves cannot land before it.
   */
  private async handleStreamingRequest(args: {
    sessionId: string;
    message: any;
    persona: IAIPersona;
    history: ReactorConversationHistory;
    messageId?: string;
    providerConfig?: ReactorProviderConfig;
    /** A continuation after client-run tools: the results are in the history, there is no new message. */
    continuation?: boolean;
  }): Promise<{ content: string; finishReason: string; toolCalls: ToolCall[]; reasoning?: string; thinkingBlocks: any[]; usage: TurnUsage & { totalTokens: number } }> {
    const { sessionId, message, persona, history, messageId, providerConfig, continuation } = args;
    const structuredToolName = toBedrockConverseParams(providerConfig, this.modelId).structuredToolName;

    // getAIResponse already appended this turn to the history; add it only if
    // the converted history does not end with a user turn. A continuation ends
    // with the tool results; should they have been dropped as orphans, a short
    // nudge keeps the request valid (Converse needs a closing user turn).
    const messages = this.convertHistoryToConverseFormat(history);
    if (messages[messages.length - 1]?.role !== "user") {
      const blocks = continuation ? [] : this.toConverseContentBlocks(message);
      messages.push({
        role: "user",
        content: blocks.length > 0 ? blocks : [{ text: continuation ? "Continue." : "(empty message)" } as ContentBlock],
      });
    }

    const response = await this.sendRequest(messages, async () => {
      const input: ConverseStreamCommandInput = this.buildConverseInput(messages, persona, providerConfig);
      return this.bedrockClient.send(new ConverseStreamCommand(input));
    });
    if (!response.stream) throw new AIProviderError("Amazon Bedrock returned no stream");

    let text = "";
    let reasoning = "";
    let finishReason = "end_turn";
    let usage: TurnUsage = { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, cacheWriteTokens: 0, cacheLongWriteTokens: 0, contextTokens: 0 };
    const toolCalls: ToolCall[] = [];
    const thinkingBlocks: any[] = [];
    const blocks = new Map<number, { kind: "text" | "tool" | "reasoning"; id?: string; name?: string; json: string; reasoning: string; signature?: string; redacted?: string }>();
    const blockAt = (index: number) => {
      let block = blocks.get(index);
      if (!block) {
        block = { kind: "text", json: "", reasoning: "" };
        blocks.set(index, block);
      }
      return block;
    };

    // Answer text goes through the splitter: Nova's inline <thinking> text is
    // streamed as reasoning, and leading blank lines are dropped.
    const splitter = new BedrockTextSplitter(writesInlineThinkingTags(this.modelId));
    const emitText = async (part: { text: string; reasoning: string }) => {
      if (part.reasoning) {
        reasoning += part.reasoning;
        await this.sendEvent(
          sessionId,
          StreamingEventFactory.createReasoningEvent(part.reasoning, reasoning.length, { sessionId, conversationId: sessionId }) as ReasoningStreamingEvent,
          messageId,
        );
      }
      if (part.text) {
        text += part.text;
        await this.sendEvent(
          sessionId,
          StreamingEventFactory.createTokenEvent(part.text, text.length, { sessionId, conversationId: sessionId }) as TokenStreamingEvent,
          messageId,
        );
      }
    };

    for await (const event of response.stream) {
      if (event.contentBlockStart) {
        const index = event.contentBlockStart.contentBlockIndex ?? 0;
        const toolUse = event.contentBlockStart.start?.toolUse;
        if (toolUse) {
          // No event yet: the client treats a tool_call event as a call to run,
          // so it is sent once, with its arguments, when the stream ends.
          blocks.set(index, { kind: "tool", id: toolUse.toolUseId, name: toolUse.name, json: "", reasoning: "" });
        }
      } else if (event.contentBlockDelta) {
        const index = event.contentBlockDelta.contentBlockIndex ?? 0;
        const delta = event.contentBlockDelta.delta;
        const block = blockAt(index);
        if (delta?.text) {
          await emitText(splitter.push(delta.text));
        } else if (delta?.toolUse) {
          block.json += delta.toolUse.input || "";
        } else if (delta?.reasoningContent) {
          block.kind = "reasoning";
          const r = delta.reasoningContent;
          if (r.text) {
            block.reasoning += r.text;
            reasoning += r.text;
            await this.sendEvent(
              sessionId,
              StreamingEventFactory.createReasoningEvent(r.text, reasoning.length, { sessionId, conversationId: sessionId }) as ReasoningStreamingEvent,
              messageId,
            );
          }
          if (r.signature) block.signature = (block.signature || "") + r.signature;
          if (r.redactedContent) block.redacted = Buffer.from(r.redactedContent).toString("base64");
        }
      } else if (event.contentBlockStop) {
        const index = event.contentBlockStop.contentBlockIndex ?? 0;
        const block = blocks.get(index);
        if (block?.kind === "reasoning") {
          // GPT's encrypted reasoning is not kept: it is never sent back (see buildConverseInput),
          // and after a switch to Claude it would be replayed to a model that cannot read it.
          const replayable = !isBedrockGptModel(this.modelId);
          if (replayable && block.signature) thinkingBlocks.push({ type: "thinking", thinking: block.reasoning, signature: block.signature });
          else if (replayable && block.redacted) thinkingBlocks.push({ type: "redacted_thinking", data: block.redacted });
        } else if (block?.kind === "tool" && block.id && block.name) {
          const argsJson = block.json.trim() ? block.json : "{}";
          if (structuredToolName && block.name === structuredToolName) {
            // The forced schema tool's input is the structured answer, not a call.
            text += argsJson;
          } else {
            toolCalls.push({ id: block.id, type: "function", function: { name: block.name, arguments: argsJson } });
          }
        }
        blocks.delete(index);
      } else if (event.messageStop) {
        finishReason = event.messageStop.stopReason || finishReason;
      } else if (event.metadata?.usage) {
        usage = this.readUsage(event.metadata.usage);
        this.recordPromptCache(usage);
      } else {
        const failure =
          event.internalServerException ||
          event.modelStreamErrorException ||
          event.validationException ||
          event.throttlingException ||
          event.serviceUnavailableException;
        if (failure) throw failure;
      }
    }

    await emitText(splitter.flush());
    if (finishReason === "max_tokens" && toolCalls.length === 0) {
      const note = this.withOutputLimitNote(text, finishReason).slice(text.length);
      if (note) await emitText({ text: note, reasoning: "" });
    }

    // The turn is NOT saved here. ReactorConversationService saves the returned
    // completion (tool calls, reasoning, thinking blocks) into the message store,
    // as it does for OpenAIService. Writing it here went to the retired embedded
    // `history` array, which the message store strips: the turn was lost, every
    // tool result became an orphan, and the model never saw what its tools found.
    //
    // Tool calls go to the client as OpenAIService sends them: one tool_call
    // event per call, with its full arguments, `isComplete: false` (not run
    // yet: the client prompts or runs it by approval mode). A start event with
    // empty arguments showed as a blank call, and a second `isComplete: true`
    // event marked it "completed" (true means the server already ran it). In
    // AUTO mode the conversation service runs the tools, so no tool_call events
    // are sent and the completion event waits for those runs.
    const autoMode = this.chatState?.toolApprovalMode === ToolApprovalMode.AUTO;
    if (!autoMode) {
      for (const call of toolCalls) {
        await this.sendEvent(
          sessionId,
          this.toolCallEvent(call.id, call.function.name, call.function.arguments, false, undefined, sessionId),
          messageId,
        );
      }
    }
    if (!(autoMode && toolCalls.length > 0)) {
      const completion = StreamingEventFactory.createCompletionEvent(text, finishReason, reasoning || undefined, {
        sessionId,
        conversationId: sessionId,
      }) as CompletionStreamingEvent;
      (completion.data as any).responseLanguage = this.responseLanguageState?.responseLanguage;
      await this.sendEvent(sessionId, completion, messageId);
    }

    return {
      content: text,
      finishReason,
      toolCalls,
      reasoning: reasoning || undefined,
      thinkingBlocks,
      usage: { ...usage, totalTokens: usage.promptTokens + usage.completionTokens },
    };
  }

  /**
   * Appends a short note when the model stopped at its output limit, so a
   * truncated (or empty) answer is not mistaken for a finished one. The limit
   * is the persona's maxTokens, else the registry's maxOutputTokens for the model.
   */
  private withOutputLimitNote(text: string, stopReason?: string): string {
    if (stopReason !== "max_tokens") return text;
    const note = "[The model reached its output limit before finishing. Ask it to continue, or raise maxOutputTokens for this model.]";
    return text.trim() ? `${text}\n\n${note}` : note;
  }

  private toCompletionUsage(usage: TurnUsage): AIChatCompletionUsage {
    return {
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.promptTokens + usage.completionTokens,
      cacheHitTokens: usage.cacheHitTokens,
      cacheMissTokens: usage.cacheMissTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      ...(usage.cacheLongWriteTokens > 0 ? { cacheLongWriteTokens: usage.cacheLongWriteTokens } : {}),
      ...(usage.contextTokens > 0 ? { contextTokens: usage.contextTokens } : {}),
    };
  }

  private buildCompletion(
    content: string,
    finishReason: string,
    toolCalls: any[],
    usage?: AIChatCompletionUsage,
    reasoning?: string,
    thinkingBlocks?: any[],
  ): AIChatCompletion {
    const completion: AIChatCompletion = {
      id: new ObjectId(),
      object: "chat.completion",
      choices: [{ index: 0, message: { content, role: "assistant", tool_calls: toolCalls }, finish_reason: finishReason }],
      created: new Date(),
    };
    if (usage) completion.usage = usage;
    if (reasoning) {
      (completion.choices[0].message as any).thinking = reasoning;
      // ReactorConversationService saves `reasoning` as the turn's thinking.
      (completion as any).reasoning = reasoning;
    }
    if (thinkingBlocks && thinkingBlocks.length > 0) {
      // Saved with the turn so signed reasoning can be replayed on tool turns.
      (completion.choices[0].message as any).thinking_blocks = thinkingBlocks;
    }
    return completion;
  }

  /**
   * The completion of a server-side tool loop.
   *
   * Every tool call the loop made has ALREADY been executed, so none is
   * reported as `tool_calls`: callers treat those as pending and would run
   * them a second time (a client replayed a whole loop's shell commands that
   * way). The executed calls are kept as a record under `executed_tool_calls`
   * on the message, which nothing dispatches. Also marks a loop that ran out of
   * its tool budget (see AnthropicService).
   */
  private buildToolLoopCompletion(result: Awaited<ReturnType<AWSBedrockService["runToolLoop"]>>): AIChatCompletion {
    const completion = this.buildCompletion(
      result.content,
      result.finishReason,
      [],
      this.toCompletionUsage(result.usage),
      result.reasoning,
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

  private async getAIResponse(
    message: any,
    role: "user" | "assistant" | "tool" | "system" = "user",
    messageId?: string,
    providerConfig?: ReactorProviderConfig,
  ): Promise<AIChatCompletion> {
    const persona: IAIPersona = this.chatState.persona;
    if (!persona) {
      throw new AIProviderError(`No persona available in chat state for personaId ${this.chatState.personaId}`);
    }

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
          continuation: true,
        });
        return this.buildCompletion(
          streamed.content,
          streamed.finishReason,
          streamed.toolCalls,
          this.toCompletionUsage(streamed.usage),
          streamed.reasoning,
          streamed.thinkingBlocks,
        );
      }
      // Non-streaming callers (workflows, summaries) have no client to run
      // tools, so the loop runs them here.
      const messages = this.convertHistoryToConverseFormat(this.chatState.history);
      const result = await this.runToolLoop(messages, persona, this.chatState.id, messageId, providerConfig);
      return this.buildToolLoopCompletion(result);
    }

    if (role === "user") {
      // A retry of this turn (see chat) must not add the message a second time. Match the
      // turn by identity, not by its text: an earlier saved turn with the same text (a send
      // that failed and was sent again) is a real message, and leaving this one out sends a
      // transcript the next turn does not repeat. Claude's thinking blocks are bound to the
      // messages before them, so Bedrock then refuses the next turn.
      const history = this.chatState.history;
      const pending = this.pendingUserTurn;
      if (!(pending && history[history.length - 1] === pending && pending.content === message)) {
        const turn = {
          id: new ObjectId(),
          role: "user",
          content: message,
          timestamp: new Date(),
          tool_results: [],
        } as ReactorConversationHistoryItem;
        history.push(turn);
        this.pendingUserTurn = turn;
      }

      if (this.streamingMode === StreamingMode.SSE) {
        const streamed = await this.handleStreamingRequest({
          sessionId: this.chatState.id,
          message,
          persona,
          history: this.chatState.history,
          messageId,
          providerConfig,
        });
        return this.buildCompletion(
          streamed.content,
          streamed.finishReason,
          streamed.toolCalls,
          this.toCompletionUsage(streamed.usage),
          streamed.reasoning,
          streamed.thinkingBlocks,
        );
      }

      const messages = this.convertHistoryToConverseFormat(this.chatState.history);
      const result = await this.runToolLoop(messages, persona, this.chatState.id, messageId, providerConfig);
      return this.buildToolLoopCompletion(result);
    }

    this.chatState.history.push({
      id: new ObjectId(),
      role,
      content: message,
      timestamp: new Date(),
      tool_results: [],
    } as ReactorConversationHistoryItem);
    return this.buildCompletion("", "stop", []);
  }

  async chat(params: AIChatParams & { persistState?: boolean }): Promise<AIChatCompletion> {
    const {
      personaId,
      chatSessionId,
      message,
      role = "user",
      persistState = true,
      streamingMode = StreamingMode.NONE,
      providerConfig,
    } = params as AIChatParams & { persistState?: boolean; providerConfig?: ReactorProviderConfig };

    let lastError: any;
    let maxRetries = 2;
    this.streamingMode = streamingMode;
    this.pendingUserTurn = undefined;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        if (!this.bedrockClient || (chatSessionId && this.chatState?.id !== chatSessionId)) {
          const persona = await this.personaProvider.getPersona(personaId);
          if (!persona) throw new AIProviderError(`Persona ${personaId} not found`);
          await this.initialize(chatSessionId, persona);
        }

        const messageId = new ObjectId();
        const response = await this.getAIResponse(message, role, messageId.toString(), providerConfig);

        if (response.choices?.length && !(response as any).__persisted) {
          this.chatState.history.push({
            id: messageId,
            timestamp: new Date(),
            tool_calls: response.choices[0].message.tool_calls ?? [],
            tool_results: [],
            role: "assistant",
            content: response.choices[0].message.content,
          } as ReactorConversationHistoryItem);
        }

        if (persistState && !(response as any).__persisted) {
          await this.persistChatState();
        }
        return response;
      } catch (error: any) {
        lastError = error;
        if (attempt === 1) maxRetries = this.getMaxRetries(error);
        if (attempt < maxRetries && this.isRetryableError(error)) {
          const backoffDelay = this.getBackoffDelay(attempt);
          const reason = this.getRetryReason(error);
          this.context.warn(
            `${reason} — retry ${attempt}/${maxRetries} in ${backoffDelay}ms (${error?.message})`,
            { error, attempt, maxRetries, backoffDelay },
            "AWSBedrockService.chat",
          );
          if (this.streamingMode === StreamingMode.SSE && chatSessionId) {
            const retryEvent = this.createStreamingEvent(
              StreamingEventType.RETRY,
              { attempt, maxAttempts: maxRetries, retryAfterMs: backoffDelay, reason },
              chatSessionId,
            ) as RetryStreamingEvent;
            await this.sendEvent(chatSessionId, retryEvent).catch((err) =>
              this.context.warn(`Failed to send retry SSE event: ${err?.message}`, { err }, "AWSBedrockService.chat"),
            );
          }
          await new Promise((resolve) => setTimeout(resolve, backoffDelay));
          continue;
        }
        break;
      }
    }

    // Surfaced to the conversation service, which reports it to the client.
    const errorMessage =
      lastError instanceof AIProviderError
        ? lastError.message
        : describeBedrockError(lastError, this.connectionSettings, this.modelId);
    this.context.error(`Error in chat: ${errorMessage}`, { error: lastError }, "AWSBedrockService.chat");
    // An expired SSO session is fixed by signing in again, which the chat can offer when it
    // knows the provider: the conversation service passes `signIn` on to the client.
    const signIn = isAwsCredentialError(lastError)
      ? awsSsoSignInHint(this.providerId, this.connectionSettings?.profile)
      : undefined;
    throw new AIProviderError(errorMessage, signIn ? { signIn } : {});
  }

  // ---------------------------------------------------------------------------
  // Retries
  // ---------------------------------------------------------------------------

  private static RETRYABLE_ERROR_NAMES = new Set([
    "ThrottlingException",
    "ServiceUnavailableException",
    "InternalServerException",
    "ModelTimeoutException",
    "ModelNotReadyException",
    "ModelStreamErrorException",
  ]);

  private isRetryableError(error: any): boolean {
    if (!error || isAwsCredentialError(error)) return false;
    if (AWSBedrockService.RETRYABLE_ERROR_NAMES.has(error.name)) return true;
    const status = error.$metadata?.httpStatusCode ?? error.status;
    if ([429, 500, 502, 503, 504].includes(status)) return true;
    const text = `${error.message ?? ""} ${error.code ?? ""}`.toLowerCase();
    return ["throttl", "rate limit", "timeout", "timed out", "econnreset", "socket hang up", "service unavailable"].some((p) =>
      text.includes(p),
    );
  }

  private getMaxRetries(error: any): number {
    return error?.name === "ThrottlingException" || error?.$metadata?.httpStatusCode === 429 ? 5 : 2;
  }

  private getBackoffDelay(attempt: number): number {
    const base = Math.min(Math.pow(2, attempt) * 1000, 60_000);
    const jitter = base * 0.25 * (Math.random() * 2 - 1);
    return Math.max(1000, Math.round(base + jitter));
  }

  private getRetryReason(error: any): string {
    if (error?.name === "ThrottlingException" || error?.$metadata?.httpStatusCode === 429) return "Rate limited by provider";
    if (error?.name === "ServiceUnavailableException" || error?.name === "ModelNotReadyException") return "Provider overloaded";
    if (error?.name === "ModelTimeoutException" || /timeout|timed out/i.test(error?.message ?? "")) return "Request timed out";
    if ((error?.$metadata?.httpStatusCode ?? 0) >= 500) return "Provider server error";
    return "Transient error";
  }

  // chatAudio and speech2Text are inherited from AIProviderBase, which
  // delegates to the SpeechService.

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

  setProviderService(providerService: IReactorProviderService) {
    this.providerService = providerService;
  }

  toString(includeVersion?: boolean): string {
    return `AWSBedrockService${includeVersion ? "@1.0.0" : ""}`;
  }

  description = "Amazon Bedrock models through the Converse API";
  tags = ["ai", "aws", "bedrock"];
  nameSpace = "reactor";
  name = "AWSBedrockService";
  version = "1.0.0";
}

export default AWSBedrockService;
