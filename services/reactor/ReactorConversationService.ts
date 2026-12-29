import { isProviderReplayUnsafe } from './providers/providerReplaySafety';
import {
  acquireThinkingTurn,
  thinkingLockDescriptor,
  releaseThinkingTurn,
  releaseLeakedThinkingTurn,
  healOrphanedThinkingTurn,
  isThinkingTurnLockError,
  CONVERSATION_LOCKED_ORPHANED,
  sweepOrphanedThinkingTurns,
} from './thinkingTurnLock';
import { thinkingExecutionScope } from './thinkingAccess';
import { buildThinkingSnapshot, applyThinkingSnapshot, resumeThinkingSnapshot, type ThinkingSnapshot } from './thinkingSnapshot';
import { preferenceFor } from './thinking';
import { thinkingModel } from './thinkingPreferences';
import { resolvePromptCaching, type ResolvedPromptCaching } from './promptCache';
import { resetPromptCacheUpdate, savePromptCacheUpdate, type PromptCacheState } from './promptCacheMarkers';
import { nextResponseLanguage, LanguagePreference, persistResponseLanguage } from './language/responseLanguage';
import Reactory from "@reactorynet/reactory-core";
import { service } from "@reactory/server-core/application/decorators/service";
import AnthropicService from "./providers/AnthropicService";
import OllamaAIService from "./providers/OllamaAIService";
// Type only: the service (and the AWS SDK it loads) comes in through dependency injection.
import type AWSBedrockService from "./providers/AWSBedrockService";
import {
  IOpenAIService,
  IReactorProviderService,
  IAIPersona,
  ReactorInitChatResponse,
  ReactorInitiateSSEResponse,
  ReactorChatState,
  IReactorConversationsService,
  UpdateChatDataInput,
  IModelContextLengthResolution,
} from "../../types/service.types";
import ReactorConversationModel, {
  ReactorConversationDocument,
  TReactorConversationDocument,
} from "@reactory/server-modules/reactory-reactor/models/ReactorChatState";
import AIPersonaProvider from "./AIPersonaProvider";
import { toRequestPersona, withResolvedCredentials } from "./requestPersona";
import { isProviderAccessError } from "./providerAccess";
import ToolResultProcessor from "../../ai/macro/runtime/ToolResultProcessor";
import {
  filterMacrosForPolicy,
  filterToolsForPolicy,
  toolPolicyFromContext,
} from "./sessionToolPolicy";
import {
  getRuntimeEnvironment,
  isToolEnvironmentAllowed,
  resolveEffectiveToolEnvironment,
} from "../../ai/tool-environment";
import {
  buildCompactionTranscript,
  COMPACTION_SUMMARY_MARKER,
  compactionTranscriptCharBudget,
  isCompactionSummary,
  planHistoryReduction,
} from "./compaction";
import { ReactorProviderConfig } from "../../types/model.types";
import { parseStructuredContent } from "./providers/providerConfigTranslators";
import ReactorMessageProcessingService from "./ReactorMessageProcessingService";
import nodePath from "path";
import fs from "fs";
import GoogleAIService from "./providers/GoogleAIService";
import { v4 } from "uuid";
import { ObjectId } from "mongodb";
import safeUrl from "@reactory/server-core/utils/url/safeUrl";
import { sseUriRoot } from "./streaming/sseOrigin";
import resolveImageUrls from "@reactory/server-modules/reactory-reactor/utils/resolveImageUrls";
import ReactorMacroService from "./providers/ReactorMacroService";
import DocumentChunkingService from "./DocumentChunkingService";
import ReactorConversationMessageService from "./ReactorConversationMessageService";
import {
  IUsageAttribution,
} from "./ReactorConversationMessageService";
import {
  resolveModelPricing,
  calculateCostUsdCents,
  extractUsage,
} from "./usagePricing";
import { ReactorConversationHistoryItem } from "@reactory/server-modules/reactory-reactor/models/ReactorChatState";
import ReactoryFile, {
  ReactoryFileDocument,
} from "@reactory/server-modules/reactory-core/models/CoreFile";
import TaskModel from "@reactory/server-modules/reactory-core/models/Task";
import { AwaitingClientToolStreamingEvent, CompletionStreamingEvent, ToolCallStreamingEvent, ToolIterationLimitStreamingEvent, InterruptedStreamingEvent, PromptMergeStrategy, StreamingEventType, StreamingMode } from "./types/streaming.types";
import Helpers from "@reactory/server-core/authentication/strategies/helpers";
import { StreamingSessionManager } from "./StreamingSessionManager";
import { StreamingTransportManager } from "./StreamingTransportManager";
import { StreamingEventFactory } from "./streaming/StreamingEventFactory";
import { ChatSessionResourceManager } from "./ChatSessionResourceManager";
import { loadSessionMcpConfig } from "../../ai/macro/mcp/session-config";
import {
  getToolScope,
  inheritToolScopes,
  isHeadlessTurn,
  resolveToolApprovalMode,
  serverOnly,
  toolNameOf,
} from "../../ai/orchestration/toolScope";
import {
  createAutoToolBatch,
  describeAbandonedToolCalls,
  describeAutoToolBatch,
} from "../../ai/orchestration/toolBatchReport";
import { TurnInterruptLedger, IInterruptVerdict } from "../../ai/orchestration/turnInterrupt";
import { applyChangedKeys, buildVarsUpdate, snapshotVars } from "./sessionVars";
import { resolvePromptDirectives } from "../../ai/persona/loader/system-prompt";
import {
  readToolLoopTruncation,
  resolveMaxToolIterations,
  toolLoopTruncationFields,
} from "./toolIterations";
/**
 * Enhanced error response interface with correlation tracking
 */
interface ReactorErrorResponse {
  __typename: "ReactorErrorResponse";
  code: string;
  message: string;
  details?: any;
  timestamp: Date;
  recoverable: boolean;
  suggestion?: string;
  correlationId: string;
  operation?: string;
  userId?: string;
  conversationId?: string;
  retryAfter?: number; // For rate limiting errors
  errorCategory:
    | "VALIDATION"
    | "PERMISSION"
    | "RESOURCE_NOT_FOUND"
    | "EXTERNAL_SERVICE"
    | "INTERNAL"
    | "RATE_LIMIT"
    | "TIMEOUT";
}

/**
 * Error classification enum for better error handling
 */
enum ErrorCategory {
  VALIDATION = "VALIDATION", // Input validation errors
  PERMISSION = "PERMISSION", // Authorization/permission errors
  RESOURCE_NOT_FOUND = "RESOURCE_NOT_FOUND", // Resource not found errors
  EXTERNAL_SERVICE = "EXTERNAL_SERVICE", // External API/service errors
  INTERNAL = "INTERNAL", // Internal service errors
  RATE_LIMIT = "RATE_LIMIT", // Rate limiting errors
  TIMEOUT = "TIMEOUT", // Timeout errors
}

/**
 * Error codes for consistent error identification
 */
enum ReactorErrorCode {
  // Validation errors
  INVALID_INPUT = "INVALID_INPUT",
  MISSING_REQUIRED_FIELD = "MISSING_REQUIRED_FIELD",
  INVALID_FORMAT = "INVALID_FORMAT",

  // Permission errors
  UNAUTHORIZED = "UNAUTHORIZED",
  FORBIDDEN = "FORBIDDEN",
  INSUFFICIENT_PERMISSIONS = "INSUFFICIENT_PERMISSIONS",

  // Resource errors
  CONVERSATION_NOT_FOUND = "CONVERSATION_NOT_FOUND",
  /**
   * The conversation already has a turn in flight.
   *
   * Distinct from `CONVERSATION_UPDATE_ERROR` on purpose: this is not a failure, it is a refusal to
   * interleave. Overlapping turns append to the same transcript, which is how an assistant message
   * ends up inside an earlier turn's tool batch — a transcript no provider will accept.
   */
  CONVERSATION_PROCESSING = "CONVERSATION_PROCESSING",
  /**
   * The conversation is still locked by a turn whose worker is provably gone (its
   * pid no longer exists on this host), and the lock could not be cleared inline.
   *
   * Distinct from `CONVERSATION_PROCESSING` on purpose: there is no turn to wait for,
   * so "wait for the active turn to finish" is never true. See the 2026-12-28
   * incident — a worker killed mid-turn left a conversation that refused every send
   * and every settings edit.
   */
  CONVERSATION_LOCKED_ORPHANED = "CONVERSATION_LOCKED_ORPHANED",
  PERSONA_NOT_FOUND = "PERSONA_NOT_FOUND",
  USER_NOT_FOUND = "USER_NOT_FOUND",
  MACRO_NOT_FOUND = "MACRO_NOT_FOUND",

  // External service errors
  AI_PROVIDER_ERROR = "AI_PROVIDER_ERROR",
  AI_PROVIDER_TIMEOUT = "AI_PROVIDER_TIMEOUT",
  AI_PROVIDER_RATE_LIMIT = "AI_PROVIDER_RATE_LIMIT",

  // Budget enforcement
  BUDGET_EXCEEDED = "BUDGET_EXCEEDED",

  // Internal errors
  DATABASE_ERROR = "DATABASE_ERROR",
  TOKEN_CALCULATION_ERROR = "TOKEN_CALCULATION_ERROR",
  CONVERSATION_UPDATE_ERROR = "CONVERSATION_UPDATE_ERROR",

  // Message processing errors
  MESSAGE_ERROR = "MESSAGE_ERROR",
  MACRO_ERROR = "MACRO_ERROR",
  IMAGE_ERROR = "IMAGE_ERROR",
  FILE_ERROR = "FILE_ERROR",

  // System errors
  INTERNAL_ERROR = "INTERNAL_ERROR",
  CONFIGURATION_ERROR = "CONFIGURATION_ERROR",
}
import OpenAI from "openai";
import {
  ChatState,
  MacroComponentDefinition,
  MacroToolDefinition,
  ToolApprovalMode,
} from "@reactory/server-modules/reactory-reactor/ai/openai/types/chat";
import { session } from "passport";



/**
 * ReactorConversationService - Core AI Conversation Management Service
 *
 * This service orchestrates AI-powered conversations in the Reactory platform, providing
 * comprehensive conversation lifecycle management, multi-provider AI integration, and
 * advanced features like token management, tool execution, and error recovery.
 *
 * Key Features:
 * - Multi-provider AI support (OpenAI, xAI, Google AI)
 * - Atomic token counting and conversation truncation
 * - Race condition prevention through MongoDB aggregation pipelines
 * - Comprehensive error handling with correlation tracking
 * - Tool and macro execution with parallel/sequential modes
 * - File attachment and image processing capabilities
 *
 * @service reactor.ReactorConversationService@1.0.0
 * @author Reactory Development Team
 * @version 1.0.0
 * @since 2024
 */

/**
 * Options controlling how much of a conversation's history is read.
 * Mirrors the ReactorConversationLoadOptions GraphQL input.
 */
export interface IReactorConversationLoadOptions {
  showAllFiles?: boolean;
  /** Maximum history items to return. Defaults to HISTORY_WINDOW.DEFAULT_LIMIT, capped at MAX_LIMIT. */
  historyLimit?: number;
  /** Cursor: return items strictly older than the history item with this id. */
  before?: string;
  /** Include raw role:"tool" messages. Default false. */
  includeToolMessages?: boolean;
  /**
   * Include messages displaced by truncation/compaction (rows flagged
   * `archived`). Default **false**, so the ordinary transcript is unchanged;
   * the "earlier, compacted" expander opts in explicitly.
   */
  includeArchived?: boolean;
}

/**
 * Describes which slice of a conversation's persisted history a read returned.
 */
export interface IReactorHistoryWindow {
  total: number;
  returned: number;
  hasMoreBefore: boolean;
  oldestId: string | null;
  newestId: string | null;
  /**
   * How many archived (displaced) messages this conversation holds, so the
   * client can offer the "earlier, compacted" expander without loading them
   * first. Optional: absent on reads that do not resolve it.
   */
  archivedCount?: number;
}

/**
 * Outcome of evaluating whether a macro/tool result may be appended.
 *
 * `allowResult === false` always carries a `reason` and a `message` that is safe
 * to surface. The two reasons are deliberately distinct because they used to be
 * conflated into one misleading "Macro X result is too large":
 *
 *  - `result-exceeds-conversation`: the result alone is larger than the entire
 *    context budget, so it could never be delivered in *any* conversation.
 *  - `conversation-over-budget`: the result is fine; the conversation it would
 *    join is already at/over its budget. That is a *conversation* condition and
 *    must never be reported as a macro failure.
 */
export interface IToolResultBudgetDecision {
  /** True when the result may be appended to the conversation as-is. */
  allowResult: boolean;
  /** Why the result was refused (only meaningful when `allowResult` is false). */
  reason?: "result-exceeds-conversation" | "conversation-over-budget";
  /** Tokens the result itself requires. */
  resultTokens: number;
  /** Conversation tokens considered when deciding. */
  conversationTokens: number;
  /** The budget the conversation was judged against. */
  conversationMaxTokens: number | null;
  /** Human readable explanation; safe to surface to the operator/model. */
  message: string;
}

// Business Logic Constants
const TOKEN_LIMITS = {
  /**
   * Arithmetic fallback for deriving a TRUNCATION TARGET, used only when a
   * conversation has no resolved limit at all.
   *
   * This is **not** a source of context limits. Verified limits come from
   * `ReactorProviderService.resolveModelContextLength` (the provider registry) and
   * are written onto the conversation; every writer resolves through there, so a
   * conversation reaching this fallback means the model could not be resolved either —
   * in which case there is nothing better to aim a truncation target at.
   *
   * Do not use this to decide a conversation's limit.
   */
  DEFAULT_MAX_TOKENS: 200000,

  /** Percentage over limit that triggers automatic truncation (120% of limit) */
  TRUNCATION_THRESHOLD_MULTIPLIER: 1.2,

  /** Target percentage of tokens to keep after truncation (80% of limit) */
  TRUNCATION_TARGET_MULTIPLIER: 0.8,

  /** Average characters per token used for rough estimation */
  CHARS_PER_TOKEN_ESTIMATE: 4,

  /** Percentage of maxTokens that triggers auto-compaction (95%) */
  COMPACTION_THRESHOLD: 0.95,

  /** Target percentage of maxTokens after compaction (65%) */
  COMPACTION_TARGET_MULTIPLIER: 0.65,
} as const;

/**
 * Growth guard for delegated (headless) conversations.
 *
 * A delegated run has no human watching it, so an unbounded transcript reads as
 * "the agent stopped" rather than "the budget was wrong". The limit itself now comes
 * from the provider registry (see `resolveConversationBudget`); this guard is the
 * independent signal that the limit is not being *applied* — i.e. the transcript kept
 * growing past a multiple of the resolved limit even though the turn boundary had the
 * opportunity to compact it.
 *
 * Expressed as a multiple of the resolved limit because the absolute overrun is a
 * property of the model's window, not of the platform.
 */
const DELEGATION_GROWTH_GUARD = {
  ENV: "REACTORY_DELEGATION_GROWTH_GUARD_MULTIPLIER",
  DEFAULT_MULTIPLIER: 1.5,
} as const;

/**
 * Resolve the delegated growth-guard multiplier.
 *
 * Pure and exported so the parsing rules (default, garbage, non-positive) are
 * testable without standing up the service. A garbage value falls back to the
 * default rather than disabling the guard: silently turning an alarm off is the
 * failure mode the alarm exists to catch.
 */
export function resolveDelegationGrowthGuardMultiplier(
  raw: string | undefined = process.env[DELEGATION_GROWTH_GUARD.ENV],
): number {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DELEGATION_GROWTH_GUARD.DEFAULT_MULTIPLIER;
  }
  const parsed = Number(String(raw).trim());
  // A multiplier of `1` or below is not a guard at all — it would fire on every turn.
  if (!Number.isFinite(parsed) || parsed <= 1) {
    return DELEGATION_GROWTH_GUARD.DEFAULT_MULTIPLIER;
  }
  return parsed;
}

/**
 * Did a compaction actually shrink the transcript?
 *
 * `compactConversationHistory` reports `success: true` for two outcomes that change
 * nothing: "no messages to archive" and "system messages exceed the target". The turn
 * boundary used to treat `success` as "reduced" and skip the truncation fallback, so a
 * conversation could sit above its compaction threshold indefinitely while every log
 * line said compaction completed. Reduction is `tokensAfter < tokensBefore` — nothing
 * else. Pure and exported so it is directly testable.
 */
export function didCompactionReduceTokens(result: {
  success: boolean;
  tokensBefore: number;
  tokensAfter: number;
} | null | undefined): boolean {
  if (!result || result.success !== true) return false;
  if (!Number.isFinite(result.tokensBefore) || !Number.isFinite(result.tokensAfter)) {
    return false;
  }
  return result.tokensAfter < result.tokensBefore;
}

/**
 * Bounds on the conversation history returned to a client.
 *
 * Token-based truncation (TOKEN_LIMITS) governs what the model sees; these
 * govern what the UI receives. They are deliberately independent: a 1M-token
 * model will not engage token truncation until the conversation is enormous,
 * by which point the client would be trying to render thousands of items.
 */
const HISTORY_WINDOW = {
  /** Items returned when a caller does not specify a limit. */
  DEFAULT_LIMIT: 100,
  /** Hard ceiling on items returned in a single read. */
  MAX_LIMIT: 500,
} as const;

/**
 * Ceiling on a single archived-history read.
 *
 * Deliberately larger than HISTORY_WINDOW.MAX_LIMIT. That cap bounds a
 * *transcript window*; the archived set is a discrete historical block whose
 * complete size the "earlier, compacted" expander must be able to show. One real
 * conversation holds 1,482 displaced messages, so the window cap would have
 * hidden two thirds of it.
 */
const ARCHIVED_READ_MAX = 5000;

const RETRY_SETTINGS = {
  /** Maximum number of retry attempts for recoverable errors */
  MAX_RETRIES: 3,

  /** Base delay for exponential backoff in milliseconds */
  RETRY_BASE_DELAY_MS: 1000,

  /** Suggested retry delay for rate limit errors in seconds */
  RATE_LIMIT_RETRY_DELAY_SECONDS: 60,
} as const;

const COMPACTION_SUMMARY_PROMPT = `You are a conversation summarizer. Your task is to create a concise but comprehensive summary of the conversation transcript provided below. This summary will replace the original messages in the conversation context window, so it MUST preserve all information needed to continue the conversation seamlessly.

Your summary MUST include:
1. **Key decisions made** — any choices, agreements, or conclusions reached
2. **Current task context** — what the user is working on and the current state of progress
3. **Important facts and data** — file paths, IDs, configuration values, error messages, or other specific details referenced
4. **Unresolved items** — open questions, pending actions, or incomplete tasks
5. **Technical context** — technologies, APIs, patterns, or architectural decisions discussed

Format the summary as structured prose with clear section headers. Be concise but do NOT omit any detail that would be needed to continue the conversation. The reader of this summary has no access to the original messages.`;

const DATABASE_CONSTANTS = {
  /** MongoDB duplicate key error code */
  DUPLICATE_KEY_ERROR_CODE: 11000,
} as const;

/**
 * Marker carried by the placeholder `tool` row written when a client-routed call
 * is forwarded to the browser (see `persistClientToolForwarding`).
 *
 * A single constant rather than a repeated literal because it is now load-bearing
 * in two places that MUST agree: the writer that stamps it, and
 * `isClientToolPlaceholderEntry`, which reads it to decide whether a `tool` row is
 * a real answer or merely the forwarding record. If those drift, every forwarded
 * call looks answered — see that predicate for why that is fatal.
 */
const CLIENT_TOOL_PLACEHOLDER_PREFIX = '[Client-side tool "';
const CLIENT_TOOL_PLACEHOLDER_PATTERN = `^${CLIENT_TOOL_PLACEHOLDER_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`;

/** Default deadline for a client-tool roundtrip. See `resolveClientToolTimeoutMs`. */
const DEFAULT_CLIENT_TOOL_TIMEOUT_MS = 45_000;

/**
 * Floor for `REACTOR_CLIENT_TOOL_TIMEOUT_MS`.
 *
 * A too-small value is indistinguishable from a broken client: results that were
 * milliseconds away get failed, and the model is told a tool it will never see
 * again failed. Refusing anything under a second, rather than honouring it, also
 * keeps a fat-fingered `REACTOR_CLIENT_TOOL_TIMEOUT_MS=45` (seconds, meaning 45 s)
 * from becoming a 45 ms deadline that fails every client tool in the system.
 */
const MIN_CLIENT_TOOL_TIMEOUT_MS = 1_000;

/**
 * Resolve the client-tool deadline from its environment override.
 *
 * Pure and exported so the parsing rules — default, floor, and garbage handling —
 * can be asserted without waiting 45 seconds or standing up the service. An
 * unparseable value resolves to the default rather than to "no deadline":
 * silently disabling the deadline is the defect this exists to remove.
 */
export function resolveClientToolTimeoutMs(
  raw: string | undefined = process.env.REACTOR_CLIENT_TOOL_TIMEOUT_MS,
): number {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_CLIENT_TOOL_TIMEOUT_MS;
  }
  const parsed = Number(String(raw).trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_CLIENT_TOOL_TIMEOUT_MS;
  }
  return Math.max(MIN_CLIENT_TOOL_TIMEOUT_MS, Math.floor(parsed));
}

/**
 * The effective client-tool deadline, parsed exactly once per process.
 *
 * It is read on every pending-tool scan and every result submission, so
 * re-parsing and re-validating the environment on each of those would be pure
 * waste. A change to the variable therefore needs a restart — the same contract
 * every other `REACTOR_*` knob in this file has.
 */
let cachedClientToolTimeoutMs: number | null = null;
function clientToolTimeoutMs(): number {
  if (cachedClientToolTimeoutMs === null) {
    cachedClientToolTimeoutMs = resolveClientToolTimeoutMs();
  }
  return cachedClientToolTimeoutMs;
}

/**
 * Is this `tool` row a forward record rather than an answer?
 *
 * A forwarded client tool writes a `tool` row immediately — providers require one
 * result row per `tool_call`, and the browser may take a while. That row is not a
 * result: it carries the placeholder marker, `tool_results: []`, and nothing the
 * model could act on. When the real answer arrives the *same* row is replaced, so
 * the marker disappears, which is what makes "no marker" a reliable test for
 * "answered".
 *
 * Treating the placeholder as an answer would break the lifecycle silently in two
 * opposite directions, which is why the distinction is explicit rather than
 * implied:
 *
 *  - the pending query would report nothing for every forwarded call, so a
 *    reconnecting client would never learn what is outstanding; and
 *  - the first *legitimate* submission would be rejected as a duplicate of its
 *    own placeholder.
 */
function isClientToolPlaceholderEntry(entry: any): boolean {
  if (!entry || entry.role !== 'tool') return false;
  if (typeof entry.content !== 'string') return false;
  if (!entry.content.startsWith(CLIENT_TOOL_PLACEHOLDER_PREFIX)) return false;
  // Belt and braces: a row that carries results is an answer even if a future
  // writer were to reuse the marker text.
  return !Array.isArray(entry.tool_results) || entry.tool_results.length === 0;
}

/**
 * One outstanding client-routed tool call.
 *
 * `ageMs`/`expired` are reported rather than enforced quietly so a caller can act
 * on the deadline itself — the point of the reconciler is that the *server* stops
 * waiting, but a client that reconnects earlier than that still gets to decide.
 */
export interface IPendingClientToolCall {
  toolCallId: string;
  toolName: string;
  args: any;
  status: string;
  /** ISO timestamp of the owning assistant message, or null when it carries none. */
  createdAt: string | null;
  /** Milliseconds since `createdAt`, or null when the age cannot be established. */
  ageMs: number | null;
  /** True when the call has outlived the configured client-tool deadline. */
  expired: boolean;
  /**
   * True while the turn is still paused on this call: its assistant message is the
   * latest turn in the transcript, with only tool rows after it. Nothing has carried
   * the conversation past the call, so the model has not been told anything about it.
   */
  parked: boolean;
}

@service({
  id: "reactor.ReactorConversationService@1.0.0",
  name: "ReactorConversationService",
  nameSpace: "reactor",
  version: "1.0.0",
  description: "Service for managing reactor chat conversations",
  serviceType: "ai",
  dependencies: [
    { id: "core.ReactoryFileService@1.0.0", alias: "fileService" },
    { id: "reactor.OpenAIService@1.0.0", alias: "openaiService" },
    { id: "reactor.GoogleAIService@1.0.0", alias: "googleAIService" },
    { id: "reactor.AnthropicService@1.0.0", alias: "anthropicService" },
    { id: "reactor.OllamaAIService@1.0.0", alias: "ollamaService" },
    { id: "reactor.AWSBedrockService@1.0.0", alias: "bedrockService" },
    { id: "reactor.ReactorProviderService@1.0.0", alias: "providerService" },
    {
      id: "reactor.ReactorMessageProcessingService@1.0.0",
      alias: "messageProcessingService",
    },
    { id: "reactor.AIPersonaProvider@1.0.0", alias: "personaProvider" },
    { id: "reactor.ReactorMacroService@1.0.0", alias: "macroService" },
    { id: "reactor.DocumentChunkingService@1.0.0", alias: "chunkingService" },
    { id: "reactor.StreamingSessionManager@1.0.0", alias: "streamingSessionManager" },
    { id: "reactor.StreamingTransportManager@1.0.0", alias: "streamingTransportManager" },
  ],
})
export default class ReactorConversationService
  implements IReactorConversationsService
{
  /** Core Reactory context providing user, logging, and service access */
  private context: Reactory.Server.IReactoryContext;

  /**
   * Mirror of the Postgres conversation message log (Phase 3).
   *
   * Created lazily so a deployment without Postgres never constructs it.
   * Writing to it is strictly additive: the Mongo `history` array remains the
   * source of truth in this step, so a failure here is logged and swallowed
   * rather than allowed to break a chat turn.
   */
  private messageMirror?: ReactorConversationMessageService;

  /** OpenAI service for OpenAI and xAI provider interactions */
  // @ts-ignore - injected via service dependencies
  private openaiService: IOpenAIService;

  /** Google AI service for Google Gemini interactions */
  // @ts-ignore - injected via service dependencies
  private googleAIService: GoogleAIService;

  /** Anthropic service for Anthropic AI interactions */
  // @ts-ignore - injected via service dependencies
  private anthropicService: AnthropicService;

  /** Ollama service for local Ollama model interactions */
  // @ts-ignore - injected via service dependencies
  private ollamaService: OllamaAIService;

  /** Amazon Bedrock service (Converse API) for providerType "bedrock" providers */
  // @ts-ignore - injected via service dependencies
  private bedrockService: AWSBedrockService;

  /** Provider service for managing multiple AI providers and adapters */
  // @ts-ignore - injected via service dependencies
  private providerService: IReactorProviderService;

  /** AI persona provider for persona definitions and configurations */
  // @ts-ignore - injected via service dependencies
  private personaProvider: AIPersonaProvider;

  /** Message processing service for advanced message handling */
  // @ts-ignore - injected via service dependencies
  private messageProcessingService: ReactorMessageProcessingService;

  /** Macro service for executing custom macros and tools */
  // @ts-ignore - injected via service dependencies
  private macroService: ReactorMacroService;

  /** Document chunking service for token estimation and text processing */
  private chunkingService: DocumentChunkingService;

  /** File service for handling file uploads and attachments */
  // @ts-ignore - injected via service dependencies
  private fileService: Reactory.Service.IReactoryFileService;

  /** Streaming session manager for managing streaming sessions */
  private streamingSessionManager: StreamingSessionManager;

  /** Streaming transport manager for managing streaming transports */
  private streamingTransportManager: StreamingTransportManager;

  /** Per-conversation file loggers keyed by conversationId */
  private sessionLoggers: Map<string, ChatSessionResourceManager> = new Map();

  /**
   * Turn-scoped user interrupts for the AUTO tool execution loop.
   *
   * This used to be a plain `Map<conversationId, reason>` that
   * `interruptToolExecution` SET and never cleared. The AUTO loop cleared it only if
   * it happened to observe it, so an interrupt raised while no loop was running —
   * the click arriving after the interrupted turn had already left its loop —
   * survived its own turn and killed the *next* one at `iteration = 0`, before the
   * batch was classified or executed. That is the whole of ticket
   * REACTORY-302016408/20261104/2715764250: two `listSupportTickets` calls at
   * 06:39:19.060, an interrupt observed 146 ms later, and no dispatch trace of any
   * kind because the loop broke on the first statement it evaluates.
   *
   * The invariant now enforced is that an interrupt requested while turn N runs may
   * only affect turn N. It is enforced by stamping each request with the epoch of the
   * turn that was running when the user asked, and honouring it only in a loop whose
   * own epoch matches — see `ai/orchestration/turnInterrupt.ts`, which documents why
   * a plain "clear at turn start" is not equivalent.
   */
  private static turnInterrupts: TurnInterruptLedger = new TurnInterruptLedger();

  /**
   * Tracks pending visual neuron background graphing timeouts.
   * Key: conversationId, Value: NodeJS.Timeout.
   */
  private static graphingSchedules: Map<string, NodeJS.Timeout> = new Map();

  /** Cancel any pending visual neuron background graphing timeout for a conversation */
  private cancelGraphingSchedule(conversationId: string): void {
    const pending = ReactorConversationService.graphingSchedules.get(conversationId);
    if (pending) {
      clearTimeout(pending);
      ReactorConversationService.graphingSchedules.delete(conversationId);
      this.sessionLog("info", "Cancelled pending graphing workflow schedule for conversation", { conversationId });
    }
  }

  /** Schedule the ProcessConversationWorkflow to run in 60 seconds */
  private scheduleGraphing(conversationId: string): void {
    this.cancelGraphingSchedule(conversationId);

    const timeoutId = setTimeout(async () => {
      try {
        ReactorConversationService.graphingSchedules.delete(conversationId);
        this.sessionLog("info", "Triggering async graphing workflow for conversation", { conversationId });
        
        const workflowService = this.context.getService<any>('core.ReactoryWorkflowService@1.0.0');
        if (workflowService) {
          await workflowService.startWorkflow('reactor.ProcessConversationWorkflow@1.0.0', {
            conversationId,
          });
        }
      } catch (err) {
        this.sessionLog("error", "Failed to run async graphing workflow", { conversationId, error: (err as Error).message });
      }
    }, 60000);

    ReactorConversationService.graphingSchedules.set(conversationId, timeoutId);
    this.sessionLog("info", "Scheduled async graphing workflow for conversation in 60s", { conversationId });
  }

  /**
   * Initialize the ReactorConversationService with dependencies
   *
   * @param props - Service properties containing dependency injections
   * @param context - Reactory context with user session and logging capabilities
   */
  constructor(
    props: Reactory.Service.IReactoryServiceProps,
    context: Reactory.Server.IReactoryContext
  ) {
    this.context = context;
    this.chunkingService = (props.dependencies as any)
      ?.chunkingService as DocumentChunkingService;
    this.streamingSessionManager = (props.dependencies as any)
      ?.streamingSessionManager as StreamingSessionManager;
    this.streamingTransportManager = (props.dependencies as any)
      ?.streamingTransportManager as StreamingTransportManager;
  }

  /**
   * Startup: clear durable turn locks left behind by workers that died mid-turn.
   *
   * `thinkingTurnLock` is only ever released by the in-process `finally` of the turn
   * that took it, so a crash / kill / restart leaves the field set with no owner and
   * every later send and every settings edit refused. The 2026-12-28 incident: a
   * worker was killed between the user's Stop (which clears `processing` on purpose,
   * expecting the running turn to release the lock) and that `finally`.
   *
   * The sweep only clears a descriptor this host wrote for another worker instance
   * whose pid is provably gone (ESRCH) — the same death proof admin recovery demands
   * — and never by age. It runs after the service registry is up, so the system
   * context and the model connection exist, and it never throws: a failed sweep must
   * not take the server's boot down with it.
   */
  async onStartup(context?: Reactory.Server.IReactoryContext): Promise<any> {
    const log = context ?? this.context;
    try {
      const result = await sweepOrphanedThinkingTurns();
      if (result.cleared.length) {
        log?.warn?.(
          `[onStartup] Cleared ${result.cleared.length} orphaned thinking turn lock(s) left by a worker that is no longer running`,
          { cleared: result.cleared, skipped: result.skipped.length, failed: result.failed.length, truncated: result.truncated },
          'ReactorConversationService.onStartup'
        );
      } else if (result.failed.length || result.truncated) {
        log?.warn?.(
          `[onStartup] Thinking turn orphan sweep left ${result.failed.length} lock(s) uncleared${result.truncated ? ' (query capped)' : ''}`,
          { failed: result.failed, truncated: result.truncated },
          'ReactorConversationService.onStartup'
        );
      }
      return result;
    } catch (error: any) {
      log?.warn?.(`[onStartup] Thinking turn orphan sweep failed: ${error?.message}`, {}, 'ReactorConversationService.onStartup');
      return { scanned: 0, cleared: [], skipped: [], failed: [], truncated: false, error: error?.message };
    }
  }

  /**
   * Estimates the token count for a single conversation history item,
   * including content, tool_calls arguments, tool_results, tool_errors, and thinking.
   * Uses the same chars/4 heuristic as the chunking service.
   */
  private estimateHistoryItemTokens(msg: ReactorConversationHistoryItem): number {
    let tokens = 0;

    // 1. Content field (the only thing the old code counted)
    if (msg.content) {
      if (typeof msg.content === 'string') {
        tokens += Math.ceil(msg.content.length / TOKEN_LIMITS.CHARS_PER_TOKEN_ESTIMATE);
      } else {
        // content can be an object/array (e.g. multimodal parts)
        const serialized = JSON.stringify(msg.content);
        tokens += Math.ceil(serialized.length / TOKEN_LIMITS.CHARS_PER_TOKEN_ESTIMATE);
      }
    }

    // 2. Tool calls — each has function.name + function.arguments
    if (msg.tool_calls && msg.tool_calls.length > 0) {
      for (const tc of msg.tool_calls) {
        if (tc.function?.name) {
          tokens += Math.ceil(tc.function.name.length / TOKEN_LIMITS.CHARS_PER_TOKEN_ESTIMATE);
        }
        if (tc.function?.arguments) {
          const args = typeof tc.function.arguments === 'string'
            ? tc.function.arguments
            : JSON.stringify(tc.function.arguments);
          tokens += Math.ceil(args.length / TOKEN_LIMITS.CHARS_PER_TOKEN_ESTIMATE);
        }
      }
    }

    // 3. Tool results — each has content and/or result
    if (msg.tool_results && msg.tool_results.length > 0) {
      let resultTokens = 0;
      for (const tr of msg.tool_results) {
        const resultPayload = tr.content ?? tr.result;
        if (resultPayload) {
          const text = typeof resultPayload === 'string'
            ? resultPayload
            : JSON.stringify(resultPayload);
          resultTokens += Math.ceil(text.length / TOKEN_LIMITS.CHARS_PER_TOKEN_ESTIMATE);
        }
      }
      if (msg.role === 'tool') {
        // A tool row stores its result twice: serialised in `content` and as an object in
        // `tool_results`. A provider sends one of them, so counting both doubled the estimate
        // of every result and made compaction archive about twice what it needed to.
        const contentTokens = typeof msg.content === 'string'
          ? Math.ceil(msg.content.length / TOKEN_LIMITS.CHARS_PER_TOKEN_ESTIMATE)
          : 0;
        tokens += Math.max(0, resultTokens - contentTokens);
      } else {
        tokens += resultTokens;
      }
    }

    // 4. Tool errors
    if (msg.tool_errors && msg.tool_errors.length > 0) {
      for (const te of msg.tool_errors) {
        if (te.error) {
          tokens += Math.ceil(te.error.length / TOKEN_LIMITS.CHARS_PER_TOKEN_ESTIMATE);
        }
      }
    }

    // 5. Thinking/reasoning content
    if (msg.thinking && typeof msg.thinking === 'string') {
      tokens += Math.ceil(msg.thinking.length / TOKEN_LIMITS.CHARS_PER_TOKEN_ESTIMATE);
    }

    return tokens;
  }

  /**
   * MongoDB aggregation expression that estimates the total token count for a
   * history array field. Accounts for content (string or object), tool_calls
   * arguments, tool_results content/result, tool_errors, and thinking.
   *
   * Returns a $reduce expression to use inside $addFields.
   */
  private static get tokenCountAggregationExpression() {
    const charsPerToken = TOKEN_LIMITS.CHARS_PER_TOKEN_ESTIMATE;

    // Helper: estimate tokens for a value.
    // - string        → strLenCP / charsPerToken
    // - array (e.g. multimodal content parts) → sum strLenCP of each part's .text
    // - anything else → safely $convert to string (onError: "") and measure that
    const strTokens = (field: string) => ({
      $cond: {
        if: { $eq: [{ $type: field }, "string"] },
        then: { $divide: [{ $strLenCP: field }, charsPerToken] },
        else: {
          $cond: {
            if: { $isArray: field },
            then: {
              $reduce: {
                input: field,
                initialValue: 0,
                in: {
                  $add: [
                    "$$value",
                    {
                      $cond: {
                        if: { $eq: [{ $type: "$$this.text" }, "string"] },
                        then: {
                          $divide: [
                            { $strLenCP: "$$this.text" },
                            charsPerToken,
                          ],
                        },
                        else: 0,
                      },
                    },
                  ],
                },
              },
            },
            else: {
              $divide: [
                {
                  $strLenCP: {
                    $convert: {
                      input: field,
                      to: "string",
                      onError: "",
                      onNull: "",
                    },
                  },
                },
                charsPerToken,
              ],
            },
          },
        },
      },
    });

    return {
      $reduce: {
        input: "$history",
        initialValue: 0,
        in: {
          $add: [
            "$$value",
            // ── content field ──
            {
              $cond: {
                if: { $ne: ["$$this.content", null] },
                then: strTokens("$$this.content"),
                else: 0,
              },
            },
            // ── tool_calls: sum function.arguments lengths ──
            {
              $cond: {
                if: {
                  $and: [
                    { $ne: ["$$this.tool_calls", null] },
                    { $isArray: "$$this.tool_calls" },
                    { $gt: [{ $size: "$$this.tool_calls" }, 0] },
                  ],
                },
                then: {
                  $reduce: {
                    input: "$$this.tool_calls",
                    initialValue: 0,
                    in: {
                      $add: [
                        "$$value",
                        {
                          $cond: {
                            if: { $eq: [{ $type: "$$this.function.arguments" }, "string"] },
                            then: { $divide: [{ $strLenCP: "$$this.function.arguments" }, charsPerToken] },
                            else: 0,
                          },
                        },
                      ],
                    },
                  },
                },
                else: 0,
              },
            },
            // ── tool_results: sum content/result lengths ──
            {
              $cond: {
                if: {
                  $and: [
                    { $ne: ["$$this.tool_results", null] },
                    { $isArray: "$$this.tool_results" },
                    { $gt: [{ $size: "$$this.tool_results" }, 0] },
                  ],
                },
                then: {
                  $reduce: {
                    input: "$$this.tool_results",
                    initialValue: 0,
                    in: {
                      $add: [
                        "$$value",
                        {
                          $cond: {
                            if: {
                              $and: [
                                { $ne: ["$$this.content", null] },
                                { $eq: [{ $type: "$$this.content" }, "string"] },
                              ],
                            },
                            then: { $divide: [{ $strLenCP: "$$this.content" }, charsPerToken] },
                            else: {
                              $cond: {
                                if: {
                                  $and: [
                                    { $ne: ["$$this.result", null] },
                                    { $eq: [{ $type: "$$this.result" }, "string"] },
                                  ],
                                },
                                then: { $divide: [{ $strLenCP: "$$this.result" }, charsPerToken] },
                                else: 0,
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                },
                else: 0,
              },
            },
            // ── thinking field ──
            {
              $cond: {
                if: {
                  $and: [
                    { $ne: ["$$this.thinking", null] },
                    { $eq: [{ $type: "$$this.thinking" }, "string"] },
                  ],
                },
                then: { $divide: [{ $strLenCP: "$$this.thinking" }, charsPerToken] },
                else: 0,
              },
            },
          ],
        },
      },
    };
  }

  /**
   * Get or create a ChatSessionResourceManager for a given conversation.
   * Logs are written to REACTORY_DATA/profiles/{userId}/chats/{personaId}/{conversationId}/
   */
  private getSessionLogger(
    conversationId: string,
    personaId: string
  ): ChatSessionResourceManager | null {
    if (!conversationId || !personaId) return null;

    const existing = this.sessionLoggers.get(conversationId);
    if (existing) return existing;

    const userId = this.context.user?._id?.toString();
    if (!userId) return null;

    try {
      const logger = new ChatSessionResourceManager(userId, personaId, conversationId);
      this.sessionLoggers.set(conversationId, logger);
      // Register globally so other services (StreamingTransportManager, etc.) can find it
      ChatSessionResourceManager.register(conversationId, logger);
      return logger;
    } catch (e: any) {
      this.context.warn(`Failed to create session logger: ${e.message}`);
      return null;
    }
  }

  /**
   * Log to both the global context logger and the session-specific file logger.
   * Falls back to context-only logging when no session logger is available.
   *
   * If personaId is omitted but conversationId is provided and a logger
   * was already created for that conversation, the cached logger is used.
   */
  private sessionLog(
    level: "debug" | "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
    conversationId?: string,
    personaId?: string
  ): void {
    // A logger must never be the thing that fails a request. `sessionLog` is
    // called from catch blocks all over this service, so a bad level here turns
    // a swallowed, non-fatal error into a failed chat turn whose reported cause
    // is the logging call — which is exactly how a mis-typed level ("warning")
    // spent months masking a telemetry failure. Types do not catch it: this
    // service runs through babel-node, so the union is advisory only.
    const safeLevel = typeof (this.context as any)?.[level] === 'function' ? level : 'error';
    try {
      this.context[safeLevel](message, meta);
    } catch {
      // Nothing useful left to do — never propagate out of a log call.
    }

    // Additionally log to the session-specific file if available
    if (conversationId) {
      // Try cached logger first (avoids requiring personaId for internal helpers)
      let sessionLogger = this.sessionLoggers.get(conversationId) || null;
      if (!sessionLogger && personaId) {
        sessionLogger = this.getSessionLogger(conversationId, personaId);
      }
      if (sessionLogger) {
        try {
          const loggerLevel = typeof (sessionLogger as any)[level] === 'function' ? level : 'error';
          sessionLogger[loggerLevel](message, meta);
        } catch {
          // as above
        }
      }
    }
  }

  /**
   * Create a standardized error response with correlation tracking
   *
   * @param code - Error code from ReactorErrorCode enum
   * @param message - Human-readable error message
   * @param options - Additional error context and options
   * @returns Standardized ReactorErrorResponse object
   */
  private createErrorResponse(
    code: ReactorErrorCode,
    message: string,
    options: {
      details?: any;
      recoverable?: boolean;
      suggestion?: string;
      operation?: string;
      conversationId?: string;
      retryAfter?: number;
      errorCategory?: ErrorCategory;
      correlationId?: string;
    } = {}
  ): ReactorErrorResponse {
    const correlationId = options.correlationId || v4();
    const errorCategory = options.errorCategory || this.categorizeError(code);

    // Log error with correlation ID for debugging
    this.context.error(`[${correlationId}] ${message}`, {
      code,
      operation: options.operation,
      conversationId: options.conversationId,
      userId: this.context.user?._id,
      details: options.details,
      errorCategory,
      timestamp: new Date().toISOString(),
    });

    return {
      __typename: "ReactorErrorResponse",
      code,
      message,
      details: options.details,
      timestamp: new Date(),
      recoverable: options.recoverable ?? this.isRecoverableError(code),
      suggestion: options.suggestion || this.getErrorSuggestion(code),
      correlationId,
      operation: options.operation,
      userId: this.context.user?._id?.toString(),
      conversationId: options.conversationId,
      retryAfter: options.retryAfter,
      errorCategory,
    };
  }

  /**
   * Categorize error codes into error categories
   */
  private categorizeError(code: ReactorErrorCode): ErrorCategory {
    const validationErrors = [
      ReactorErrorCode.INVALID_INPUT,
      ReactorErrorCode.MISSING_REQUIRED_FIELD,
      ReactorErrorCode.INVALID_FORMAT,
    ];

    const permissionErrors = [
      ReactorErrorCode.UNAUTHORIZED,
      ReactorErrorCode.FORBIDDEN,
      ReactorErrorCode.INSUFFICIENT_PERMISSIONS,
    ];

    const resourceErrors = [
      ReactorErrorCode.CONVERSATION_NOT_FOUND,
      ReactorErrorCode.CONVERSATION_LOCKED_ORPHANED,
      ReactorErrorCode.PERSONA_NOT_FOUND,
      ReactorErrorCode.USER_NOT_FOUND,
      ReactorErrorCode.MACRO_NOT_FOUND,
    ];

    const externalServiceErrors = [
      ReactorErrorCode.AI_PROVIDER_ERROR,
      ReactorErrorCode.AI_PROVIDER_TIMEOUT,
    ];

    const rateLimitErrors = [ReactorErrorCode.AI_PROVIDER_RATE_LIMIT];

    if (validationErrors.includes(code)) return ErrorCategory.VALIDATION;
    if (permissionErrors.includes(code)) return ErrorCategory.PERMISSION;
    if (resourceErrors.includes(code)) return ErrorCategory.RESOURCE_NOT_FOUND;
    if (externalServiceErrors.includes(code))
      return ErrorCategory.EXTERNAL_SERVICE;
    if (rateLimitErrors.includes(code)) return ErrorCategory.RATE_LIMIT;

    return ErrorCategory.INTERNAL;
  }

  /**
   * Determine if an error is recoverable based on error code
   */
  private isRecoverableError(code: ReactorErrorCode): boolean {
    const recoverableErrors = [
      ReactorErrorCode.CONVERSATION_LOCKED_ORPHANED,
      ReactorErrorCode.AI_PROVIDER_ERROR,
      ReactorErrorCode.AI_PROVIDER_TIMEOUT,
      ReactorErrorCode.AI_PROVIDER_RATE_LIMIT,
      ReactorErrorCode.DATABASE_ERROR,
      ReactorErrorCode.MESSAGE_ERROR,
      ReactorErrorCode.INTERNAL_ERROR,
    ];

    return recoverableErrors.includes(code);
  }

  /**
   * Get appropriate suggestion based on error code
   */
  private getErrorSuggestion(code: ReactorErrorCode): string {
    const suggestions: Record<ReactorErrorCode, string> = {
      [ReactorErrorCode.INVALID_INPUT]:
        "Please check your input parameters and try again",
      [ReactorErrorCode.MISSING_REQUIRED_FIELD]:
        "Please provide all required fields",
      [ReactorErrorCode.INVALID_FORMAT]:
        "Please check the format of your input",
      [ReactorErrorCode.UNAUTHORIZED]: "Please log in and try again",
      [ReactorErrorCode.FORBIDDEN]:
        "You don't have permission to perform this action",
      [ReactorErrorCode.INSUFFICIENT_PERMISSIONS]:
        "Contact an administrator for the required permissions",
      [ReactorErrorCode.CONVERSATION_NOT_FOUND]:
        "Please check the conversation ID and try again",
      [ReactorErrorCode.CONVERSATION_PROCESSING]:
        "A response is still being generated for this conversation, please wait for it to finish",
      [ReactorErrorCode.CONVERSATION_LOCKED_ORPHANED]:
        "Retry the message: the orphaned lock is re-checked and cleared on every send. If it is still refused, run ReactorRecoverThinkingTurn with the token from ReactorThinkingTurnLock.",
      [ReactorErrorCode.PERSONA_NOT_FOUND]: "Please select a valid AI persona",
      [ReactorErrorCode.USER_NOT_FOUND]:
        "User session may have expired, please log in again",
      [ReactorErrorCode.MACRO_NOT_FOUND]:
        "Please check if the macro exists and you have access to it",
      [ReactorErrorCode.AI_PROVIDER_ERROR]: "Please try again in a few moments",
      [ReactorErrorCode.AI_PROVIDER_TIMEOUT]:
        "The AI service is taking longer than expected, please try again",
      [ReactorErrorCode.AI_PROVIDER_RATE_LIMIT]:
        "Too many requests, please wait before trying again",
      [ReactorErrorCode.DATABASE_ERROR]:
        "Database operation failed, please try again",
      [ReactorErrorCode.TOKEN_CALCULATION_ERROR]:
        "Error calculating tokens, please try again",
      [ReactorErrorCode.CONVERSATION_UPDATE_ERROR]:
        "Failed to update conversation, please try again",
      [ReactorErrorCode.MESSAGE_ERROR]:
        "Failed to send message, please try again",
      [ReactorErrorCode.MACRO_ERROR]:
        "Macro execution failed, please check the macro and try again",
      [ReactorErrorCode.IMAGE_ERROR]:
        "Image processing failed, please check the image format and size",
      [ReactorErrorCode.FILE_ERROR]:
        "File processing failed, please check the file formats and sizes",
      [ReactorErrorCode.INTERNAL_ERROR]:
        "An internal error occurred, please try again",
      [ReactorErrorCode.CONFIGURATION_ERROR]:
        "Service configuration error, please contact support",
    };

    return (
      suggestions[code] ||
      "Please try again or contact support if the problem persists"
    );
  }

  /**
   * Enhanced method to handle and wrap errors consistently
   */
  private handleError(
    error: any,
    operation: string,
    conversationId?: string,
    defaultCode: ReactorErrorCode = ReactorErrorCode.INTERNAL_ERROR
  ): ReactorErrorResponse {
    const correlationId = v4();

    // Extract error information
    let code = defaultCode;
    let message = error?.message || "An unexpected error occurred";
    let category = ErrorCategory.INTERNAL;
    let recoverable = true;
    let retryAfter: number | undefined;

    // Map common error patterns to specific error codes
    if (error?.message?.toLowerCase().includes("not found")) {
      if (error.message.includes("conversation")) {
        code = ReactorErrorCode.CONVERSATION_NOT_FOUND;
        category = ErrorCategory.RESOURCE_NOT_FOUND;
        recoverable = false;
      } else if (error.message.includes("persona")) {
        code = ReactorErrorCode.PERSONA_NOT_FOUND;
        category = ErrorCategory.RESOURCE_NOT_FOUND;
        recoverable = false;
      } else if (error.message.includes("user")) {
        code = ReactorErrorCode.USER_NOT_FOUND;
        category = ErrorCategory.PERMISSION;
        recoverable = false;
      }
    } else if (error?.message?.toLowerCase().includes("permission")) {
      code = ReactorErrorCode.INSUFFICIENT_PERMISSIONS;
      category = ErrorCategory.PERMISSION;
      recoverable = false;
    } else if (error?.message?.toLowerCase().includes("rate limit")) {
      code = ReactorErrorCode.AI_PROVIDER_RATE_LIMIT;
      category = ErrorCategory.RATE_LIMIT;
      retryAfter = RETRY_SETTINGS.RATE_LIMIT_RETRY_DELAY_SECONDS;
    } else if (error?.message?.toLowerCase().includes("timeout")) {
      code = ReactorErrorCode.AI_PROVIDER_TIMEOUT;
      category = ErrorCategory.EXTERNAL_SERVICE;
    } else if (error?.code === DATABASE_CONSTANTS.DUPLICATE_KEY_ERROR_CODE) {
      code = ReactorErrorCode.DATABASE_ERROR;
      message = "Duplicate entry detected";
      recoverable = false;
    }

    return this.createErrorResponse(code, message, {
      details: {
        originalError: error?.message,
        stack: error?.stack,
        errorCode: error?.code,
      },
      operation,
      conversationId,
      errorCategory: category,
      recoverable,
      retryAfter,
      correlationId,
    });
  }

  /**
   * Validate conversation document for common issues and inconsistencies
   *
   * This method performs comprehensive validation of conversation documents,
   * checking for missing required fields, inconsistent state, and potential
   * data corruption issues. It logs detailed information for debugging.
   *
   * @param conversation - The conversation document to validate
   * @param operation - The operation context (for logging)
   * @param context - Additional context information (for logging)
   *
   * @remarks
   * This method is called at critical points in conversation lifecycle:
   * - After creating new conversations
   * - Before and after database updates
   * - During token count operations
   * - When loading conversations for processing
   *
   * @since 1.0.0
   */
  /**
   * Generates a short conversation title from the user's first message using NLP.
   * Extracts the first sentence and trims it to a concise label.
   * Runs as fire-and-forget so it never blocks the chat response.
   */
  private generateConversationTitle(
    conversationId: string,
    messageContent: string | any[],
  ): void {
    // Extract the text portion from the message content
    let text: string;
    if (typeof messageContent === "string") {
      text = messageContent;
    } else if (Array.isArray(messageContent)) {
      const textPart = messageContent.find((p: any) => p.type === "text");
      text = textPart?.text || "";
    } else {
      text = String(messageContent || "");
    }

    if (!text.trim()) return;

    // Fire-and-forget: generate title asynchronously
    (async () => {
      try {
        let title: string;

        // For short messages, use the text directly
        if (text.length <= 80) {
          title = text.trim();
        } else {
          // Extract the first sentence
          const firstSentence = text.split(/[.?!\n]/)[0]?.trim() || text;

          if (firstSentence.length <= 80) {
            title = firstSentence;
          } else {
            // Use NLP tokenizer to extract the first meaningful tokens
            try {
              const nlpService = this.context.getService<Reactory.Service.INaturalService>(
                "core.ReactoryNLPService@1.0.0",
              );
              const { tokens } = nlpService.tokenize(firstSentence);
              // Take enough tokens to form a meaningful phrase within 80 chars
              let built = "";
              for (const token of tokens) {
                const next = built ? `${built} ${token}` : token;
                if (next.length > 80) break;
                built = next;
              }
              title = built || firstSentence.substring(0, 80);
            } catch {
              // NLP service unavailable — fall back to truncation
              title = firstSentence.substring(0, 80);
            }
          }
        }

        await ReactorConversationModel.updateOne(
          { _id: conversationId },
          { $set: { title } },
        ).exec();

        this.sessionLog("debug", `Generated conversation title: "${title}"`, {
          conversationId,
        }, conversationId);
      } catch (err: any) {
        this.context.error("Failed to generate conversation title", {
          conversationId,
          error: err?.message || err,
        });
      }
    })();
  }

  private validateConversationDocument(
    conversation: any,
    operation: string,
    context: string = ""
  ): void {
    if (!conversation) {
      this.context.error(
        `Conversation document is null/undefined during ${operation}`,
        {
          operation,
          context,
          user: this.context.user?._id,
          timestamp: new Date().toISOString(),
        }
      );
      return;
    }

    const issues: string[] = [];
    const metadata: any = {
      operation,
      context,
      timestamp: new Date().toISOString(),
      user: this.context.user?._id,
    };

    // Critical: Check for missing MongoDB _id field
    // This can cause cascading failures in database operations
    if (!conversation._id) {
      issues.push("Missing _id field");
      metadata.missingId = true;
      // Enhanced logging for null _id cases - these are critical issues
      this.context.error("CRITICAL: Conversation document has null _id", {
        operation,
        context,
        conversationKeys: Object.keys(conversation),
        conversationType: typeof conversation,
        isDocument: conversation instanceof Object,
        timestamp: new Date().toISOString(),
      });
    } else {
      metadata.conversationId = conversation._id.toString();
    }

    // Validate user assignment - conversations must be associated with a user
    // This is critical for security and data isolation
    if (!conversation.user) {
      issues.push("Missing user assignment");
      metadata.missingUser = true;
    } else {
      const {
        _id: userId, email, firstName, lastName
      } = conversation.user;
      metadata.conversationUser = `${firstName} ${lastName} <${email}> (${userId})`;
    }

    // Check for required business fields
    if (!conversation.personaId) {
      issues.push("Missing personaId");
      metadata.missingPersonaId = true;
    }

    // Validate conversation lifecycle timestamps
    if (!conversation.started) {
      issues.push("Missing started timestamp");
      metadata.missingStarted = true;
    }

    // Log validation results for monitoring and debugging
    if (issues.length > 0) {
      this.context.error(`Conversation validation failed during ${operation}`, {
        ...metadata,
        issues,
        conversationKeys: Object.keys(conversation),
        conversationType: typeof conversation,
        isDocument: conversation instanceof Object,
      });
    } else {
      this.context.debug(
        `Conversation validation passed during ${operation}`,
        metadata
      );
    }
  }

  /**
   * The conversation's context size after a turn, from the provider's usage, or
   * `undefined` when the usage cannot tell (the caller then estimates it).
   *
   * Context size is what the model saw on its LAST request: its prompt plus its
   * completion. For a single request that is `totalTokens`. A provider that runs
   * its own tool loop makes many requests and sums their usage — right for cost,
   * budgets and telemetry, which keep reading `totalTokens`, but not a context
   * size: a 101-call loop summed to 3.9M tokens against a 1M budget, the
   * conversation was recorded at 3.9M, and every later tool result was refused
   * as over budget. Such a provider reports the last request as `contextTokens`.
   * A loop completion that does not (it lists `executed_tool_calls`, so it made
   * more than one request) yields `undefined` rather than its summed total.
   */
  static contextTokensFromUsage(response: any): number | undefined {
    const usage = response?.usage;
    if (!usage) return undefined;
    const contextTokens = usage.contextTokens ?? usage.context_tokens;
    if (typeof contextTokens === "number" && contextTokens > 0) return contextTokens;
    const executed = response?.choices?.[0]?.message?.executed_tool_calls;
    if (Array.isArray(executed) && executed.length > 0) return undefined;
    return usage.totalTokens || usage.total_tokens;
  }

  /**
   * Calculate and update the token count for a conversation.
   *
   * When providerReportedTokens is supplied (and > 0), uses that value directly
   * via $set — it is the conversation's context size as the model last saw it
   * (see `contextTokensFromUsage`). Falls back to the MongoDB aggregation
   * pipeline with chars/4 heuristic when provider usage is unavailable.
   */
  private async updateConversationTokenCount(
    conversationId: string,
    providerReportedTokens?: number,
    forceReset: boolean = false,
  ): Promise<number> {
    this.sessionLog("debug", "Updating conversation token count", {
      conversationId,
      providerReportedTokens,
      forceReset,
      userId: this.context.user?._id,
      timestamp: new Date().toISOString(),
    }, conversationId);

    if (
      conversationId === null ||
      conversationId === undefined ||
      conversationId === ""
    ) {
      throw new Error(
        "Conversation ID is required for updateConversationTokenCount"
      );
    }

    try {
      // When the provider reports actual token usage, use it directly
      if (providerReportedTokens !== undefined && providerReportedTokens > 0) {
        const updatedConversation =
          await ReactorConversationModel.findOneAndUpdate(
            {
              _id: conversationId,
              user: this.context.user._id,
            },
            {
              $set: {
                tokenCount: providerReportedTokens,
                updated: new Date(),
              },
            },
            {
              new: true,
              runValidators: true,
            }
          ).exec();

        if (!updatedConversation) {
          const errorResponse = this.createErrorResponse(
            ReactorErrorCode.CONVERSATION_UPDATE_ERROR,
            "Failed to update conversation token count",
            {
              operation: "updateConversationTokenCount",
              conversationId,
              recoverable: true,
            }
          );
          throw new Error(errorResponse.message);
        }

        this.validateConversationDocument(
          updatedConversation,
          "updateConversationTokenCount",
          "after_update_provider"
        );

        this.sessionLog("debug", "Token count updated from provider usage", {
          conversationId,
          newTokenCount: providerReportedTokens,
          source: "provider",
          userId: this.context.user?._id,
        }, conversationId);

        return providerReportedTokens;
      }

      // Fallback: use aggregation pipeline to estimate token count from history
      const result = await ReactorConversationModel.aggregate([
        {
          $match: {
            _id: new ObjectId(conversationId),
            user: this.context.user._id,
          },
        },
        {
          $addFields: {
            // Calculate total tokens for all messages in history
            // Includes content, tool_calls arguments, tool_results, thinking
            calculatedTokenCount:
              ReactorConversationService.tokenCountAggregationExpression,
          },
        },
      ]).exec();

      if (!result || result.length === 0) {
        this.sessionLog("error", "Conversation not found during token count update", {
          conversationId,
          userId: this.context.user?._id,
        }, conversationId);
        throw new Error("Conversation not found");
      }

      const existingTokenCount = result[0].tokenCount || 0;
      const heuristicTokens = Math.ceil(result[0].calculatedTokenCount || 0);
      const calculatedTokens = forceReset
        ? heuristicTokens
        : Math.max(existingTokenCount, heuristicTokens);

      // Atomically update the conversation with the new token count
      const updatedConversation =
        await ReactorConversationModel.findOneAndUpdate(
          {
            _id: conversationId,
            user: this.context.user._id,
          },
          {
            $set: {
              tokenCount: calculatedTokens,
              updated: new Date(),
            },
          },
          {
            new: true,
            runValidators: true,
          }
        ).exec();

      if (!updatedConversation) {
        const errorResponse = this.createErrorResponse(
          ReactorErrorCode.CONVERSATION_UPDATE_ERROR,
          "Failed to update conversation token count",
          {
            operation: "updateConversationTokenCount",
            conversationId,
            recoverable: true,
          }
        );
        throw new Error(errorResponse.message);
      }

      // Validate the updated conversation
      this.validateConversationDocument(
        updatedConversation,
        "updateConversationTokenCount",
        "after_update"
      );

      this.sessionLog("debug", "Token count updated from heuristic estimation", {
        conversationId,
        oldTokenCount: existingTokenCount,
        newTokenCount: calculatedTokens,
        source: forceReset ? "heuristic_reset" : "heuristic",
        userId: this.context.user?._id,
      }, conversationId);

      return calculatedTokens;
    } catch (error: any) {
      this.sessionLog("error", "Error updating conversation token count", {
        conversationId,
        userId: this.context.user?._id,
        error: error.message,
      }, conversationId);
      throw new Error(`Failed to update token count: ${error.message}`);
    }
  }

  /**
   * The budget a conversation is actually judged against.
   *
   * A conversation with no stored limit is backfilled through
   * `resolveConversationBudget` and the backfill is persisted, so every later reader
   * sees the same number. Persisting matters: leaving the document at `null` meant
   * each consumer invented its own answer, and the conversation could never reach a
   * compaction threshold because `percentageUsed` was computed against nothing.
   */
  private async resolveEnforcedMaxTokens(
    conversation: {
      maxTokens?: number | null;
      modelId?: string;
      providerId?: string;
    },
    conversationId: string,
  ): Promise<number> {
    const stored = conversation?.maxTokens;
    if (typeof stored === "number" && Number.isFinite(stored) && stored > 0) {
      return stored;
    }

    const { maxTokens } = await this.resolveConversationBudget({
      conversationId,
      modelId: conversation?.modelId,
      providerId: conversation?.providerId,
    });

    try {
      await ReactorConversationModel.findOneAndUpdate(
        { _id: conversationId },
        { $set: { maxTokens, updated: new Date() } },
      ).exec();
      this.sessionLog(
        "warn",
        "[conversation-budget] backfilled a missing maxTokens from the provider registry",
        {
          conversationId,
          modelId: conversation?.modelId ?? null,
          providerId: conversation?.providerId ?? null,
          maxTokens,
          previousMaxTokens: stored ?? null,
        },
        conversationId,
      );
    } catch (err: any) {
      // The value is still returned and enforced for this turn; failing to persist it
      // must not fail the turn.
      this.sessionLog(
        "error",
        "[conversation-budget] failed to persist the backfilled maxTokens",
        {
          conversationId,
          maxTokens,
          error: err?.message ?? String(err),
        },
        conversationId,
      );
    }

    return maxTokens;
  }

  /**
   * Substitute the platform constant for a missing budget — and say so.
   *
   * `TOKEN_LIMITS.DEFAULT_MAX_TOKENS` is an arithmetic target, not a source of
   * context limits. Every place that reaches for it must record that it did, naming
   * the conversation/model/provider, otherwise the resulting behaviour is
   * indistinguishable from a model that really declares 200 000 tokens.
   */
  private logDefaultMaxTokensSubstitution(
    conversationId?: string,
    modelId?: string,
    providerId?: string,
  ): number {
    this.sessionLog(
      "warn",
      "[conversation-budget] no enforced maxTokens available — substituting DEFAULT_MAX_TOKENS",
      {
        conversationId: conversationId ?? null,
        modelId: modelId ?? null,
        providerId: providerId ?? null,
        maxTokens: TOKEN_LIMITS.DEFAULT_MAX_TOKENS,
      },
      conversationId,
    );
    return TOKEN_LIMITS.DEFAULT_MAX_TOKENS;
  }

  /**
   * Check if conversation exceeds max tokens and handle accordingly
   *
   * The returned `maxTokens` is always the budget that will actually be enforced.
   * It used to return `maxTokens: 0` / `shouldTruncate: false` for a conversation
   * with no limit, while four other call sites substituted
   * `TOKEN_LIMITS.DEFAULT_MAX_TOKENS` — so "unlimited" and "200 000" described the
   * same conversation depending on who you asked. A null limit is now backfilled
   * from the provider registry (and persisted), which is what makes this method
   * consistent with its consumers instead of the one place that disagreed.
   */
  private async checkTokenLimit(conversationId: string): Promise<{
    exceedsLimit: boolean;
    currentTokens: number;
    maxTokens: number;
    shouldTruncate: boolean;
  }> {
    this.sessionLog("debug", "Checking token limit", {
      conversationId,
      userId: this.context.user?._id,
      timestamp: new Date().toISOString(),
    }, conversationId);

    const conversation = await ReactorConversationModel.findOne({
      _id: conversationId,
      user: this.context.user,
    })
      .populate("user", "firstName lastName email avatar")
      .exec();

    if (!conversation) {
      this.sessionLog("error", "Conversation not found during token limit check", {
        conversationId,
        userId: this.context.user?._id,
      }, conversationId);
      throw new Error("Conversation not found");
    }

    // Validate the conversation before checking token limits
    this.validateConversationDocument(
      conversation,
      "checkTokenLimit",
      "before_check"
    );

    const currentTokens = conversation.tokenCount || 0;
    const maxTokens = await this.resolveEnforcedMaxTokens(conversation as any, conversationId);

    const exceedsLimit = currentTokens > maxTokens;
    const shouldTruncate =
      exceedsLimit &&
      currentTokens > maxTokens * TOKEN_LIMITS.TRUNCATION_THRESHOLD_MULTIPLIER;

    return {
      exceedsLimit,
      currentTokens,
      maxTokens,
      shouldTruncate,
    };
  }

  /**
   * Atomically update token count and check limits in a single operation
   * This prevents race conditions between token count updates and limit checks
   */
  private async updateTokenCountAndCheckLimits(
    conversationId: string
  ): Promise<{
    currentTokens: number;
    maxTokens: number | null;
    exceedsLimit: boolean;
    shouldTruncate: boolean;
    percentageUsed: number;
  }> {
    this.sessionLog("debug", "Updating token count and checking limits atomically", {
      conversationId,
      userId: this.context.user?._id,
      timestamp: new Date().toISOString(),
    }, conversationId);

    try {
      // Use aggregation pipeline to calculate tokens and check limits atomically
      const result = await ReactorConversationModel.aggregate([
        {
          $match: {
            _id: new ObjectId(conversationId),
            user: this.context.user._id,
          },
        },
        {
          $addFields: {
            // Calculate total tokens for all messages in history
            // Includes content, tool_calls arguments, tool_results, thinking
            calculatedTokenCount:
              ReactorConversationService.tokenCountAggregationExpression,
          },
        },
      ]).exec();

      if (!result || result.length === 0) {
        throw new Error("Conversation not found");
      }

      const conversationData = result[0];
      const existingTokenCount = conversationData.tokenCount || 0;
      const heuristicTokens = Math.ceil(
        conversationData.calculatedTokenCount || 0
      );
      // Preserve existing higher token count (e.g. from provider) so heuristic does not underestimate
      const calculatedTokens = Math.max(existingTokenCount, heuristicTokens);
      const maxTokens = await this.resolveEnforcedMaxTokens(
        {
          maxTokens: conversationData.maxTokens,
          modelId: conversationData.modelId,
          providerId: conversationData.providerId,
        },
        conversationId,
      );
      const percentageUsed = (calculatedTokens / maxTokens) * 100;

      const exceedsLimit = calculatedTokens >= maxTokens;
      const shouldTruncate =
        calculatedTokens >=
        maxTokens * TOKEN_LIMITS.TRUNCATION_THRESHOLD_MULTIPLIER;

      // Atomically update the conversation with the new token count
      await ReactorConversationModel.findOneAndUpdate(
        {
          _id: conversationId,
          user: this.context.user._id,
        },
        {
          $set: {
            tokenCount: calculatedTokens,
            updated: new Date(),
          },
        },
        {
          new: true,
          runValidators: true,
        }
      ).exec();

      this.sessionLog("debug", "Token count and limits updated successfully", {
        conversationId,
        calculatedTokens,
        maxTokens,
        exceedsLimit,
        shouldTruncate,
        percentageUsed,
        userId: this.context.user?._id,
      }, conversationId);

      return {
        currentTokens: calculatedTokens,
        maxTokens,
        exceedsLimit,
        shouldTruncate,
        percentageUsed,
      };
    } catch (error: any) {
      this.sessionLog("error", "Error updating token count and checking limits", {
        conversationId,
        userId: this.context.user?._id,
        error: error.message,
      }, conversationId);
      throw new Error(
        `Failed to update token count and check limits: ${error.message}`
      );
    }
  }

  /**
   * Truncate conversation history to stay within token limits
   * This method removes older messages while preserving system messages and recent context
   * Removed messages are stored in truncatedHistory for analysis
   */
  private async truncateConversationHistory(
    conversationId: string,
    targetTokens: number
  ): Promise<{
    removedMessages: number;
    remainingTokens: number;
    movedToTruncated: number;
  }> {
    this.sessionLog("debug", "Truncating conversation history", {
      conversationId,
      targetTokens,
      userId: this.context.user?._id,
      timestamp: new Date().toISOString(),
    }, conversationId);

    const conversation = await ReactorConversationModel.findOne({
      _id: conversationId,
      user: this.context.user,
    })
      .populate("user", "firstName lastName email avatar")
      .exec();

    if (!conversation) {
      this.sessionLog("error", "Conversation not found during history truncation", {
        conversationId,
        userId: this.context.user?._id,
      }, conversationId);
      throw new Error("Conversation not found");
    }

    // Validate the conversation before truncation
    this.validateConversationDocument(
      conversation,
      "truncateConversationHistory",
      "before_truncation"
    );

    // Working set. The embedded array is retired, so the transcript this method reasons about
    // comes from the message store.
    const history: any[] = await this.loadActiveHistory(conversationId);
    // Only ever written back to Mongo (below). Under `postgres` the displacement is expressed as
    // `archived` rows instead, so this value is simply not consulted.
    const existingTruncatedHistory = conversation.truncatedHistory || [];
    let currentTokens = conversation.tokenCount || 0;
    let removedMessages = 0;
    let movedToTruncated = 0;

    // Keep system messages and recent messages, remove older user/assistant messages
    const systemMessages = history.filter((msg) => msg.role === "system");
    const nonSystemMessages = history.filter((msg) => msg.role !== "system");

    // Calculate tokens for system messages
    let systemTokens = 0;
    systemMessages.forEach((msg) => {
      systemTokens += this.estimateHistoryItemTokens(msg as ReactorConversationHistoryItem);
    });

    // If system messages alone exceed the limit, we have a problem
    if (systemTokens > targetTokens) {
      this.context.warn(
        `System messages exceed token limit for conversation ${conversationId}`,
        { systemTokens, targetTokens }
      );
      return {
        removedMessages: 0,
        remainingTokens: systemTokens,
        movedToTruncated: 0,
      };
    }

    // Keep the latest request, the newest step and as much recent work as fits; archive the
    // rest in whole steps and turns. See `planHistoryReduction` for the rules. The previous
    // selection kept a contiguous suffix and then dropped leading non-user messages, which in a
    // long tool-using turn archived the request and the in-flight tool calls along with
    // everything else.
    const plan = planHistoryReduction(
      nonSystemMessages,
      targetTokens - systemTokens,
      (message) => this.estimateHistoryItemTokens(message as ReactorConversationHistoryItem),
    );
    const archivedNonSystemMessages: any[] = plan.archive;
    const tokensUsed = systemTokens + plan.keptTokens;
    removedMessages = plan.archive.length;
    movedToTruncated = plan.archive.length;
    if (plan.overBudget) {
      this.sessionLog("warn", "Truncation kept the latest request and step, which exceed the target on their own", {
        conversationId,
        targetTokens,
        keptTokens: tokensUsed,
      }, conversationId);
    }

    // The kept set needs no bookkeeping: the store's active set is everything not archived, and the
    // displacement is expressed by id below, so the retained transcript is implied. The combined
    // count is retained only for the log line.
    const messagesToMove = archivedNonSystemMessages;
    const updatedTruncatedHistory = [
      ...existingTruncatedHistory,
      ...messagesToMove,
    ];

    // Persist the displacement in the message store: the displaced messages become `archived`,
    // which is exactly what `truncatedHistory` meant for them. The embedded arrays are not written
    // — they are retired. The set is addressed by id rather than by a seq boundary on purpose — a
    // boundary would also archive the system prompt, and truncation keeps system messages.
    const truncationUpdate: any = {
      tokenCount: tokensUsed,
      updated: new Date(),
    };

    await ReactorConversationModel.findOneAndUpdate(
      { _id: conversationId },
      truncationUpdate,
      { new: true }
    ).exec();

    await this.mirrorArchivedMessages(conversationId, messagesToMove, "truncated");
    if (messagesToMove.length > 0) await this.resetPromptCache(conversationId, "truncated");

    this.sessionLog("info", `Truncated conversation ${conversationId}`, {
      originalTokens: currentTokens,
      remainingTokens: tokensUsed,
      removedMessages,
      movedToTruncated,
      totalTruncatedMessages: updatedTruncatedHistory.length,
      targetTokens,
    }, conversationId);

    return {
      removedMessages,
      remainingTokens: tokensUsed,
      movedToTruncated,
    };
  }

  /**
   * Generate a compaction summary by asking the LLM to summarize a set of
   * conversation messages. Uses the same provider and model as the conversation.
   *
   * `previousSummaries` are the summaries the new one replaces, so a summary carries everything
   * before it rather than only the messages archived this time. `maxTokens` is the session's
   * context window, which bounds the transcript.
   */
  private async generateCompactionSummary(
    conversation: any,
    messagesToSummarize: ReactorConversationHistoryItem[],
    options: { previousSummaries?: string[]; maxTokens?: number | null } = {},
  ): Promise<string> {
    // Bounded in total, with images and binary data replaced by notes. It used to be capped per
    // message only, so 441 messages made a 1.3M-character request, and tool results went in
    // verbatim — including a PNG read as text.
    const transcript = buildCompactionTranscript(
      messagesToSummarize,
      options.previousSummaries || [],
      compactionTranscriptCharBudget(options.maxTokens ?? conversation?.maxTokens),
    );

    // Resolve via the single resolver so the compaction call cannot diverge from
    // the conversation's authoritative provider (previously fell back to 'google').
    const persona = await this.personaProvider.getPersona(conversation.personaId);
    const provider = await this.resolveConversationProvider(
      conversation?._id ? String(conversation._id) : undefined,
      persona,
      undefined,
      conversation.providerId || undefined
    );
    // The session's model, as `sendMessage` resolves it. The persona's own model is only the
    // default for a new session: sending it here asked the session's provider for a model it
    // does not serve (a Bedrock session's summary went out as `gemini-2.5-pro`), so the summary
    // failed and every compaction fell back to truncation.
    const modelId = conversation.modelId || persona.modelId;
    const tempConversationId = new ObjectId();

    // Build a minimal persona for the summary call. Its system prompt is the summarizer's
    // instructions: providers that send the system prompt as a request field never see a
    // `system` turn in the history, so the instructions in the temporary conversation below
    // did not reach them, and the model summarised under the persona's own prompt.
    const basePersona = toRequestPersona(persona, { modelId, providerId: provider });
    let summaryPersona: IAIPersona = {
      ...basePersona,
      prompts: {
        ...(basePersona.prompts || {}),
        system: { ...((basePersona.prompts as any)?.system || {}), content: COMPACTION_SUMMARY_PROMPT },
      },
      tools: [],
      macros: [],
      resources: [],
    } as IAIPersona;

    // Create a temporary conversation for the summary LLM call
    const tempConversation = new ReactorConversationModel({
      _id: tempConversationId,
      personaId: conversation.personaId,
      user: this.context.user,
      // Owning client (WP-B2) — this throwaway summary session is deleted below,
      // but it must not read as unowned while it exists.
      clientKey: this.context?.partner?.key ?? undefined,
      modelId,
      providerId: provider,
      history: [
        {
          id: new ObjectId(),
          role: 'system',
          content: COMPACTION_SUMMARY_PROMPT,
          timestamp: new Date(),
          tool_results: [],
        },
      ],
      vars: {},
      meta: { title: 'Compaction Summary' },
      macros: [],
      tools: [],
      started: new Date(),
      toolApprovalMode: 'prompt',
    });
    await tempConversation.save();

    try {
      // Resolve credentials for the provider
      const resolvedCreds = await this.providerService.resolveProviderCredentials(
        provider,
        summaryPersona.config,
      );
      summaryPersona = withResolvedCredentials(summaryPersona, resolvedCreds);

      const response = await this.executeProviderChat(
        provider,
        tempConversationId.toString(),
        summaryPersona,
        {
          personaId: conversation.personaId,
          chatSessionId: tempConversationId.toString(),
          message: `Please summarize the following conversation transcript:\n\n${transcript}`,
          role: 'user',
          streamingMode: StreamingMode.NONE,
          oneShot: true,
        },
      );

      const content = response?.choices?.[0]?.message?.content
        || response?.content
        || '';

      if (!content || content.length < 50) {
        throw new Error('LLM returned an insufficient summary');
      }

      return content;
    } finally {
      // Always clean up the temporary conversation
      await ReactorConversationModel.deleteOne({ _id: tempConversationId }).exec();
      // The temporary summary conversation is exempt from the strip policy (it persists its own
      // history array so that array can be read back), so rows CAN exist for it. Remove them with
      // the document.
      await this.mirrorDeletedConversation(tempConversationId.toString());
    }
  }

  /**
   * Auto-compact a conversation by asking the LLM to summarize older messages,
   * archiving them to truncatedHistory, and replacing them with a summary.
   * Falls back to dumb truncation if the LLM summary call fails.
   */
  private async compactConversationHistory(
    conversationId: string,
    currentTokens: number,
    maxTokens: number,
    streamingMode: StreamingMode = StreamingMode.NONE,
  ): Promise<{
    success: boolean;
    messagesArchived: number;
    tokensBefore: number;
    tokensAfter: number;
    usedFallback: boolean;
  }> {
    const ids = { sessionId: conversationId, conversationId };
    const isStreaming = streamingMode === StreamingMode.SSE;
    const percentageUsed = Math.round(currentTokens / maxTokens * 100);

    this.sessionLog("info", "Starting auto-compaction", {
      conversationId, currentTokens, maxTokens, percentageUsed,
    }, conversationId);

    // ── SSE: compaction_start ──
    if (isStreaming) {
      try {
        const startEvent = StreamingEventFactory.createCompactionStartEvent(
          `Context window at ${percentageUsed}% capacity — compacting conversation`,
          currentTokens, maxTokens, percentageUsed, ids,
        );
        await this.streamingTransportManager.sendEventToSession(conversationId, startEvent);
      } catch (_) { /* best-effort */ }
    }

    const conversation = await ReactorConversationModel.findOne({
      _id: conversationId,
      user: this.context.user._id,
    }).exec();

    if (!conversation) {
      throw new Error(`Conversation ${conversationId} not found for compaction`);
    }

    // Working set — see the note in truncateConversationHistory. Compaction decides what to displace
    // from this, so it comes from the message store rather than any retired array.
    const history: any[] = await this.loadActiveHistory(conversationId);
    const targetTokens = maxTokens * TOKEN_LIMITS.COMPACTION_TARGET_MULTIPLIER;

    // Separate system messages from the rest. Earlier compaction summaries are system turns too,
    // but they are not kept: the new summary is written from them and replaces them, so a
    // transcript carries one summary however often it is compacted.
    const previousSummaryMessages = history.filter((msg) => isCompactionSummary(msg));
    const systemMessages = history.filter((msg) => msg.role === 'system' && !isCompactionSummary(msg));
    const nonSystemMessages = history.filter((msg) => msg.role !== 'system');

    let systemTokens = 0;
    systemMessages.forEach((msg) => {
      systemTokens += this.estimateHistoryItemTokens(msg as ReactorConversationHistoryItem);
    });

    if (systemTokens > targetTokens) {
      this.sessionLog("warn", "System messages exceed compaction target", {
        conversationId, systemTokens, targetTokens,
      }, conversationId);
      return { success: false, messagesArchived: 0, tokensBefore: currentTokens, tokensAfter: currentTokens, usedFallback: false };
    }

    // Keep the latest request, the newest step and as much recent work as fits, leaving room for
    // the summary (~2000 tokens). See `planHistoryReduction`: the previous selection could
    // archive the request and the in-flight tool calls, which no summary can repair.
    const summaryBudget = 2000;
    const keepBudget = targetTokens - systemTokens - summaryBudget;
    const plan = planHistoryReduction(
      nonSystemMessages,
      keepBudget,
      (msg) => this.estimateHistoryItemTokens(msg as ReactorConversationHistoryItem),
    );
    if (plan.overBudget) {
      this.sessionLog("warn", "Compaction kept the latest request and step, which exceed the target on their own", {
        conversationId, targetTokens, keptTokens: plan.keptTokens + systemTokens,
      }, conversationId);
    }

    const messagesToKeep = plan.keep;
    const messagesToArchive = plan.archive;

    if (messagesToArchive.length === 0) {
      this.sessionLog("info", "No messages to archive — skipping compaction", {
        conversationId,
      }, conversationId);
      return { success: true, messagesArchived: 0, tokensBefore: currentTokens, tokensAfter: currentTokens, usedFallback: false };
    }

    // ── Generate LLM summary ──
    let summary: string;
    let usedFallback = false;
    try {
      summary = await this.generateCompactionSummary(conversation, messagesToArchive as ReactorConversationHistoryItem[], {
        previousSummaries: previousSummaryMessages.map((msg) => String(msg.content || '')),
        maxTokens,
      });
    } catch (summaryError: any) {
      this.sessionLog("error", "Compaction summary generation failed, falling back to dumb truncation", {
        conversationId, error: summaryError.message,
      }, conversationId);

      // ── SSE: compaction_error ──
      if (isStreaming) {
        try {
          const errorEvent = StreamingEventFactory.createCompactionErrorEvent(
            `Summary generation failed: ${summaryError.message}. Falling back to truncation.`, ids,
          );
          await this.streamingTransportManager.sendEventToSession(conversationId, errorEvent);
        } catch (_) { /* best-effort */ }
      }

      // Fall back to dumb truncation
      await this.truncateConversationHistory(conversationId, targetTokens);
      const afterConv = await ReactorConversationModel.findById(conversationId).lean().exec();
      const tokensAfter = (afterConv as any)?.tokenCount || 0;

      if (isStreaming) {
        try {
          const completeEvent = StreamingEventFactory.createCompactionCompleteEvent(
            currentTokens, tokensAfter, maxTokens, messagesToArchive.length, true, ids,
          );
          await this.streamingTransportManager.sendEventToSession(conversationId, completeEvent);
        } catch (_) { /* best-effort */ }
      }

      return { success: true, messagesArchived: messagesToArchive.length, tokensBefore: currentTokens, tokensAfter, usedFallback: true };
    }

    // ── SSE: compaction_progress ──
    if (isStreaming) {
      try {
        const progressEvent = StreamingEventFactory.createCompactionProgressEvent(
          messagesToArchive.length, ids,
        );
        await this.streamingTransportManager.sendEventToSession(conversationId, progressEvent);
      } catch (_) { /* best-effort */ }
    }

    // Build the summary system message
    const summaryMessage = {
      id: new ObjectId(),
      role: 'system',
      content: `${COMPACTION_SUMMARY_MARKER} - ${new Date().toISOString()}]\n\n${summary}\n\n---\n[${messagesToArchive.length} earlier messages were archived and replaced with this summary.]`,
      timestamp: new Date(),
      tool_results: [],
    };

    // Persist the displacement in the message store: place the summary ahead of the oldest active
    // message, then archive the displaced messages and the summaries it replaces, so the model's
    // context reads `[system…, summary, …kept]`. The embedded arrays are not written — they are
    // retired.
    const compactionUpdate: any = { updated: new Date() };

    const updatedConversation = await ReactorConversationModel.findOneAndUpdate(
      { _id: conversationId },
      compactionUpdate,
      { new: true },
    ).exec();

    // Order matters, and it is summary first. Archiving first and then failing to write the
    // summary left the displaced messages archived with nothing in their place: their content
    // was gone from the model's context. Written first, the summary lands ahead of the oldest
    // active message, which is ahead of everything kept; if the archive then fails, the model
    // sees the summary and the messages it covers, which costs tokens but loses nothing.
    const summaryWritten = await this.mirrorCompactionSummary(conversationId, summaryMessage);
    if (!summaryWritten) {
      this.sessionLog("error", "Compaction summary was not stored; nothing was archived", {
        conversationId, messagesToArchive: messagesToArchive.length,
      }, conversationId);
      return { success: false, messagesArchived: 0, tokensBefore: currentTokens, tokensAfter: currentTokens, usedFallback: false };
    }
    await this.mirrorArchivedMessages(conversationId, [...messagesToArchive, ...previousSummaryMessages], "compacted");
    await this.resetPromptCache(conversationId, "compacted");

    // Recalculate token count with forceReset=true so the reduced history is reflected
    const tokensAfter = await this.updateConversationTokenCount(conversationId, undefined, true);

    this.sessionLog("info", "Compaction complete", {
      conversationId,
      tokensBefore: currentTokens,
      tokensAfter,
      messagesArchived: messagesToArchive.length,
      messagesKept: messagesToKeep.length + systemMessages.length + 1,
    }, conversationId);

    // ── SSE: compaction_complete ──
    if (isStreaming) {
      try {
        const completeEvent = StreamingEventFactory.createCompactionCompleteEvent(
          currentTokens, tokensAfter, maxTokens, messagesToArchive.length, false, ids,
        );
        await this.streamingTransportManager.sendEventToSession(conversationId, completeEvent);
      } catch (_) { /* best-effort */ }
    }

    return {
      success: true,
      messagesArchived: messagesToArchive.length,
      tokensBefore: currentTokens,
      tokensAfter,
      usedFallback: false,
    };
  }

  /**
   * Get the complete conversation history including truncated messages
   *
   * This method retrieves both active and truncated conversation history,
   * providing comprehensive statistics and chronologically ordered messages.
   * Useful for analysis, debugging, or displaying full conversation context.
   *
   * @param chatSessionId - The conversation ID to retrieve history for
   *
   * @returns Promise resolving to comprehensive history data
   * @returns returns.fullHistory - All messages sorted chronologically
   * @returns returns.activeHistory - Currently active messages in conversation
   * @returns returns.truncatedHistory - Messages that were truncated due to token limits
   * @returns returns.statistics - Detailed statistics about message and token counts
   *
   * @throws {Error} When conversation not found or permission denied
   *
   * @example
   * ```typescript
   * const history = await service.getFullConversationHistory("session123");
   *
   * console.log(`Total messages: ${history.statistics.totalMessages}`);
   * console.log(`Active: ${history.statistics.activeMessages}`);
   * console.log(`Truncated: ${history.statistics.truncatedMessages}`);
   *
   * // Display all messages in chronological order
   * history.fullHistory.forEach(msg => {
   *   console.log(`${msg.role}: ${msg.content}`);
   * });
   * ```
   *
   * @remarks
   * - Messages are sorted chronologically across both active and truncated history
   * - Token counts are calculated for both active and truncated portions
   * - Useful for conversation analysis and debugging token management
   *
   * @since 1.0.0
   */
  async getFullConversationHistory(chatSessionId: string): Promise<{
    fullHistory: ReactorConversationHistoryItem[];
    activeHistory: ReactorConversationHistoryItem[];
    truncatedHistory: ReactorConversationHistoryItem[];
    statistics: {
      totalMessages: number;
      activeMessages: number;
      truncatedMessages: number;
      totalTokens: number;
      activeTokens: number;
      truncatedTokens: number;
    };
  }> {
    // Validate chatSessionId
    this.validateChatSessionId(chatSessionId, "getFullConversationHistory");

    this.context.debug("Getting full conversation history", {
      chatSessionId,
      userId: this.context.user?._id,
      timestamp: new Date().toISOString(),
    });

    const conversation = await ReactorConversationModel.findOne({
      _id: chatSessionId,
      user: this.context.user,
    })
      .populate("user", "firstName lastName email avatar")
      .exec();

    if (!conversation) {
      this.context.error(
        "Conversation not found during getFullConversationHistory",
        {
          chatSessionId,
          userId: this.context.user?._id,
        }
      );
      throw new Error(
        `Chat session with id ${chatSessionId} not found or you do not have permission to access it.`
      );
    }

    // Validate the conversation before retrieving full history
    this.validateConversationDocument(
      conversation,
      "getFullConversationHistory",
      "before_retrieval"
    );

    // The full history comes from the message store: active messages are the un-archived rows and
    // 'truncated' history is the archived rows — exactly the split Mongo used to express as
    // `history` / `truncatedHistory`. getAllArchivedMessages is deliberately unbounded: the
    // full-read contract must not inherit the 500-row window cap.
    let activeHistory: any[] = [];
    let truncatedHistory: any[] = [];

    const store = this.getMessageStore();
    if (store) {
      try {
        const [activeRows, archivedRows] = await Promise.all([
          store.getActiveMessages(chatSessionId),
          store.getAllArchivedMessages(chatSessionId),
        ]);
        activeHistory = store.toMessages(activeRows);
        truncatedHistory = store.toMessages(archivedRows);
      } catch (error) {
        (this.context as any)?.warn?.(
          "Full conversation history read from the message store failed",
          {
            chatSessionId,
            error: error instanceof Error ? error.message : String(error),
          }
        );
      }
    }

    // Combine histories in chronological order based on timestamp
    const allMessages = [...activeHistory, ...truncatedHistory];
    const sortedHistory = allMessages.sort((a, b) => {
      const timeA = new Date(a.timestamp).getTime();
      const timeB = new Date(b.timestamp).getTime();
      return timeA - timeB;
    });

    // Calculate token statistics
    const calculateTokens = (
      messages: ReactorConversationHistoryItem[]
    ): number => {
      return messages.reduce((total, msg) => {
        return total + this.estimateHistoryItemTokens(msg);
      }, 0);
    };

    const activeTokens = calculateTokens(activeHistory);
    const truncatedTokens = calculateTokens(truncatedHistory);
    const totalTokens = activeTokens + truncatedTokens;

    return {
      fullHistory: sortedHistory,
      activeHistory,
      truncatedHistory,
      statistics: {
        totalMessages: allMessages.length,
        activeMessages: activeHistory.length,
        truncatedMessages: truncatedHistory.length,
        totalTokens,
        activeTokens,
        truncatedTokens,
      },
    };
  }

  /**
   * Manually trigger conversation compaction (public API for GraphQL).
   * Determines current token state and delegates to compactConversationHistory.
   */
  async compactConversation(chatSessionId: string): Promise<{
    success: boolean;
    messagesArchived: number;
    tokensBefore: number;
    tokensAfter: number;
    usedFallback: boolean;
    error?: string;
  }> {
    try {
      const conversation = await ReactorConversationModel.findOne({
        _id: chatSessionId,
        user: this.context.user._id,
      }).exec();

      if (!conversation) {
        return { success: false, messagesArchived: 0, tokensBefore: 0, tokensAfter: 0, usedFallback: false, error: 'Conversation not found' };
      }

      const currentTokens = conversation.tokenCount || 0;
      // Backfill through the shared helper rather than substituting 200 000 here:
      // a manual compaction on an unbudgeted conversation must use (and record) the
      // model's real window.
      const maxTokens = await this.resolveEnforcedMaxTokens(
        conversation as any,
        chatSessionId,
      );

      // Determine streaming mode — send SSE events if a transport is connected
      let streamingMode = StreamingMode.NONE;
      try {
        const sessionId = this.streamingSessionManager.getSessionId(chatSessionId);
        if (sessionId && await this.streamingTransportManager.hasTransport(sessionId)) {
          streamingMode = StreamingMode.SSE;
        }
      } catch (_) { /* no SSE — that's fine */ }

      const result = await this.compactConversationHistory(
        chatSessionId, currentTokens, maxTokens, streamingMode,
      );

      return result;
    } catch (err: any) {
      this.sessionLog("error", "Manual compaction failed", {
        chatSessionId, error: err.message,
      }, chatSessionId);
      return { success: false, messagesArchived: 0, tokensBefore: 0, tokensAfter: 0, usedFallback: false, error: err.message };
    }
  }

  /**
   * Clear the truncated history for a conversation
   * This can be used for cleanup or when you want to free up storage
   */
  async clearTruncatedHistory(chatSessionId: string): Promise<{
    clearedMessages: number;
    clearedTokens: number;
  }> {
    // Validate chatSessionId
    this.validateChatSessionId(chatSessionId, "clearTruncatedHistory");

    this.context.debug("Clearing truncated history", {
      chatSessionId,
      userId: this.context.user?._id,
      timestamp: new Date().toISOString(),
    });

    const conversation = await ReactorConversationModel.findOne({
      _id: chatSessionId,
      user: this.context.user,
    })
      .populate("user", "firstName lastName email avatar")
      .exec();

    if (!conversation) {
      this.context.error(
        "Conversation not found during clearTruncatedHistory",
        {
          chatSessionId,
          userId: this.context.user?._id,
        }
      );
      throw new Error(
        `Chat session with id ${chatSessionId} not found or you do not have permission to access it.`
      );
    }

    // Validate the conversation before clearing truncated history
    this.validateConversationDocument(
      conversation,
      "clearTruncatedHistory",
      "before_clear"
    );

    const truncatedHistory = conversation.truncatedHistory || [];
    const clearedTokens = truncatedHistory.reduce((total, msg) => {
      return total + this.estimateHistoryItemTokens(
        msg as ReactorConversationHistoryItem
      );
    }, 0);

    await ReactorConversationModel.findOneAndUpdate(
      { _id: chatSessionId },
      {
        truncatedHistory: [],
        updated: new Date(),
      },
      { new: true }
    ).exec();

    this.context.info(
      `Cleared truncated history for conversation ${chatSessionId}`,
      {
        clearedMessages: truncatedHistory.length,
        clearedTokens,
      }
    );

    return {
      clearedMessages: truncatedHistory.length,
      clearedTokens,
    };
  }



  async rateMessage(chatSessionId: string, messageId: string, rating: string): Promise<any> {
    // NOTE (Phase 3): this method previously delegated to an undeclared
    // `this.storage` (loadSession/saveSession), which does not exist on this
    // class — so it threw unconditionally, under mongo *and* postgres. It is
    // rewritten against the conversation model (as every other method in this
    // class is) and paired with a mirror so a rating is visible under both
    // message sources.
    const session = await ReactorConversationModel.findOne({ _id: chatSessionId }).exec();
    let ratedItem: any = null;
    if (!session) {
      throw new Error(`Session ${chatSessionId} not found`);
    }
    
    // The rating is written to the message row. The embedded array is retired, so a document-based
    // lookup would find nothing and the rating would be silently lost.
    const ratingStore = this.getMessageStore();
    if (ratingStore) {
      const rated = await ratingStore.setMessageRatingByMongoId(String(messageId), rating as any);
      if (rated > 0) {
        ratedItem = { id: messageId, rating };
      }
    }

    if (!ratedItem) {
      throw new Error(`Message ${messageId} not found in session ${chatSessionId}`);
    }

    return session;
  }

  async patchSystemPrompt(chatSessionId: string, systemPrompt: string): Promise<any> {
    // NOTE (Phase 3): like `rateMessage`, this previously used an undeclared
    // `this.storage` and threw unconditionally. Rewritten against the model, and
    // mirrored so an edited system prompt is visible under both sources.
    const session = await ReactorConversationModel.findById(chatSessionId).exec();
    if (!session) {
      throw new Error(`Session ${chatSessionId} not found`);
    }

    let appendedSystemItem: any = null;
    
    // Update the persona in the session state. `persona` is not declared on the
    // conversation schema (only `personaId` is), so this is cast; the effective
    // part of a system-prompt edit is the history message updated below.
    const sessionAsAny = session as any;
    if (!sessionAsAny.persona) {
      sessionAsAny.persona = {};
    }
    sessionAsAny.persona.persona = systemPrompt;

    // The system message lives in a row, not the retired array. Update it there and learn whether
    // one existed, so the same "edit or append" decision is preserved.
    const promptStore = this.getMessageStore();
    if (promptStore) {
      const changed = await promptStore.setSystemMessageContent(chatSessionId, systemPrompt);
      if (changed === 0) {
        // No system row yet: append one.
        appendedSystemItem = {
          id: new ObjectId(),
          role: 'system',
          content: systemPrompt,
          timestamp: new Date(),
          tool_results: [],
        };
      }
    }

    if (appendedSystemItem) {
      await this.mirrorAppendedMessage(chatSessionId, appendedSystemItem);
    }
    
    return session;
  }

  async setChatToolApprovalMode(
    chatSessionId: string,
    toolApprovalMode: ToolApprovalMode
  ): Promise<any> {
    // Validate chatSessionId
    this.validateChatSessionId(chatSessionId, "setChatToolApprovalMode");

    this.sessionLog("info", "Setting tool approval mode", {
      chatSessionId,
      toolApprovalMode,
      userId: this.context.user?._id,
    }, chatSessionId);

    // load the chat session
    const chatState = await ReactorConversationModel.findOneAndUpdate(
      { _id: chatSessionId, user: this.context.user },
      { toolApprovalMode },
      { new: true }
    ).exec();

    if (!chatState) {
      throw new Error(
        `Chat session with id ${chatSessionId} not found or you do not have permission to modify it.`
      );
    }

    return chatState;
  }

  async updateChatTools(
    chatSessionId: string,
    toolNames: string[]
  ): Promise<any> {
    this.validateChatSessionId(chatSessionId, "updateChatTools");

    this.sessionLog("info", "Updating session tools", {
      chatSessionId,
      toolNames,
      userId: this.context.user?._id,
    }, chatSessionId);

    const conversation = await ReactorConversationModel.findOne({
      _id: chatSessionId,
      user: this.context.user
    }).exec();

    if (!conversation) {
      throw new Error(
        `Chat session with id ${chatSessionId} not found or you do not have permission to modify it.`
      );
    }

    const personaLoader = this.resolvePersonaLoader();
    if (!personaLoader) {
      throw new Error("PersonaLoaderService is not available; cannot update session tools.");
    }

    const resolvedTools = personaLoader.resolveTools({ includes: toolNames });
    const resolvedMacros = personaLoader.resolveMacros({ includes: toolNames });

    // Apply the same environment/role gate as session creation: explicitly naming
    // a tool must not grant it.
    const toolConfig = this.resolveToolConfigService();
    const configuredMacros = toolConfig ? resolvedMacros.map((m: any) => toolConfig.getEffectiveMacro(m)) : resolvedMacros;
    const configuredTools = toolConfig ? resolvedTools.map((t: any) => toolConfig.getEffectiveTool(t)) : resolvedTools;
    const policy = toolPolicyFromContext(this.context, { macros: configuredMacros });
    const dropped: { name?: string; reason?: string }[] = [];
    const tools = filterToolsForPolicy(configuredTools, policy, dropped);
    const macros = filterMacrosForPolicy(configuredMacros, policy, dropped);
    if (dropped.length > 0) {
      this.sessionLog("debug", `updateChatTools: ${dropped.length} requested tool(s) withheld (environment/role policy)`, { dropped }, chatSessionId);
    }

    conversation.tools = tools;
    conversation.macros = macros;
    await conversation.save();

    return conversation;
  }

  /**
   * Persist the side panel state for a chat session.
   * Only serializable metadata is stored (props are excluded).
   */
  async setSidePanelState(
    chatSessionId: string,
    sidePanelState: {
      items: { id: string; componentFqn: string; title: string; type: string; addedAt?: Date; addedBy?: string }[];
      activeItemId?: string;
      isOpen: boolean;
    }
  ): Promise<any> {
    this.validateChatSessionId(chatSessionId, "setSidePanelState");

    this.sessionLog("info", "Saving side panel state", {
      chatSessionId,
      itemCount: sidePanelState.items.length,
      userId: this.context.user?._id,
    }, chatSessionId);

    const chatState = await ReactorConversationModel.findOneAndUpdate(
      { _id: chatSessionId, user: this.context.user },
      { sidePanelState, updated: new Date() },
      { new: true }
    ).exec();

    if (!chatState) {
      throw new Error(
        `Chat session with id ${chatSessionId} not found or you do not have permission to modify it.`
      );
    }

    return chatState;
  }

  /**
   * Update the descriptive metadata (title, summary, tags, icon, colour) for a
   * conversation. Only the fields supplied are written, so a caller (most
   * commonly the `updateChatData` agent tool) can change a single field without
   * clobbering the rest.
   */
  async updateChatData(
    chatSessionId: string,
    data: UpdateChatDataInput
  ): Promise<any> {
    this.validateChatSessionId(chatSessionId, "updateChatData");

    const update: Record<string, any> = {};
    const changed: string[] = [];

    if (data) {
      if (typeof data.title === 'string') {
        const title = data.title.trim();
        if (title.length > 0) {
          update.title = title.substring(0, 120);
          changed.push('title');
        }
      }

      if (typeof data.summary === 'string') {
        const summary = data.summary.trim();
        if (summary.length > 0) {
          update.summary = summary.substring(0, 2000);
          changed.push('summary');
        }
      }

      if (Array.isArray(data.tags)) {
        // Normalise: trim, drop blanks, de-duplicate, and cap the list length.
        const tags = Array.from(
          new Set(
            data.tags
              .filter((tag): tag is string => typeof tag === 'string')
              .map((tag) => tag.trim())
              .filter((tag) => tag.length > 0)
          )
        );
        update.tags = tags.slice(0, 20);
        changed.push('tags');
      }

      if (typeof data.icon === 'string') {
        const icon = data.icon.trim();
        if (icon.length > 0) {
          update.icon = icon.substring(0, 60);
          changed.push('icon');
        }
      }

      if (typeof data.color === 'string') {
        const color = data.color.trim();
        if (color.length > 0) {
          update.color = color.substring(0, 32);
          changed.push('color');
        }
      }
    }

    if (changed.length === 0) {
      throw new Error(
        "No updatable fields supplied to updateChatData (expected one or more of: title, summary, tags, icon, color)."
      );
    }

    this.sessionLog("info", "Updating chat data", {
      chatSessionId,
      fields: changed,
      userId: this.context.user?._id,
    }, chatSessionId);

    const chatState = await ReactorConversationModel.findOneAndUpdate(
      { _id: chatSessionId, user: this.context.user },
      { $set: { ...update, updated: new Date() } },
      { new: true }
    ).exec();

    if (!chatState) {
      throw new Error(
        `Chat session with id ${chatSessionId} not found or you do not have permission to modify it.`
      );
    }

    // Return a plain object, not the Mongoose document. Spreading a document
    // yields only its internals ({ $__, _doc }), so a caller doing
    // `{ ...chatState }` would see every field as undefined.
    return typeof (chatState as any).toObject === 'function'
      ? (chatState as any).toObject()
      : chatState;
  }

  /**
   * Set the maximum number of auto tool call iterations for a conversation.
   * When set, the agent will pause after this many iterations and signal the client.
   */
  async setChatMaxToolIterations(
    chatSessionId: string,
    maxToolIterations: number
  ): Promise<any> {
    this.validateChatSessionId(chatSessionId, "setChatMaxToolIterations");

    this.sessionLog("info", "Setting max tool iterations", {
      chatSessionId,
      maxToolIterations,
      userId: this.context.user?._id,
    }, chatSessionId);

    if (maxToolIterations < 1) {
      throw new Error("maxToolIterations must be at least 1");
    }

    const chatState = await ReactorConversationModel.findOneAndUpdate(
      { _id: chatSessionId, user: this.context.user },
      { maxToolIterations, updated: new Date() },
      { new: true }
    ).exec();

    if (!chatState) {
      throw new Error(
        `Chat session with id ${chatSessionId} not found or you do not have permission to modify it.`
      );
    }

    return chatState;
  }

  /**
   * Continue tool execution after the agent paused due to reaching the max tool iteration limit.
   * Reloads the conversation, checks for pending tool_calls in the last assistant message,
   * and re-enters the tool execution loop respecting the (optionally updated) maxToolIterations.
   */
  async continueToolExecution(
    chatSessionId: string,
    personaId: string,
    maxToolIterations?: number,
    streamingMode?: StreamingMode,
  ): Promise<any> {
    this.validateChatSessionId(chatSessionId, "continueToolExecution");

    this.sessionLog("info", "Continuing tool execution", {
      chatSessionId,
      personaId,
      maxToolIterations,
      streamingMode,
      userId: this.context.user?._id,
    }, chatSessionId, personaId);

    // Guard against concurrent execution if the session is already processing
    const existingConv = await ReactorConversationModel.findOne({
      _id: chatSessionId,
      user: this.context.user,
    }).select('processing activeThinking').lean().exec();

    if (existingConv?.processing) {
      this.sessionLog("warn", "continueToolExecution called but conversation is already processing", {
        chatSessionId,
        personaId,
      }, chatSessionId, personaId);
      return {
        __typename: "ReactorChatMessage",
        id: new ObjectId().toString(),
        role: "assistant",
        content: "Tool execution is already in progress.",
        timestamp: new Date(),
        tool_calls: [],
        tool_results: [],
        tool_errors: [],
        sessionId: chatSessionId,
      };
    }

    // Optionally update maxToolIterations before resuming
    if (maxToolIterations != null && maxToolIterations >= 1) {
      await ReactorConversationModel.findOneAndUpdate(
        { _id: chatSessionId, user: this.context.user },
        { maxToolIterations, updated: new Date(), processing: false },
      ).exec();
    }

    // Dismiss any pending approval tasks in user queue since tool execution is resuming
    try {
      await TaskModel.updateMany(
        { instanceId: chatSessionId, status: 'pending', componentFqn: 'core.WorkflowTaskApproval@1.0.0' },
        { $set: { status: 'completed', completionDate: new Date(), percentComplete: 100 } }
      ).exec();
    } catch (taskCleanupErr: any) {
      this.sessionLog("warn", `Failed to resolve pending approval tasks on resume: ${taskCleanupErr.message}`, {
        chatSessionId,
      }, chatSessionId, personaId);
    }

    // Re-send an empty continuation message. sendMessage already handles
    // the AUTO tool execution loop and will run another batch of iterations
    // with the conversation's (potentially updated) maxToolIterations.
    return this.sendMessage({
      personaId,
      chatSessionId,
      message: 'Continue executing tool calls — the user has approved additional iterations.',
      resumeThinking: true,
      expectedThinkingTurnId: existingConv?.activeThinking?.turnId,
      role: 'user',
      streamingMode: streamingMode || StreamingMode.NONE,
    });
  }

  /**
   * Updates the execution status of a specific tool call within an assistant message in conversation history.
   *
   * @param chatSessionId - The conversation ID
   * @param toolCallId - The tool call ID (e.g. call_xyz)
   * @param status - The new status ('pending' | 'running' | 'success' | 'error')
   */
  async updateToolCallStatus(
    chatSessionId: string,
    toolCallId: string,
    status: 'pending' | 'running' | 'success' | 'error'
  ): Promise<void> {
    if (!chatSessionId || !toolCallId) return;
    try {
      // The tool call lives on a message row, not the retired embedded array — an arrayFilters
      // update would match nothing. The mirror is the write.
      await this.mirrorToolCallStatus(chatSessionId, toolCallId, status);
    } catch (e: any) {
      this.context.error(`Failed to update tool call status for ${toolCallId} in session ${chatSessionId}: ${e.message}`);
    }
  }

  /**
   * The AUTO loop's per-iteration interrupt gate.
   *
   * Returns the ledger's verdict and reports a discarded leftover at WARN. Kept as a
   * method rather than inlined in the loop so the two halves of the invariant can be
   * asserted without standing up a provider, a transport and a database:
   *
   *   - an interrupt stamped with THIS turn's epoch stops the turn;
   *   - an interrupt stamped with any other epoch is reported and ignored.
   *
   * The second case is the regression. Before epochs existed this branch did not exist
   * at all, because "is a flag set?" has no notion of which turn set it.
   */
  private takeTurnInterrupt(
    conversationId: string,
    turnEpoch: number,
    personaId?: string
  ): IInterruptVerdict {
    const verdict = ReactorConversationService.turnInterrupts.verdict(conversationId, turnEpoch);

    if (verdict.discarded) {
      // Reported at WARN because it is a dropped user action, and because the only
      // previous symptom of this state was a turn that silently executed nothing.
      this.sessionLog(
        "warn",
        `[sendMessage] AUTO mode: ignoring an interrupt that belongs to an earlier turn (epoch ${verdict.discarded.epoch}, this turn is epoch ${turnEpoch}) — this turn's tool calls are dispatched normally`,
        {
          conversationId,
          discardedReason: verdict.discarded.reason || null,
          discardedEpoch: verdict.discarded.epoch,
          discardedRequestedAt: new Date(verdict.discarded.requestedAt).toISOString(),
          turnEpoch,
        },
        conversationId,
        personaId
      );
    }

    return verdict;
  }

  /**
   * Say, at WARN, exactly which tool calls are being thrown away and why.
   *
   * Called from every path that ends a turn with a call neither executed nor answered:
   * the interrupt break, and the abort that any throw inside a batch causes. Without it
   * those calls leave no trace whatsoever — which is the "no dispatch trace" in ticket
   * REACTORY-302016408/20261104/2715764250, where two `listSupportTickets` calls were
   * persisted at 06:39:19.060 and answered by nothing.
   *
   * Returns the rendered description so the caller can reuse the same `toolCallIds` in
   * the accompanying summary line instead of recomputing them.
   */
  private reportAbandonedToolCalls(args: {
    conversationId: string;
    personaId?: string;
    toolCalls: any[] | null | undefined;
    iteration: number;
    turnEpoch?: number;
    reason?: string | null;
    cause?: string | null;
  }): { message: string; meta: Record<string, unknown> } {
    const described = describeAbandonedToolCalls(args.toolCalls, args.iteration);

    this.sessionLog(
      "warn",
      args.cause ? `${described.message} (cause: ${args.cause})` : described.message,
      {
        ...described.meta,
        conversationId: args.conversationId,
        turnEpoch: args.turnEpoch ?? null,
        reason: args.reason ?? null,
        cause: args.cause ?? null,
      },
      args.conversationId,
      args.personaId
    );

    return described;
  }

  /**
   * Open a turn's interrupt epoch and report any interrupt left over from a turn that
   * is already over.
   *
   * Called exactly ONCE per turn, from `sendMessageUnlocked` — either at entry (when the
   * conversation id is already known) or, for the first message of a new conversation,
   * on the id the conversation was just created with. The "exactly once" matters: a
   * second epoch inside the same turn would leave an interrupt raised during the first
   * half of the turn stamped with an epoch no loop is using, i.e. silently ignored — the
   * mirror image of the bug being fixed here.
   *
   * A leftover is discarded and reported at WARN rather than carried forward. Before
   * this existed it was neither: it stayed armed, and the next turn's first loop
   * iteration broke on it before classifying a single tool call.
   */
  private beginTurnInterruptEpoch(conversationId: string, personaId?: string): number {
    const { epoch, discarded } = ReactorConversationService.turnInterrupts.beginTurn(conversationId);

    if (discarded) {
      this.sessionLog(
        "warn",
        `[sendMessage] Discarding an interrupt left over from an earlier turn — it was requested ${Date.now() - discarded.requestedAt}ms ago for turn epoch ${discarded.epoch}, this turn is epoch ${epoch}. It cannot stop this turn.`,
        {
          conversationId,
          discardedReason: discarded.reason || null,
          discardedEpoch: discarded.epoch,
          discardedRequestedAt: new Date(discarded.requestedAt).toISOString(),
          turnEpoch: epoch,
        },
        conversationId,
        personaId
      );
    }

    return epoch;
  }

  /**
   * Interrupts an in-progress auto tool execution loop.
   * Sets an interrupt flag so the server-side tool loop breaks at the next
   * iteration boundary, persists a summary message, and notifies the client via SSE.
   *
   * The flag is stamped with the epoch of the turn running at THIS moment, and the
   * AUTO loop honours it only when its own epoch matches. That is what stops an
   * interrupt which arrives while nothing is looping from surviving into, and
   * silently disarming, the next turn (ticket
   * REACTORY-302016408/20261104/2715764250). If no turn is running there is nothing
   * to stop, and the request is recorded rather than queued for a turn that never
   * asked for it.
   */
  async interruptToolExecution(
    chatSessionId: string,
    personaId: string,
    reason?: string
  ): Promise<any> {
    this.validateChatSessionId(chatSessionId, "interruptToolExecution");

    this.sessionLog("info", "Interrupting tool execution", {
      chatSessionId,
      personaId,
      reason,
      userId: this.context.user?._id,
    }, chatSessionId, personaId);

    // Record the interrupt, stamped with the epoch of the turn running right now.
    //
    // The stamp is taken here, synchronously, before any of the awaits below: the
    // remaining work (clearing `processing`, cancelling approval tasks, SSE, the
    // persisted notice) can take hundreds of milliseconds, and the turn this request
    // was aimed at is the one that was running when the user asked — not whichever
    // turn happens to be running when this method finally returns.
    const interruptRecord = ReactorConversationService.turnInterrupts.request(chatSessionId, reason);
    if (interruptRecord.epoch === 0) {
      // No turn has ever opened an epoch for this conversation, so no AUTO loop can be
      // inside a matching epoch. Say so instead of leaving a flag that will be
      // discarded at the next turn's start with no explanation of where it came from.
      this.sessionLog("warn", "Interrupt requested while no turn is running — recorded, and it cannot stop a future turn", {
        chatSessionId,
        personaId,
        reason,
      }, chatSessionId, personaId);
    }

    // Clear processing flag immediately.
    //
    // The document returned is the PRE-update one (mongoose's default), and the $set
    // does not touch thinkingTurnLock, so it carries the descriptor this interrupt
    // was aimed at. That is what the leaked-lock check below reads — no second read.
    const interrupted: any = await ReactorConversationModel.findOneAndUpdate(
      { _id: chatSessionId },
      { $set: { processing: false, updated: new Date() } }
    ).exec();

    // Release a durable turn lock this worker owns but no turn is holding any more.
    //
    // The interrupt deliberately does not clear thinkingTurnLock: the running turn is
    // supposed to release it in its `finally` once it observes the interrupt. When the
    // turn is already gone from this process (no active turn, and its token is no
    // longer live here — e.g. the end of the turn returned through a path that leaked
    // the lock), that release never comes and the conversation stays locked for
    // everyone. Only a lock this worker owns AND does not hold a live token for is
    // released: a turn that is still running — including another worker's — is never
    // disturbed. See docs/thinking-effort/10-operations-runbook.md.
    if (!ReactorConversationService.activeTurns.has(chatSessionId)) {
      try {
        const leaked = await releaseLeakedThinkingTurn(this.context, chatSessionId, interrupted?.thinkingTurnLock);
        if (leaked.released) {
          this.sessionLog(
            "warn",
            "Released a durable thinking turn lock this worker owned but no turn was holding it any more",
            { chatSessionId, personaId, lockToken: leaked.token, proof: leaked.proof, reason },
            chatSessionId,
            personaId
          );
        }
      } catch (lockReleaseError: any) {
        // Best-effort: an interrupt must still clear processing and notify the client.
        this.sessionLog(
          "warn",
          `Could not release a leaked thinking turn lock while interrupting: ${lockReleaseError?.message}`,
          { chatSessionId, personaId },
          chatSessionId,
          personaId
        );
      }
    }

    // Cancel any pending approval tasks in user queue
    try {
      await TaskModel.updateMany(
        { instanceId: chatSessionId, status: 'pending', componentFqn: 'core.WorkflowTaskApproval@1.0.0' },
        { $set: { status: 'cancelled', completionDate: new Date(), percentComplete: 100 } }
      ).exec();
    } catch (taskCancelErr: any) {
      this.sessionLog("warn", `Failed to cancel pending approval tasks on interrupt: ${taskCancelErr.message}`, {
        chatSessionId,
      }, chatSessionId, personaId);
    }

    // Send an SSE event to the client immediately
    if (await this.streamingTransportManager.hasTransport(chatSessionId)) {
      const interruptEvent: InterruptedStreamingEvent = {
        type: StreamingEventType.INTERRUPTED,
        sessionId: chatSessionId,
        conversationId: chatSessionId,
        messageId: new ObjectId().toString(),
        timestamp: new Date(),
        data: {
          iterationsCompleted: 0, // actual count will be updated when loop exits
          reason,
        },
      };
      await this.streamingTransportManager.sendEventToSession(chatSessionId, interruptEvent);
    }

    // Persist a message indicating the interruption
    const interruptMessage = reason
      ? `Tool execution was interrupted by the user. Reason: ${reason}`
      : 'Tool execution was interrupted by the user.';

    // Per-item so the mirror can receive the same object as the fallback.
    const interruptHistoryItem = {
      id: new ObjectId(),
      role: 'assistant',
      content: interruptMessage,
      timestamp: new Date(),
    };

    const interruptHistoryItemUpdated = await ReactorConversationModel.findOneAndUpdate(
      { _id: chatSessionId },
      {
        $push: { history: interruptHistoryItem },
        $set: { updated: new Date() },
      },
      // Required by the mirror: it reads the persisted item, which needs the
      // `_id` Mongo assigns on write.
      { new: true }
    ).exec();

    await this.mirrorPersistedAppend(
      chatSessionId,
      interruptHistoryItemUpdated,
      interruptHistoryItem
    );

    const conversation = await ReactorConversationModel.findById(chatSessionId).lean().exec();
    const lastAssistant = [...(conversation?.history || [])].reverse().find((h: any) => h.role === 'assistant');

    return {
      __typename: "ReactorChatMessage",
      id: lastAssistant?.id?.toString() || new ObjectId().toString(),
      role: "assistant",
      content: interruptMessage,
      timestamp: new Date(),
      tool_calls: [],
      tool_results: [],
      tool_errors: [],
      sessionId: chatSessionId,
    };
  }

  /**
   * Helper to get the provider service instance
   */
  private getProviderService(): IReactorProviderService | null {
    if (this.providerService) return this.providerService;
    if (this.context?.getService) {
      try {
        return this.context.getService<IReactorProviderService>('reactor.ReactorProviderService@1.0.0');
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  /**
   * Resolve the platform/user default provider id.
   *
   * Config-driven, so provider selection never depends on an inline literal at
   * the call site. Priority: explicit env -> the user's account default
   * (isDefault on their ai-provider auth) -> "openai" as a last resort.
   */
  private async getDefaultProviderId(): Promise<string> {
    const configured = process.env.REACTOR_DEFAULT_PROVIDER || process.env.DEFAULT_AI_PROVIDER;
    if (configured && configured.trim()) return configured.trim().toLowerCase();

    try {
      const svc = this.getProviderService();
      const auth = await svc?.getUserProviderAuth?.();
      const flagged = (auth || []).find((a: any) => a?.isDefault === true);
      if (flagged?.provider) return String(flagged.provider).toLowerCase();
    } catch (_) {
      // non-fatal: fall through to the last resort
    }

    // Loud, because this is a routing decision made by absence.
    //
    // Nothing above named a provider, so every request that does not carry its own
    // providerId is dispatched here. The codebase already documents this exact
    // hazard — a provider/persona mismatch "silently targets the wrong endpoint
    // with the wrong key" — and returning the literal was previously silent.
    //
    // The literal is still the least-bad option: refusing outright would break
    // every session that legitimately has no provider. But it must never be quiet.
    // eslint-disable-next-line no-console
    console.warn(
      '[reactor] No default AI provider is configured (REACTOR_DEFAULT_PROVIDER / ' +
        'DEFAULT_AI_PROVIDER) and no user default is flagged, so "openai" (the ' +
        'OpenAI-compatible endpoint) is being used as the fallback. A request whose ' +
        'conversation belongs to a different provider may be sent to the wrong endpoint.'
    );

    return "openai";
  }

  /**
   * SINGLE SOURCE OF TRUTH for the provider id used for LLM calls.
   *
   * Provider resolution is re-entrant: the same conversation is re-resolved
   * from `sendMessage`, the AUTO tool loop, client-tool continuations
   * (`completeClientToolCalls`), `executeMacro`, `attachImage` and token
   * compaction. Inline `conversation.providerId || persona.providerId ||
   * "openai"` fallbacks previously let a hard-coded literal win mid-cycle and
   * silently route the request to the OpenAI-compatible endpoint.
   *
   * Priority: override > conversation.providerId (authoritative) > persona >
   * configured default. Every resolution is logged so a mis-route is visible.
   */
  private async resolveConversationProvider(
    chatSessionId?: string,
    persona?: Partial<IAIPersona> | null,
    override?: string,
    prefetchedConversationProviderId?: string
  ): Promise<string> {
    let provider: string | undefined;
    let source: "override" | "conversation" | "persona" | "default" = "default";

    if (override && String(override).trim()) {
      provider = String(override).trim();
      source = "override";
    }

    if (!provider) {
      let stored = prefetchedConversationProviderId;
      if (!stored && chatSessionId) {
        try {
          const conv = await ReactorConversationModel.findById(chatSessionId)
            .select("providerId")
            .lean()
            .exec();
          stored = (conv as any)?.providerId;
        } catch (_) {
          // non-fatal: fall through to persona/default
        }
      }
      if (stored && String(stored).trim()) {
        provider = String(stored).trim();
        source = "conversation";
      }
    }

    if (!provider && persona?.providerId) {
      provider = String(persona.providerId).trim();
      source = "persona";
    }

    if (!provider) {
      provider = await this.getDefaultProviderId();
      source = "default";
    }

    provider = provider.toLowerCase();

    // A fallback is not a routing decision, it is the absence of one — and it used
    // to be silent. When an *existing* conversation is routed by the global
    // default rather than by its own declaration, either its `providerId` is null
    // (a real session in production reads that way) or it never had one. The
    // declared `modelId` then belongs to a different provider than the one about
    // to serve the request, which is how a request ends up at the OpenAI-compatible
    // endpoint while the session says `deepseek-flash`.
    //
    // Reported, not corrected: guessing a provider here would silently substitute
    // one wrong answer for another. The model registry owns the model→provider
    // relationship, so reconciliation belongs there.
    if (source === "default" && chatSessionId) {
      this.sessionLog(
        "warn",
        "Existing conversation routed by the global default provider because it declares none; the request may target the wrong endpoint",
        {
          chatSessionId,
          resolvedProvider: provider,
          personaProviderId: (persona as any)?.providerId || null,
          sessionProviderId: prefetchedConversationProviderId || null,
          remedy:
            "Set REACTOR_DEFAULT_PROVIDER, or repair the conversation's providerId from its modelId.",
        },
        chatSessionId
      );
    }

    this.sessionLog(
      "debug",
      "LLM provider resolved",
      {
        provider,
        source,
        chatSessionId: chatSessionId || null,
        personaProviderId: (persona as any)?.providerId || null,
      },
      chatSessionId
    );

    return provider;
  }

  /**
   * Align a persona with the provider actually being routed to.
   *
   * `executeProviderChat` picks the *service* from the `provider` argument,
   * while each provider service derives its endpoint and credentials from
   * `persona.providerId` / `persona.config` (see `OpenAIService.initializeClient`).
   * When those disagree, a request can be sent to provider A's endpoint with
   * provider B's key and base URL. This normalises the persona so one provider
   * governs both decisions.
   *
   * When the routed provider differs from the persona's own, the persona's
   * `config` credentials belong to the *other* provider and are dropped; we then
   * re-resolve credentials for the routed provider
   * (sessionOverride > User > App > Persona > Environment).
   */
  private async resolveRoutedPersona(
    provider: string,
    persona: IAIPersona,
    chatSessionId?: string
  ): Promise<IAIPersona> {
    if (!persona) return persona;

    const normalized = provider ? String(provider).toLowerCase() : undefined;
    const personaProvider = persona.providerId
      ? String(persona.providerId).toLowerCase()
      : undefined;

    // Already consistent (or we have nothing to go on) - leave untouched.
    if (!normalized || personaProvider === normalized) return persona;

    const carriedConfig: Record<string, any> = { ...(persona.config || {}) };
    delete carriedConfig.apiKey;
    delete carriedConfig.apiOrg;
    delete carriedConfig.apiBaseURL;
    delete carriedConfig.apiKeyProvider;
    delete carriedConfig.project;
    delete carriedConfig.deploymentName;
    delete carriedConfig.apiVersion;

    const routedPersona: IAIPersona = {
      ...persona,
      providerId: normalized as any,
      config: carriedConfig as any,
    };

    // Resolve credentials for the ROUTED provider only.
    //
    // `persona.config` is foreign by construction at this point: we only reach
    // here when `persona.providerId !== provider`, so every credential it carries
    // belongs to the *other* provider. Forwarding it let
    // `resolveProviderCredentials` hand back that foreign key — its `persona` rung
    // is provider-agnostic — which was then written onto the routed persona and
    // used as the apiKey for the routed endpoint. That is exactly how a DeepSeek
    // request ended up authenticated with a Google key:
    //   `401 Authentication Fails, Your api key: ****MUFM is invalid`.
    // The two other call sites (`sendMessage`, `generateCompactionSummary`) already
    // discard a `persona`-sourced result; this one — reached by every client-tool
    // continuation — did not.
    let credentialSource = "none";
    try {
      const creds = await this.providerService?.resolveProviderCredentials?.(
        normalized
      );
      credentialSource = creds?.source ?? "none";
      if (creds && creds.source !== "none" && creds.source !== "persona") {
        routedPersona.config = {
          ...carriedConfig,
          ...(creds.apiKey ? { apiKey: creds.apiKey } : {}),
          ...(creds.organization ? { apiOrg: creds.organization } : {}),
          ...(creds.endpoint ? { apiBaseURL: creds.endpoint } : {}),
          ...(creds.apiKeyProvider ? { apiKeyProvider: creds.apiKeyProvider } : {}),
        } as any;
      }
    } catch (_) {
      // Credential resolution is best-effort; provider services still fall back
      // to their own environment defaults.
    }

    // A routed provider that resolved no credentials of its own will be called
    // with whatever the provider service finds in the environment. That is
    // recoverable (and correct) — but it must never be silent, because the
    // failure mode it replaces was a foreign key sent to the wrong endpoint.
    if (credentialSource === "none") {
      this.sessionLog(
        "warn",
        "Routed provider has no configured credentials; relying on environment defaults",
        {
          provider: normalized,
          personaProvider: personaProvider || null,
        },
        chatSessionId
      );
    }

    this.sessionLog(
      "debug",
      "Routed persona normalised to provider",
      {
        fromProvider: personaProvider || null,
        toProvider: normalized,
        credentialSource,
      },
      chatSessionId
    );

    return routedPersona;
  }

  /**
   * Resolve the context-window limit for a model.
   *
   * The **provider registry owns model limits** — it is built from `providers.yaml`,
   * the user registry (`~/.reactor/providers.yaml`) and the provider entities — so
   * this delegates to `ReactorProviderService.resolveModelContextLength` rather than
   * reaching into `provider.models[]` itself.
   *
   * Two things this method deliberately no longer does:
   *
   *  1. **It does not consult the persona.** `IAIPersona.maxTokens` is deprecated;
   *     limits are determined by the model and provider.
   *  2. **It does not search other providers.** A model id that exists under a
   *     different provider must not lend that provider's limit to this conversation.
   *     The old cross-provider scan is how a `deepseek-flash` conversation (declared
   *     64 000) could be recorded as having a 1 000 000 window.
   */
  public async resolveModelContextLength(
    modelId?: string,
    providerId?: string
  ): Promise<IModelContextLengthResolution> {
    const providerSvc = this.getProviderService();

    if (providerSvc && typeof (providerSvc as any).resolveModelContextLength === "function") {
      try {
        const resolution = await (providerSvc as any).resolveModelContextLength(
          modelId,
          providerId
        );
        this.sessionLog(
          resolution?.authoritative ? "debug" : "warn",
          "Model context window resolved",
          {
            modelId: modelId ?? null,
            providerId: providerId ?? null,
            value: resolution?.value ?? null,
            source: resolution?.source ?? "unknown",
            authoritative: !!resolution?.authoritative,
          }
        );
        return resolution as IModelContextLengthResolution;
      } catch (err) {
        this.context.warn?.(
          `[resolveModelContextLength] provider service failed for ${providerId}/${modelId}: ${(err as Error)?.message}`,
          {},
          "ReactorConversationService.resolveModelContextLength"
        );
      }
    }

    // No provider service available (or it does not implement the accessor). Resolve
    // nothing rather than inventing a number in a second place — an invented limit
    // here would be indistinguishable from a measured one.
    this.sessionLog("warn", "Model context window could not be resolved — no provider service", {
      modelId: modelId ?? null,
      providerId: providerId ?? null,
    });
    return {
      value: null,
      source: "unresolved",
      authoritative: false,
      providerId: providerId ?? null,
      modelId: modelId ?? null,
    };
  }

  /**
   * Resolve the token budget a conversation must be CREATED with.
   *
   * Creation is the one moment a conversation has no budget of its own, so the
   * provider registry is consulted directly and the answer is always a concrete
   * number. This is the shared creation helper: `sendMessage` (new conversation),
   * `getNewConversation`/`startChatSession`, the per-turn backfill in
   * `updateTokenCountAndCheckLimits`, and the delegation pre-create in the `chats`
   * macro all resolve through it. Before this existed, `maxTokens` was only ever
   * written by `setChatModelProvider`, so a conversation created on any other path
   * stayed at the schema default `null` and the model's declared window was never
   * applied — a delegated run could grow to 271 810 tokens against a 1 000 000-token
   * model (ticket REACTORY-302016408/20261104/1630018038).
   *
   * Never silent: an unresolved or non-authoritative resolution is logged at WARN
   * with the conversation, model and provider, because a fabricated budget that
   * nobody logged is indistinguishable from a measured one at the point of failure.
   *
   * @returns `maxTokens` is always a positive number. `authoritative` says whether it
   *          came from `providers.yaml` (`model-declared`) or was invented.
   */
  public async resolveConversationBudget(input: {
    conversationId?: string;
    modelId?: string;
    providerId?: string;
  }): Promise<{
    maxTokens: number;
    source: IModelContextLengthResolution["source"];
    authoritative: boolean;
  }> {
    const { conversationId, modelId, providerId } = input ?? ({} as any);

    const resolution = await this.resolveModelContextLength(modelId, providerId);
    const resolvedValue = resolution?.value;

    if (
      typeof resolvedValue === "number" &&
      Number.isFinite(resolvedValue) &&
      resolvedValue > 0
    ) {
      if (!resolution.authoritative) {
        // A configured/builtin default is usable, but it is a guess — say so once, at
        // creation, naming the conversation it was applied to.
        this.sessionLog(
          "warn",
          "[conversation-budget] using a non-authoritative context window — the model declares no contextLength",
          {
            conversationId: conversationId ?? null,
            modelId: modelId ?? null,
            providerId: providerId ?? null,
            maxTokens: resolvedValue,
            source: resolution.source ?? "unknown",
          },
          conversationId,
        );
      }
      return {
        maxTokens: resolvedValue,
        source: resolution.source,
        authoritative: !!resolution.authoritative,
      };
    }

    // Nothing was resolved at all. Refusing on every creation path would make an
    // incomplete registry a hard outage, so the documented conservative limit is
    // applied instead — loudly, and with the exact identity of the model that could
    // not be measured.
    const fallbackMaxTokens = TOKEN_LIMITS.DEFAULT_MAX_TOKENS;
    this.sessionLog(
      "warn",
      "[conversation-budget] model context length could not be resolved — applying the documented conservative limit",
      {
        conversationId: conversationId ?? null,
        modelId: modelId ?? null,
        providerId: providerId ?? null,
        maxTokens: fallbackMaxTokens,
        source: resolution?.source ?? "unresolved",
      },
      conversationId,
    );
    return {
      maxTokens: fallbackMaxTokens,
      source: "unresolved",
      authoritative: false,
    };
  }

  /**
   * Set the model and/or provider for an existing conversation.
   * Persists the override so it is used for subsequent messages and tool executions.
   */
  async setChatModelProvider(
    chatSessionId: string,
    modelId?: string,
    providerId?: string
  ): Promise<any> {
    this.validateChatSessionId(chatSessionId, "setChatModelProvider");

    this.sessionLog("info", "Setting chat model/provider", {
      chatSessionId,
      modelId,
      providerId,
      userId: this.context.user?._id,
    }, chatSessionId);

    if (!modelId && !providerId) {
      throw new Error("At least one of modelId or providerId must be provided.");
    }

    // The model registry owns the model→provider relationship, so derive the
    // provider from the model whenever a model is set. Setting the two
    // independently is how a conversation ends up declaring provider `deepseek`
    // with model `gemini-3.7-flash` — an incoherent pair that no registry entry
    // matches, so pricing and provider-scoped lookups miss silently (the turn is
    // costed at the wrong provider's rates, or not at all).
    let effectiveProviderId: string | undefined = providerId
      ? String(providerId).trim().toLowerCase()
      : undefined;

    if (modelId && this.providerService) {
      try {
        const owningProvider = await this.providerService.resolveProviderForModel(
          modelId,
          effectiveProviderId
        );
        if (owningProvider) {
          if (effectiveProviderId && owningProvider !== effectiveProviderId) {
            this.sessionLog(
              "warn",
              "[setChatModelProvider] model is not registered under the given provider; using the model's registered provider",
              { chatSessionId, modelId, requestedProviderId: effectiveProviderId, resolvedProviderId: owningProvider },
              chatSessionId
            );
          }
          effectiveProviderId = owningProvider;
        } else if (effectiveProviderId) {
          this.sessionLog(
            "warn",
            "[setChatModelProvider] model not found under any provider; keeping the requested provider",
            { chatSessionId, modelId, providerId: effectiveProviderId },
            chatSessionId
          );
        }
      } catch (_) {
        // Best-effort: never block a model switch on a registry lookup.
      }
    }

    // Outside the lookup's try: a refusal is an answer, not a failed lookup.
    if (effectiveProviderId && this.providerService) {
      if (modelId) await this.providerService.assertModelAccess(effectiveProviderId, modelId);
      else await this.providerService.assertProviderAccess(effectiveProviderId);
    }

    const update: Record<string, any> = { updated: new Date() };
    if (modelId) update.modelId = modelId;
    if (effectiveProviderId) update.providerId = effectiveProviderId;

    // Look up the model's contextLength from the provider registry
    // and update maxTokens so the conversation reflects the new model's capacity.
    //
    // This writer used to call the resolver with NO fallback at all, so a lookup
    // miss (provider absent from the registry, model id not found, or the model
    // present but without a declared contextLength) silently produced
    // TOKEN_LIMITS.DEFAULT_MAX_TOKENS = 200 000 and persisted it over a real, larger
    // budget. The client adopts whatever this returns, so the cap visibly collapsed
    // to "200k" and every subsequent tool result was then refused by the
    // conversation-budget guard in executeMacro. Guard the downgrade here.
    if (modelId) {
      try {
        const existing = await ReactorConversationModel.findOne({
          _id: chatSessionId,
          user: this.context.user,
        })
          .select("providerId personaId maxTokens")
          .lean()
          .exec();

        // Prefer the provider resolved from the model above; fall back to the
        // conversation's stored provider for a pure-provider (no-model) update.
        effectiveProviderId =
          effectiveProviderId || (existing as any)?.providerId || undefined;

        // The limit comes from the provider registry — never from the persona
        // (`IAIPersona.maxTokens` is deprecated).
        const resolution = await this.resolveModelContextLength(
          modelId,
          effectiveProviderId
        );

        const previousMaxTokens = (existing as any)?.maxTokens;

        // A failed lookup is NOT evidence that the conversation's budget is 200 000.
        // Never shrink an existing, larger budget on the strength of the default branch.
        const nextMaxTokens = this.resolvePersistedMaxTokens(previousMaxTokens, resolution);

        if (nextMaxTokens === undefined) {
          this.sessionLog(
            "warn",
            "[setChatModelProvider] refusing to downgrade maxTokens to DEFAULT_MAX_TOKENS — model context length unresolved",
            {
              chatSessionId,
              modelId,
              providerId: effectiveProviderId ?? null,
              branch: resolution.source,
              previousMaxTokens,
              resolvedMaxTokens: resolution.value,
              keptMaxTokens: previousMaxTokens,
            },
            chatSessionId
          );
        } else {
          if (
            typeof previousMaxTokens === "number" &&
            previousMaxTokens !== nextMaxTokens
          ) {
            this.sessionLog("info", "[setChatModelProvider] updating conversation maxTokens", {
              chatSessionId,
              modelId,
              providerId: effectiveProviderId ?? null,
              branch: resolution.source,
              previousMaxTokens,
              resolvedMaxTokens: nextMaxTokens,
            }, chatSessionId);
          }
          update.maxTokens = nextMaxTokens;
        }
      } catch (err) {
        this.context.warn?.(
          `[setChatModelProvider] Failed to resolve contextLength for model ${modelId}: ${(err as Error)?.message}`,
          {},
          "ReactorConversationService.setChatModelProvider"
        );
      }
    }

    const scope = thinkingExecutionScope(this.context, chatSessionId);
    const writeScope: Record<string, any> = { ...scope, thinkingTurnLock: null };
    let chatState = await ReactorConversationModel.findOneAndUpdate(
      writeScope,
      { $set: update },
      { new: true }
    ).exec();

    if (!chatState) {
      // The same durable turn lock a send takes also gates this edit, so a worker
      // killed mid-turn blocked model/provider changes too (2026-12-28 incident).
      // Clear a lock whose worker is provably gone and retry the write once; a live
      // turn — or an unverifiable descriptor — still gets the refusal below.
      // `scope` — NOT `writeScope` — is what the heal must inspect: writeScope carries
      // `thinkingTurnLock: null`, which matches only a document with no lock and so
      // could never see the descriptor that caused the refusal (B1, review 2026-12-28).
      const heal = await healOrphanedThinkingTurn(scope);
      if (heal.cleared) {
        this.sessionLog(
          "warn",
          "[setChatModelProvider] Cleared an orphaned thinking turn lock before retrying the settings write",
          { chatSessionId, lockToken: heal.lock?.token ?? null, proof: heal.proof },
          chatSessionId
        );
        chatState = await ReactorConversationModel.findOneAndUpdate(
          writeScope,
          { $set: update },
          { new: true }
        ).exec();
      }
    }

    if (!chatState) {
      throw new Error(
        `Chat session with id ${chatSessionId} not found or you do not have permission to modify it.`
      );
    }

    return chatState;
  }

  /**
   * Set the maximum token limit for a conversation
   *
   * This method updates the token limit for a conversation and validates the input.
   * It also checks if the current conversation exceeds the new limit and logs
   * warnings accordingly.
   *
   * @param chatSessionId - The conversation ID to update
   * @param maxTokens - The new maximum token limit (must be > 0)
   *
   * @returns Promise resolving to updated conversation document
   *
   * @throws {ReactorErrorResponse} When session not found, invalid input, or permission denied
   *
   * @example
   * ```typescript
   * // Set token limit to 4000 tokens
   * const updatedSession = await service.setChatMaxTokens("session123", 4000);
   * console.log(updatedSession.maxTokens); // 4000
   * ```
   *
   * @remarks
   * - Validates that maxTokens is greater than 0
   * - Checks user permissions for the conversation
   * - Logs warnings if current conversation exceeds new limit
   * - Does not automatically truncate when limit is lowered
   *
   * @since 1.0.0
   */
  async setChatMaxTokens(
    chatSessionId: string,
    maxTokens: number
  ): Promise<any> {
    this.sessionLog("info", "Setting chat max tokens", {
      chatSessionId,
      maxTokens,
      userId: this.context.user?._id,
    }, chatSessionId);

    // Validate input parameters
    if (!chatSessionId) {
      const errorResponse = this.createErrorResponse(
        ReactorErrorCode.MISSING_REQUIRED_FIELD,
        "Chat session ID is required",
        {
          operation: "setChatMaxTokens",
          recoverable: false,
        }
      );
      throw new Error(errorResponse.message);
    }

    if (maxTokens <= 0) {
      const errorResponse = this.createErrorResponse(
        ReactorErrorCode.INVALID_INPUT,
        "Max tokens must be greater than 0",
        {
          operation: "setChatMaxTokens",
          conversationId: chatSessionId,
          recoverable: false,
          details: { providedValue: maxTokens },
        }
      );
      throw new Error(errorResponse.message);
    }

    // load the chat session
    const chatState = await ReactorConversationModel.findOneAndUpdate(
      { _id: chatSessionId, user: this.context.user },
      { maxTokens },
      { new: true }
    ).exec();

    if (!chatState) {
      const errorResponse = this.createErrorResponse(
        ReactorErrorCode.CONVERSATION_NOT_FOUND,
        `Chat session with id ${chatSessionId} not found or you do not have permission to modify it.`,
        {
          operation: "setChatMaxTokens",
          conversationId: chatSessionId,
          recoverable: false,
        }
      );
      throw new Error(errorResponse.message);
    }

    // Validate the updated conversation
    this.validateConversationDocument(
      chatState,
      "setChatMaxTokens",
      "after_update"
    );

    // Check if current conversation exceeds the new limit
    const tokenCheck = await this.checkTokenLimit(chatSessionId);
    if (tokenCheck.exceedsLimit) {
      this.context.warn(
        `Conversation ${chatSessionId} exceeds new max token limit`,
        {
          currentTokens: tokenCheck.currentTokens,
          maxTokens: tokenCheck.maxTokens,
          exceedsBy: tokenCheck.currentTokens - tokenCheck.maxTokens,
        }
      );
    }

    return chatState;
  }

  /**
   * Get comprehensive token count information for a conversation
   *
   * This method provides detailed token usage statistics including current count,
   * maximum limit, whether the limit is exceeded, and percentage used.
   *
   * @param chatSessionId - The conversation ID to analyze
   *
   * @returns Promise resolving to token count statistics
   * @returns returns.currentTokens - Current token count in conversation
   * @returns returns.maxTokens - Maximum token limit (null if no limit set)
   * @returns returns.exceedsLimit - Whether current count exceeds the limit
   * @returns returns.percentageUsed - Percentage of limit used (0 if no limit)
   *
   * @throws {Error} When conversation not found or permission denied
   *
   * @example
   * ```typescript
   * const tokenInfo = await service.getChatTokenCount("session123");
   * console.log(`Used ${tokenInfo.currentTokens}/${tokenInfo.maxTokens} tokens`);
   * console.log(`Usage: ${tokenInfo.percentageUsed.toFixed(1)}%`);
   *
   * if (tokenInfo.exceedsLimit) {
   *   console.warn("Token limit exceeded!");
   * }
   * ```
   *
   * @since 1.0.0
   */
  async getChatTokenCount(chatSessionId: string): Promise<{
    currentTokens: number;
    maxTokens: number | null;
    exceedsLimit: boolean;
    percentageUsed: number;
  }> {
    // Validate chatSessionId
    this.validateChatSessionId(chatSessionId, "getChatTokenCount");

    this.sessionLog("debug", "Getting chat token count", {
      chatSessionId,
      userId: this.context.user?._id,
    }, chatSessionId);

    const conversation = await ReactorConversationModel.findOne({
      _id: chatSessionId,
      user: this.context.user,
    })
      .populate("user", "firstName lastName email avatar")
      .exec();

    if (!conversation) {
      this.context.error("Conversation not found during getChatTokenCount", {
        chatSessionId,
        userId: this.context.user?._id,
      });
      throw new Error(
        `Chat session with id ${chatSessionId} not found or you do not have permission to access it.`
      );
    }

    // Validate the conversation before getting token count
    this.validateConversationDocument(
      conversation,
      "getChatTokenCount",
      "before_count"
    );

    const currentTokens = conversation.tokenCount || 0;
    const maxTokens = conversation.maxTokens;
    const exceedsLimit = maxTokens ? currentTokens > maxTokens : false;
    const percentageUsed = maxTokens ? (currentTokens / maxTokens) * 100 : 0;

    return {
      currentTokens,
      maxTokens,
      exceedsLimit,
      percentageUsed,
    };
  }

  setOpenAIService(service: IOpenAIService) {
    this.openaiService = service;
  }

  setAnthropicsService(service: IAnthropicService) {
    this.anthropicService = service;
  }

  setProviderService(service: IReactorProviderService) {
    this.providerService = service;
  }

  setMessageProcessingService(service: ReactorMessageProcessingService) {
    this.messageProcessingService = service;
  }

  setMacroService(service: ReactorMacroService) {
    this.macroService = service;
  }

  setStreamingSessionManager(service: StreamingSessionManager) {
    this.streamingSessionManager = service;
  }

  setFileService(service: Reactory.Service.IReactoryFileService) {
    this.fileService = service;
  } 

  /**
   * The owning ReactoryClient (tenant) key for conversation documents (WP-B2).
   *
   * Deliberately the same source the message store uses for its rows
   * (`context.partner.key`), so a conversation and its messages always agree on
   * their owner. Returns null when the request carries no partner.
   */
  private resolveConversationClientKey(): string | null {
    return this.context?.partner?.key ?? null;
  }

  /**
   * Tenant clause for session listing and blank-conversation reuse — the paths
   * that MUST NOT see another client's conversation.
   *
   * When a partner is present the clause is a positive equality, so it can only
   * widen to this client's documents and never to anyone else's. When there is no
   * partner (CLI, MCP, ops) it is omitted, preserving the pre-scoping behaviour;
   * reuse stays safe there regardless, because the message store refuses to answer
   * without a tenant and the reuse check treats an unanswerable store as
   * "not provably blank".
   */
  private conversationClientScope(): Record<string, any> {
    const key = this.resolveConversationClientKey();
    return key ? { clientKey: key } : {};
  }

  /**
   * Tenant clause for reading a single conversation by id.
   *
   * Tolerant of documents written before `clientKey` existed: an unstamped
   * conversation remains readable, because the only unstamped documents left after
   * the backfill are genuinely blank (no messages) and refusing them would break
   * CLI/MCP callers whose context carries no partner. A conversation stamped with a
   * *different* client's key is never readable.
   */
  private conversationReadScope(): Record<string, any> {
    const key = this.resolveConversationClientKey();
    if (!key) return {};
    return {
      $or: [{ clientKey: key }, { clientKey: { $in: [null, undefined] } }],
    };
  }

  /**
   * The Mongo query that selects a blank conversation eligible for re-use by
   * "New chat" for this persona, use case and client.
   *
   * Extracted so the scoping rules (tenant, use case, and the "looks blank" array
   * predicate) can be asserted without a database. The tenant clause is the one
   * that matters here: without it the client-scoped message store below reports a
   * conversation used on another client as having no content, and it is reused.
   */
  private newConversationReuseFilter(personaId: string, useCase: string): Record<string, any> {
    return {
      _id: { $ne: null },
      personaId,
      user: this.context.user._id,
      'thinkingPreferences.0': { $exists: false },
      activeThinking: null,
      thinkingTurnLock: null,
      // Only a conversation owned by THIS client may be reused.
      ...this.conversationClientScope(),
      // Only reuse a blank conversation of the same kind. Without this a content
      // session could silently continue in an empty standalone one, inheriting the
      // wrong scope and edges.
      use_case: useCase === 'standalone'
        ? { $in: ['standalone', null, undefined] }
        : useCase,
      // A conversation is a reuse candidate when it carries no message array at all, an empty one, or
      // a single system message. The `$exists: false` arm is load-bearing: a new document persists
      // `history: []` (the write-path policy exempts it), but a document whose array was retired
      // carries no field at all — and `{ $size: 0 }` does NOT match a missing field. Without that
      // arm, blank conversations that lost their array could never be reused.
      $or: [
        { history: { $exists: false } },
        { history: { $size: 0 } }, // Empty history
        {
          history: { $size: 1 },
          "history.0.role": "system", // Only system message
        },
      ],
    };
  }

  /**
   * Retrieve conversations based on filter criteria
   *
   * This method allows querying conversations with various filters while ensuring
   * proper user access control. Anonymous users are automatically excluded.
   *
   * @param filter - Filter criteria for conversation search
   * @param filter.personaId - Optional persona ID to filter conversations
   * @param filter.userId - Optional user ID to filter conversations
   * @param filter.modelId - Optional model ID to filter conversations
   *
   * @returns Promise resolving to array of conversation documents
   *
   * @throws {Error} When database query fails
   *
   * @example
   * ```typescript
   * // Get all conversations for current user
   * const conversations = await service.getConversations({});
   *
   * // Get conversations for specific persona
   * const personaConversations = await service.getConversations({
   *   personaId: "persona123"
   * });
   * ```
   *
   * @since 1.0.0
   */
  async getConversations(filter: any): Promise<TReactorConversationDocument[]> {
    this.sessionLog("debug", "Fetching conversations", {
      filter,
      userId: this.context.user?._id,
    });

    const {
      personaId,
      modelId,
      search,
      limit = 50,
      offset = 0,
      use_case,
      edges,
    } = filter || {};
    const query: any = {};

    // check if the user is logged in or an anoymous user.
    if (this.context.user) {
      if (this.context.user.anon) return [];
    } else {
      return [];
    }
    query.user = this.context.user;

    // Tenant scoping (WP-B2). The message store already filters rows by
    // ReactoryClient, so without the same filter here a chat opened on one client
    // appeared in another client's history panel — with none of its messages. Scope
    // the session list exactly as the messages are scoped.
    Object.assign(query, this.conversationClientScope());

    if (personaId) query.personaId = personaId;
    if (modelId) query.modelId = modelId;

    if (use_case) {
      // Conversations created before use_case existed are standalone by
      // definition, so a standalone listing has to include the unset ones or
      // every pre-existing chat would disappear from the history panel.
      query.use_case = use_case === 'standalone'
        ? { $in: ['standalone', null, undefined] }
        : use_case;
    }

    if (Array.isArray(edges) && edges.length > 0) {
      // $all with $elemMatch so a conversation must carry every requested
      // edge, not merely one of them.
      query.edges = {
        $all: edges
          .filter((edge: any) => edge && edge.edge_type && edge.value)
          .map((edge: any) => ({
            $elemMatch: { edge_type: edge.edge_type, value: edge.value },
          })),
      };
    }

    if (search && typeof search === 'string' && search.trim() !== '') {
      // The title always matches from the session document. Message-body matches come from the
      // message store: the ids of conversations whose active messages match `search_text`, which is
      // an indexed predicate instead of a scan across a multi-megabyte document.
      const searchClauses: any[] = [
        { title: { $regex: search, $options: 'i' } },
      ];

      const store = this.getMessageStore();
      if (store) {
        const ids = await store.searchConversationIds(search, 100_000);
        searchClauses.push({
          _id: {
            $in: ids
              .map((value) => String(value ?? '').trim())
              .filter((value) => ObjectId.isValid(value))
              .map((value) => new ObjectId(value)),
          },
        });
      } else {
        (this.context as any)?.warn?.(
          "Message-store search is unavailable; conversation search is limited to titles",
          { search: String(search).slice(0, 80) }
        );
      }

      query.$or = searchClauses;
    }

    // ensure the query doesn't return any
    // results that don't have an _id.
    query._id = { $ne: null };

    // Sub-agent sessions (children of a parent session) are only reachable
    // via the parent's `chats` relationship, never from the main session list.
    query.parentSessionId = { $in: [null, undefined] };

    return await ReactorConversationModel.find(query)
      .select("-history")
      .sort({ updated: -1 })
      .skip(offset)
      .limit(limit)
      .populate("user", "firstName lastName email avatar")      
      .exec();
  }

  /**
   * Retrieve a specific chat session by ID
   *
   * This method loads a conversation document and injects the current context
   * for use in other operations. The conversation is populated with user data.
   *
   * @param args - Arguments containing the session ID
   * @param args.id - The conversation/session ID to retrieve
   *
   * @returns Promise resolving to conversation document with injected context
   *
   * @throws {Error} When chat session is not found
   *
   * @example
   * ```typescript
   * const session = await service.getChatSession({ id: "session123" });
   * console.log(session.personaId); // Access persona ID
   * console.log(session.history.length); // Check message count
   * ```
   *
   * @since 1.0.0
   */
  /**
   * Resolve a stable identifier for a conversation history item.
   *
   * Persisted history subdocuments always carry a Mongoose `_id`, whereas the
   * schema's optional `id` field is only populated by some writers. The window
   * cursor must therefore prefer `_id`.
   */
  /**
   * Mirror a history item into the Postgres message log.
   *
   * Phase 3 step 3a dual-write: the Mongo `history` array remains authoritative
   * and every read path is unchanged, so this is purely additive. Never throws
   * — a Postgres problem must not fail a chat turn, and the idempotent backfill
   * reconciles anything this misses.
   */
  private async mirrorAppendedMessage(
    conversationId: string,
    message: any,
    attribution?: IUsageAttribution
  ): Promise<void> {
    if (!conversationId || !message) return;

    // A row must be keyed on the identifier Mongo actually persisted. The
    // in-memory item passed to `$push` only carries the provisional `id`; Mongo
    // assigns `_id` itself on write. Mirroring the provisional object keyed the
    // row on a different value than the idempotent backfill reads, so neither
    // path could see the other and every message got duplicated on re-run.
    // Mirroring therefore happens after the write, from the persisted item.
    if (!message._id) {
      this.sessionLog(
        "warn",
        "Phase3 dual-write skipped: item has no persisted _id",
        { conversationId, role: message.role },
        conversationId
      );
      return;
    }

    try {
      if (!this.messageMirror) {
        this.messageMirror = new ReactorConversationMessageService(undefined, { clientKey: () => this.context?.partner?.key });
      }
      if (!this.messageMirror.isAvailable()) return;
      await this.messageMirror.appendMessage(conversationId, message, attribution);
    } catch (error: any) {
      this.sessionLog(
        "warn",
        `Phase3 dual-write failed to mirror message: ${error?.message}`,
        { conversationId },
        conversationId
      );
    }
  }
  /**
   * Build the usage attribution for an assistant turn.
   *
   * Captured here because this is the last point at which the routing decision is
   * still known. It cannot be reconstructed later: the provider adapters normalise
   * every stored `provider_response` to the OpenAI `chat.completion` shape, so no
   * provider or model survives on the envelope, and the session document lives in
   * a different store and may carry a null provider.
   *
   * Pricing happens once, here, and the result is stored — so a later price-list
   * change cannot retroactively restate what a past turn cost. A model with no
   * known price is recorded as NULL, never 0: zero would read as "free" and
   * understate spend invisibly, which is the defect this whole path exists to fix.
   *
   * Never throws. Attribution is telemetry; failing to price a turn must not fail
   * the turn. A null cost is counted in `coverage.unpricedTurns` so the gap is
   * visible rather than assumed away.
   */
  private async buildUsageAttribution(
    conversation: any,
    response: any,
    durationMs?: number,
    routing?: { providerId?: string | null; modelId?: string | null }
  ): Promise<IUsageAttribution> {
    // What the session *declared*.
    const sessionProviderId = conversation?.providerId
      ? String(conversation.providerId).trim().toLowerCase()
      : null;
    const sessionModelId = conversation?.modelId
      ? String(conversation.modelId).trim()
      : null;

    // What was *routed to*. Preferring the caller's value is the whole point of
    // this parameter: when the two differ, the routed one is what incurred the
    // cost, and the session one is retained only as a divergence marker.
    let providerId = routing?.providerId
      ? String(routing.providerId).trim().toLowerCase()
      : sessionProviderId;
    let modelId = routing?.modelId
      ? String(routing.modelId).trim()
      : sessionModelId;

    // Coherence guard — the model registry owns the model→provider relationship.
    //
    // Provider and model can be set independently on a conversation, so a session
    // can declare provider `deepseek` with model `gemini-3.7-flash`. Left alone,
    // the turn is priced against a non-existent (provider, model) pair: the
    // lookup misses and the cost is recorded as NULL. Reconcile to the provider
    // the model is actually registered under. A genuine re-route is unaffected —
    // if the model belongs to the attributed provider, this is a no-op.
    if (modelId && this.providerService) {
      try {
        const owningProvider = await this.providerService.resolveProviderForModel(
          modelId,
          providerId ?? undefined
        );
        if (owningProvider && owningProvider !== (providerId || "").toLowerCase()) {
          this.sessionLog(
            "warn",
            "Usage attribution: model is not registered under the attributed provider; reconciling to the model's provider",
            {
              conversationId: conversation?._id?.toString(),
              modelId,
              attributedProviderId: providerId ?? null,
              resolvedProviderId: owningProvider,
            },
            conversation?._id?.toString()
          );
          providerId = owningProvider;
        }
      } catch (_) {
        // Best-effort: fall through with the attributed values.
      }
    }

    // `conversation.user` is populated on the SSE path and a raw ObjectId on
    // others, so both shapes have to be read.
    const rawUser = conversation?.user;
    const userId = rawUser?._id
      ? String(rawUser._id)
      : rawUser
        ? String(rawUser)
        : null;

    const usage = extractUsage(response);

    const attribution: IUsageAttribution = {
      userId,
      providerId,
      modelId,
      personaId: conversation?.personaId ? String(conversation.personaId) : null,
      useCase: conversation?.use_case ? String(conversation.use_case) : 'standalone',
      durationMs:
        typeof durationMs === 'number' && Number.isFinite(durationMs)
          ? Math.round(durationMs)
          : null,
      usageSource: usage.source,
      costUsdCents: null,
      // What the session declared, as distinct from what served the turn. A
      // mismatch (`provider_id <> session_provider_id`) is what
      // `coverage.reroutedTurns` counts, so a mis-route is now measurable rather
      // than only visible in a warning log.
      sessionProviderId,
      sessionModelId,
      // Prompt-cache split, so cost is priced at the hit/miss rates rather than
      // charging every prompt token at the full (miss) rate.
      cacheHitTokens: usage.cacheHitTokens,
      cacheMissTokens: usage.cacheMissTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
    };

    if (!providerId || !modelId || usage.source === 'none') {
      return attribution;
    }

    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { ReactorPostgresDataSource } = require('../../models') as {
        ReactorPostgresDataSource: any;
      };

      const resolved = await resolveModelPricing(
        ReactorPostgresDataSource,
        modelId,
        providerId
      );

      attribution.costUsdCents = resolved.pricing
        ? calculateCostUsdCents(
            resolved.pricing,
            usage.promptTokens,
            usage.completionTokens,
            {
              hitTokens: usage.cacheHitTokens,
              missTokens: usage.cacheMissTokens,
              writeTokens: usage.cacheWriteTokens,
              longWriteTokens: usage.cacheLongWriteTokens,
            }
          )
        : null;
      // Provenance: the exact price-list entry that produced the figure above,
      // so a stored cost stays reconcilable after the price list changes.
      attribution.pricingId = resolved.pricing ? resolved.pricingId ?? null : null;
      attribution.pricedAt = resolved.pricing ? new Date() : null;
    } catch (error: any) {
      this.sessionLog(
        'warn',
        `Usage attribution could not be priced for ${providerId}/${modelId}: ${error?.message}`,
        { conversationId: conversation?._id?.toString() },
        conversation?._id?.toString()
      );
    }

    return attribution;
  }

  /**
   * Mirror the item a `$push` just persisted, so the row is keyed on Mongo's
   * own `_id`. Falls back to the provisional message when the update returned
   * no document; the guard in `mirrorAppendedMessage` then skips it rather than
   * risk writing a row that the backfill cannot reconcile.
   */
  private async mirrorPersistedAppend(
    conversationId: string,
    updated: any,
    // Deliberately a concrete object type, not `any`: passing `undefined` here is not a harmless
    // omission, it is the one input that makes this method *silently drop the message*. An `any`
    // (or optional) parameter let six call sites do exactly that, and the failure was invisible —
    // the row simply never appeared, and the transcript only broke later, at the provider, as
    // "an assistant message with 'tool_calls' must be followed by tool messages". The type is what
    // keeps a seventh site from being written. Every caller must pass the item it pushed.
    fallback: Record<string, any>,
    attribution?: IUsageAttribution
  ): Promise<void> {
    const history = updated?.history;
    const persisted =
      Array.isArray(history) && history.length > 0
        ? history[history.length - 1]
        : null;

    // The write-path policy (models/ReactorChatState.ts) removes `$push.history` from the update for
    // an existing document, so Mongo assigned no `_id` and there is no persisted item to read. A
    // brand-new document is exempt from the policy, so its push does land and Mongo owns that item's
    // `_id` — which is why the two cases below must still be told apart.
    //
    // The two cases must be kept apart, because getting them wrong is silent in opposite
    // directions:
    //
    //  - the append was stripped (every append site after the cutover): mirror the provisional
    //    item and mint its identity here. §44.2 asked only for the mint; the *selection* is what
    //    matters, because reading `updated.history[last]` after a stripped push returns the
    //    **previous** message — the mirror would re-mirror that (a unique-key warning, since the
    //    row already exists) and the new message would never be written at all. Reads come from
    //    the store, so the transcript would silently lose every turn's newest messages.
    //  - the array was still persisted — a brand-new document, which the policy exempts — in which
    //    case the persisted item is ours and must win: Mongo holds a *different* `_id` from any id
    //    we would mint, and the row would then be unreconcilable with Mongo.
    const candidate =
      persisted && this.isSameHistoryItem(persisted, fallback) ? persisted : fallback;

    if (!candidate) {
      // Should be unreachable now that `fallback` is required and typed as an object; a caller can
      // only reach this by pushing a null/empty value through `any`. Kept, and made specific, on
      // purpose: this warn is the *only* local signal that a message was silently dropped, and in
      // its original form it named neither the role nor the missing fallback, which is a large part
      // of why the defect took a session-ending 400 to find. It must say what was lost.
      this.sessionLog(
        "warn",
        "Phase3 write-path: nothing to mirror for append — no fallback item was supplied, so this message was NOT persisted",
        {
          conversationId,
          role: (fallback as any)?.role ?? null,
          hasPersistedItem: Boolean(persisted),
        },
        conversationId
      );
      return;
    }

    if (!candidate._id) {
      // Minted identity, assigned onto the in-memory item as well so that a later in-place
      // mutation (deleteToolCall / updateToolCallStatus) keys on the value this row was written
      // with, instead of a provisional id no row carries.
      const minted = (candidate.id as any) || new ObjectId();
      candidate._id = minted;
      if (!candidate.id) candidate.id = minted;

      this.sessionLog(
        "debug",
        "Phase3 write-path: minted mongo_id for a stripped append",
        { conversationId, mongoId: String(minted) },
        conversationId
      );
    }

    await this.mirrorAppendedMessage(conversationId, candidate, attribution);
  }

  /**
   * Whether a persisted history item is the one an append just pushed.
   *
   * The `$push` payload carries a provisional `id` that Mongo preserves verbatim, so comparing it
   * identifies our item without depending on array position — which is exactly the dependency that
   * made the pre-3c mirror select the previous message once the push was stripped.
   */
  private isSameHistoryItem(persisted: any, candidate: any): boolean {
    if (!persisted || !candidate) return false;
    if (persisted === candidate) return true;
    const left = persisted.id ?? persisted._id;
    const right = candidate.id ?? candidate._id;
    return Boolean(left && right && String(left) === String(right));
  }

  private historyItemId(item: any): string {
    if (!item) return "";
    const raw = item._id ?? item.id;
    return raw ? String(raw) : "";
  }

  /**
   * Mirror a displacement of messages into the store by archiving them.
   *
   * Truncation and compaction used to express a displacement by rewriting the Mongo arrays. Under
   * `postgres` those arrays are retired, so the displacement is written where it now belongs: the
   * displaced rows become `archived`, which is exactly what `truncatedHistory` meant for them.
   *
   * Addressed **by id**, not by a `seq` boundary, and that is the load-bearing choice:
   * `archiveBefore(conversationId, boundary)` archives everything below the boundary, which would
   * also archive the **system prompt** — and truncation keeps system messages. The displaced set is
   * known exactly (it is what the algorithm just removed from its working copy), so saying so
   * directly avoids a boundary that has to special-case roles.
   *
   * Fail-open, like every other mirror: the decision to shrink the transcript has been made and a
   * store problem must not fail the turn. It does NOT fail silently — it reports, because a
   * compaction whose displacement was not recorded leaves the model reading a transcript that was
   * supposed to have been replaced.
   */
  private async mirrorArchivedMessages(
    conversationId: string,
    messages: any[],
    reason: "truncated" | "compacted"
  ): Promise<number> {
    const ids = (Array.isArray(messages) ? messages : [])
      .map((item) => this.historyItemId(item))
      .filter((id) => Boolean(id));

    if (ids.length === 0) return 0;

    const store = this.getMessageStore();
    if (!store) {
      this.sessionLog(
        "warn",
        "Phase3 write-path: message store unavailable; displaced messages not archived",
        { conversationId, reason, attempted: ids.length },
        conversationId
      );
      return 0;
    }

    try {
      const archived = await store.archiveByMongoIds(ids, reason);
      this.sessionLog(
        "info",
        `Phase3 write-path: archived ${archived} displaced message(s)`,
        { conversationId, reason, attempted: ids.length },
        conversationId
      );
      return archived;
    } catch (error: any) {
      this.sessionLog(
        "warn",
        `Phase3 write-path failed to archive displaced messages: ${error?.message}`,
        { conversationId, reason },
        conversationId
      );
      return 0;
    }
  }

  /**
   * Place the compaction summary ahead of the oldest active message, and so ahead of everything
   * compaction keeps. Called before the displaced messages are archived.
   *
   * Without this the summary would either be lost or land at the end of the transcript, where it
   * would "summarise" history the model can already see — worse than not compacting, because it
   * spends tokens to say nothing. Returns whether the summary was stored: the caller archives
   * nothing when it was not, because archiving without a summary rewrites the model's context
   * silently, which is the class of failure this migration keeps finding.
   */
  private async mirrorCompactionSummary(
    conversationId: string,
    summaryMessage: any
  ): Promise<boolean> {
    if (!conversationId || !summaryMessage) return false;

    const store = this.getMessageStore();
    if (!store) {
      this.sessionLog(
        "warn",
        "Phase3 write-path: message store unavailable; compaction summary not written",
        { conversationId },
        conversationId
      );
      return false;
    }

    try {
      if (!summaryMessage._id) summaryMessage._id = summaryMessage.id;
      const inserted = await store.insertCompactionSummary(conversationId, summaryMessage);
      if (!inserted) {
        this.sessionLog(
          "warn",
          "Phase3 write-path: compaction summary was not written to the store",
          { conversationId },
          conversationId
        );
        return false;
      }
      this.sessionLog(
        "info",
        "Phase3 write-path: compaction summary inserted ahead of the active messages",
        { conversationId, seq: inserted.seq, mongoId: inserted.id },
        conversationId
      );
      return true;
    } catch (error: any) {
      this.sessionLog(
        "warn",
        `Phase3 write-path failed to write the compaction summary: ${error?.message}`,
        { conversationId },
        conversationId
      );
      return false;
    }
  }

  /**
   * Mirror an in-place mutation of an existing history item into the Postgres
   * message log.
   *
   * Companion to `mirrorPersistedAppend`, which only covers inserts. Without it
   * the mutating paths (`deleteToolCall`, `updateToolCallStatus`, `rateMessage`,
   * `patchSystemPrompt`) change Mongo while reads are served from Postgres, so
   * the change is invisible. Fail-open for the same reason as the append mirror:
   * the Mongo write is what the caller asked for, and a message-store problem
   * must not fail it.
   */
  private async mirrorUpdatedMessage(conversationId: string, message: any): Promise<void> {
    const mongoId = this.historyItemId(message);
    if (!conversationId || !mongoId) {
      this.sessionLog(
        "warn",
        "Phase3 dual-write skipped: mutated item has no identifiable id",
        { conversationId, role: message?.role },
        conversationId
      );
      return;
    }

    try {
      if (!this.messageMirror) {
        this.messageMirror = new ReactorConversationMessageService(undefined, { clientKey: () => this.context?.partner?.key });
      }
      if (!this.messageMirror.isAvailable()) return;
      await this.messageMirror.updateMessageByMongoId(mongoId, message);
    } catch (error: any) {
      this.sessionLog(
        "warn",
        `Phase3 dual-write failed to mirror mutation: ${error?.message}`,
        { conversationId, mongoId },
        conversationId
      );
    }
  }

  /** Mirror the removal of a history item from the Postgres message log. */
  private async mirrorDeletedMessage(conversationId: string, messageId: string): Promise<void> {
    if (!conversationId || !messageId) return;

    try {
      if (!this.messageMirror) {
        this.messageMirror = new ReactorConversationMessageService(undefined, { clientKey: () => this.context?.partner?.key });
      }
      if (!this.messageMirror.isAvailable()) return;
      await this.messageMirror.deleteByMongoId(messageId);
    } catch (error: any) {
      this.sessionLog(
        "warn",
        `Phase3 dual-write failed to mirror delete: ${error?.message}`,
        { conversationId, messageId },
        conversationId
      );
    }
  }

  /**
   * Remove every message row for a conversation whose document has been deleted.
   *
   * The counterpart to the two Mongo delete paths. Without it, a deleted conversation leaves its
   * transcript behind in the store — rows with no owning document, invisible to every harness that
   * iterates Mongo documents. Four such conversations existed in this corpus (the 200-vs-196
   * discrepancy). The dedicated gate is scripts/checkOrphanConversations.ts.
   *
   * Fail-open, like the other mirrors: the caller already performed its delete, and a store problem
   * must not turn that into an error.
   */
  private async mirrorDeletedConversation(conversationId: string): Promise<number> {
    if (!conversationId) return 0;

    try {
      if (!this.messageMirror) {
        this.messageMirror = new ReactorConversationMessageService(undefined, { clientKey: () => this.context?.partner?.key });
      }
      if (!this.messageMirror.isAvailable()) return 0;
      const deleted = await this.messageMirror.deleteForConversation(conversationId);
      if (deleted > 0) {
        this.sessionLog(
          "info",
          "Phase3 dual-write removed " + deleted + " message row(s) for a deleted conversation",
          { conversationId, deleted },
          conversationId
        );
      }
      return deleted;
    } catch (error: any) {
      this.sessionLog(
        "warn",
        "Phase3 dual-write failed to remove rows for a deleted conversation: " +
          (error?.message ?? error),
        { conversationId },
        conversationId
      );
      return 0;
    }
  }
  /** Mirror a tool-call status change into the Postgres message log. */
  private async mirrorToolCallStatus(
    conversationId: string,
    toolCallId: string,
    status: string
  ): Promise<void> {
    if (!conversationId || !toolCallId) return;

    try {
      if (!this.messageMirror) {
        this.messageMirror = new ReactorConversationMessageService(undefined, { clientKey: () => this.context?.partner?.key });
      }
      if (!this.messageMirror.isAvailable()) return;
      await this.messageMirror.updateToolCallStatusByToolCallId(conversationId, toolCallId, status);
    } catch (error: any) {
      this.sessionLog(
        "warn",
        `Phase3 dual-write failed to mirror tool-call status: ${error?.message}`,
        { conversationId, toolCallId },
        conversationId
      );
    }
  }

  /**
   * Select a bounded, contiguous window of conversation history.
   *
   * Rules:
   *  - Leading `system` message(s) are always kept when includeSystem is true.
   *  - Paging operates over non-system items only, so the system prompt never
   *    consumes window budget.
   *  - `before` selects items strictly older than the item carrying that id.
   *  - The oldest kept non-system item is advanced forward until it is a `user`
   *    message, so a page never starts mid tool-call/assistant exchange (which
   *    would break rendering and provider replay alike).
   */
  private buildHistoryWindow(
    history: any[],
    options?: {
      historyLimit?: number;
      before?: string;
      includeSystem?: boolean;
    }
  ): { items: any[]; window: IReactorHistoryWindow } {
    const all = Array.isArray(history) ? history : [];
    // A non-finite or non-positive limit is treated as "unset" rather than
    // silently shrinking the window to a single item; MAX_LIMIT still caps it.
    const requestedRaw = Number(options?.historyLimit);
    const requested =
      Number.isFinite(requestedRaw) && requestedRaw > 0
        ? Math.floor(requestedRaw)
        : HISTORY_WINDOW.DEFAULT_LIMIT;
    const limit = Math.min(requested, HISTORY_WINDOW.MAX_LIMIT);
    const includeSystem = options?.includeSystem !== false;

    const systemItems = includeSystem
      ? all.filter((m) => m?.role === "system")
      : [];
    const nonSystem = all.filter((m) => m?.role !== "system");

    // Restrict to items older than the cursor when one is supplied. `nonSystem`
    // and any cursor prefix both start at the same absolute offset, so `start`
    // below remains an absolute index into the full non-system sequence.
    let region = nonSystem;
    if (options?.before) {
      const cursor = String(options.before);
      const cursorIdx = nonSystem.findIndex((m) => this.historyItemId(m) === cursor);
      if (cursorIdx > -1) region = nonSystem.slice(0, cursorIdx);
    }

    let start = Math.max(0, region.length - limit);

    // Anchor the window on a `user` message so it never begins mid-exchange
    // (e.g. on an orphaned tool result or a continuation assistant turn).
    // Prefer expanding backwards to the nearest earlier user message: that
    // keeps the newest items, and never yields a smaller-than-requested or
    // empty window. Only fall forwards if no user message precedes the slice.
    if (region.length > 0) {
      let anchor = start;
      while (anchor > 0 && region[anchor]?.role !== "user") {
        anchor -= 1;
      }
      if (region[anchor]?.role === "user") {
        start = anchor;
      } else {
        while (start < region.length && region[start]?.role !== "user") {
          start += 1;
        }
      }
    }

    const kept = region.slice(start);
    const items = [...systemItems, ...kept];

    return {
      items,
      window: {
        total: all.length,
        returned: items.length,
        hasMoreBefore: start > 0,
        oldestId: kept.length > 0 ? this.historyItemId(kept[0]) || null : null,
        newestId:
          kept.length > 0
            ? this.historyItemId(kept[kept.length - 1]) || null
            : null,
      },
    };
  }

  /**
   * Whether a conversation already holds a system message in the message store.
   *
   * The embedded `history` array used to answer this (`$size: 1` with a system role), and the answer
   * decides whether a reused conversation needs the persona prompt pushed. The array no longer
   * records messages, so it would answer "no" for every conversation — and the reuse predicate now
   * treats an absent array as blank, so every reuse of a system-only conversation would append a
   * second persona prompt.
   *
   * Fails open to `false` ("no prompt yet, push one"): a fresh conversation is the common case, and a
   * missing persona prompt is worse than a duplicate one. A duplicate is also visible as two system
   * rows rather than silent.
   */
  private async conversationHasSystemPrompt(conversationId?: string): Promise<boolean> {
    if (!conversationId) return false;
    const store = this.getMessageStore();
    if (!store) return false;
    try {
      return await store.hasSystemMessage(conversationId);
    } catch {
      return false;
    }
  }

  /**
   * The message store, or null when it is unavailable.
   *
   * Reuses the lazily-constructed instance that dual-write already holds, so a
   * process keeps one repository and an unavailable store degrades to the Mongo
   * path instead of throwing.
   */
  private getMessageStore(): ReactorConversationMessageService | null {
    try {
      if (!this.messageMirror) {
        this.messageMirror = new ReactorConversationMessageService(undefined, { clientKey: () => this.context?.partner?.key });
      }
      return this.messageMirror.isAvailable() ? this.messageMirror : null;
    } catch {
      return null;
    }
  }

  /**
   * Resolve a bounded history window from the configured source.
   *
   * Repointing reads is a flag flip rather than a rewrite: with the source set
   * to `postgres` the window comes from the message table, which reproduces the
   * Mongo contract exactly (see ReactorConversationMessageService
   * .getHistoryWindow and scripts/checkWindowParity.ts, which compares the two
   * implementation-for-implementation on real transcripts).
   *
   * Fail-open: if Postgres is unavailable or errors, the pure array
   * implementation answers instead. A bounded window from the authoritative
   * array beats an empty transcript because a mirror hiccuped.
   *
   * NOTE: `before` is deliberately NOT forwarded from the getChatSession load
   * options because the pre-existing windowed read never honoured it there;
   * paging flows through getConversationHistoryPage. Forwarding it here would be
   * an unrelated behaviour change smuggled in with the cutover.
   */
  private async resolveHistoryWindow(
    conversationId: string,
    options: {
      historyLimit?: number;
      before?: string;
      includeSystem?: boolean;
      includeArchived?: boolean;
    }
  ): Promise<{ items: any[]; window: IReactorHistoryWindow }> {
    const store = this.getMessageStore();
    if (store) {
      try {
        const { items, window } = await store.getHistoryWindow(
          conversationId,
          {
            limit: options.historyLimit,
            before: options.before,
            includeSystem: options.includeSystem,
            includeArchived: options.includeArchived === true,
          }
        );
        // Decided here rather than in the window itself: the count is a client
        // affordance (whether to offer the expander), not part of the window
        // selection contract the parity check pins.
        window.archivedCount = await store.countArchived(conversationId);
        return { items, window };
      } catch (error) {
        (this.context as any)?.warn?.(
          "History window read from the message store failed",
          {
            conversationId,
            error: error instanceof Error ? error.message : String(error),
          }
        );
      }
    }

    // The store owns the window. If it cannot answer, an empty window is the only honest result —
    // there is no second copy of the transcript to fall back to.
    return {
      items: [],
      window: {
        total: 0,
        returned: 0,
        hasMoreBefore: false,
        oldestId: null,
        newestId: null,
        archivedCount: 0,
      },
    };
  }

  /**
   * The complete active transcript from the message store, for full reads
   * (LLM context assembly, MCP tool dispatch, the CLI transport).
   *
   * The store is the only source: the embedded array is retired, so there is no
   * second copy to fall back to. An unavailable or failing store degrades to an
   * empty transcript rather than to a stale array that would disagree with what
   * the user is shown.
   */
  private async loadActiveHistory(conversationId: string): Promise<any[]> {
    const store = this.getMessageStore();
    if (!store) return [];

    try {
      return store.toMessages(await store.getActiveMessages(conversationId));
    } catch (error) {
      (this.context as any)?.warn?.(
        "Full history read from the message store failed",
        {
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        }
      );
      return [];
    }
  }

  async getChatSession(args: {
    id: string;
    loadOptions?: IReactorConversationLoadOptions;
  }): Promise<
    TReactorConversationDocument & {
      context?: Reactory.Server.IReactoryContext;
      historyWindow?: IReactorHistoryWindow;
    }
  > {
    // The argument is the documented object shape `{ id, loadOptions? }`, and every
    // caller in this module passes it that way. A positional string would destructure
    // to `id === undefined` and only be caught further down as
    // "Invalid conversation ID format: undefined" — which is how a valid session id
    // was lost on the task-approval resume path. Reject a non-object argument here,
    // naming what was received, so a future positional call fails immediately and
    // legibly instead of after a confusing guard message.
    if ((args as any) === null || typeof (args as any) !== "object") {
      throw new Error(
        `Invalid conversation ID format: getChatSession expects { id: string }, received ${typeof args}`
      );
    }

    const { id, loadOptions } = args;

    this.sessionLog("debug", "Retrieving chat session", {
      chatSessionId: id,
      userId: this.context.user?._id,
    }, id);

    // Validate that the ID is a valid ObjectId
    if (!ObjectId.isValid(id)) {
      throw new Error(`Invalid conversation ID format: ${id}`);
    }

    const session: any = await ReactorConversationModel.findOne({
      _id: new ObjectId(id),
      // Never serve another client's conversation by id (WP-B2). Tolerant of
      // unstamped legacy documents — see conversationReadScope.
      ...this.conversationReadScope(),
    })
      .populate("user", "firstName lastName email avatar")
      .populate("files")
      .exec();

    if (!session) {
      throw new Error("Chat session not found");
    }

    // Window the history only when the caller asked for a bounded read.
    //
    // Callers that need the whole document — LLM assembly, MCP tool dispatch,
    // the CLI transport, and the personaId fallback in sendMessage — pass no
    // loadOptions and keep their existing behaviour. The GraphQL conversation
    // read always supplies loadOptions (the service defaults the limit), so a
    // long-running session cannot flood the UI with thousands of items.
    if (loadOptions) {
      const { items, window: historyWindow } = await this.resolveHistoryWindow(
        id,
        {
          historyLimit: loadOptions.historyLimit,
          includeSystem: true,
          includeArchived: loadOptions.includeArchived === true,
        }
      );
      session.history = items;
      session.historyWindow = historyWindow;
    } else {
      // Full read. The transcript comes from the message table, or every caller
      // that needs the whole conversation (LLM assembly, MCP toolsCall, the CLI
      // transport) would see whatever the retired array last held.
      session.history = await this.loadActiveHistory(id);
    }

    session.context = this.context;

    return session;
  }

  /**
   * Retrieve a page of older history items for a conversation.
   *
   * Used by the client's "load earlier messages" affordance. Pages are
   * system-free (the client already holds the system prompt) and anchored so
   * the oldest item is a `user` message.
   */
  /**
   * The messages displaced from a conversation by truncation/compaction, oldest
   * first — the "earlier, compacted" expander's read.
   *
   * Deliberately not anchored to a `user` message and not a window of the active
   * transcript: the archived set is a discrete block of superseded history, so
   * the active-transcript invariants (oldest item is a user message, paging over
   * non-system items) do not apply to it.
   */
  async getArchivedHistoryPage(args: {
    id: string;
    limit?: number;
  }): Promise<{ id: string; items: any[]; window: IReactorHistoryWindow }> {
    const { id, limit } = args;

    this.validateChatSessionId(id, "getArchivedHistoryPage");

    if (!ObjectId.isValid(id)) {
      throw new Error(`Invalid conversation ID format: ${id}`);
    }

    const session: any = await ReactorConversationModel.findOne({
      _id: new ObjectId(id),
      user: this.context.user,
    })
      .select("_id")
      .exec();

    if (!session) {
      throw new Error("Chat session not found");
    }

    const requested = Number(limit);
    const cap =
      Number.isFinite(requested) && requested > 0
        ? Math.floor(requested)
        : HISTORY_WINDOW.MAX_LIMIT;
    const max = Math.min(cap, ARCHIVED_READ_MAX);

    const decorate = (items: any[]): IReactorHistoryWindow => ({
      total: items.length,
      returned: items.length,
      hasMoreBefore: false,
      oldestId: items.length > 0 ? this.historyItemId(items[0]) || null : null,
      newestId:
        items.length > 0
          ? this.historyItemId(items[items.length - 1]) || null
          : null,
    });

    const store = this.getMessageStore();
    if (store) {
      try {
        const rows = await store.getAllArchivedMessages(id, max);
        const items = store.toMessages(rows);
        return { id, items, window: decorate(items) };
      } catch (error) {
        (this.context as any)?.warn?.(
          "Archived history read from the message store failed",
          {
            conversationId: id,
            error: error instanceof Error ? error.message : String(error),
          }
        );
      }
    }

    return { id, items: [], window: decorate([]) };
  }

  async getConversationHistoryPage(args: {
    id: string;
    before?: string;
    limit?: number;
    includeArchived?: boolean;
  }): Promise<{ id: string; items: any[]; window: IReactorHistoryWindow }> {
    const { id, before, limit } = args;

    this.validateChatSessionId(id, "getConversationHistoryPage");

    if (!ObjectId.isValid(id)) {
      throw new Error(`Invalid conversation ID format: ${id}`);
    }

    const session: any = await ReactorConversationModel.findOne({
      _id: new ObjectId(id),
      user: this.context.user,
    })
      .select("history")
      .exec();

    if (!session) {
      throw new Error("Chat session not found");
    }

    const { items, window: historyWindow } = await this.resolveHistoryWindow(
      id,
      {
        historyLimit: limit,
        before,
        includeSystem: false,
        includeArchived: args.includeArchived === true,
      }
    );

    return { id, items, window: historyWindow };
  }

  /**
   * Generate a context summary from a previous conversation session.
   * Used for cross-agent context sharing when a user switches personas.
   *
   * For short conversations (<500 estimated tokens), includes the full
   * user/assistant messages. For longer conversations, builds a condensed
   * summary of the key points.
   */
  private async generateContextSummary(sessionId: string): Promise<string | null> {
    const previousConversation = await ReactorConversationModel.findById(sessionId)
      .populate('user', 'firstName lastName')
      .exec();

    if (!previousConversation) {
      this.context.warn("Previous session not found for context sharing", { sessionId });
      return null;
    }

    // Filter to only user and assistant messages (skip system messages, tool calls)
    const relevantMessages = previousConversation.history.filter(
      (msg) => msg.role === "user" || msg.role === "assistant"
    );

    if (relevantMessages.length === 0) {
      return null;
    }

    const previousPersonaId = previousConversation.personaId;

    // Estimate token count of the relevant messages
    let estimatedTokens = 0;
    for (const msg of relevantMessages) {
      if (typeof msg.content === "string") {
        estimatedTokens += this.chunkingService.estimateTokenCount(msg.content);
      }
    }

    const TOKEN_THRESHOLD = 500;

    if (estimatedTokens <= TOKEN_THRESHOLD) {
      // Short conversation — include full messages
      const messageLines = relevantMessages.map((msg) => {
        const role = msg.role === "user" ? "User" : `Agent (${previousPersonaId})`;
        const content = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
        return `${role}: ${content}`;
      });

      return [
        `Context from previous conversation with agent "${previousPersonaId}" (session: ${sessionId}):`,
        ...messageLines,
      ].join("\n");
    }

    // Longer conversation — build a condensed summary from the messages
    // Take the first and last few messages to capture the topic and most recent state
    const firstMessages = relevantMessages.slice(0, 3);
    const lastMessages = relevantMessages.slice(-3);
    const summaryMessages = [
      ...firstMessages,
      ...(relevantMessages.length > 6 ? lastMessages : []),
    ];

    // Deduplicate in case conversation is short enough that slices overlap
    const seen = new Set<string>();
    const uniqueMessages = summaryMessages.filter((msg) => {
      const key = `${msg.role}:${msg.content}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const messageLines = uniqueMessages.map((msg) => {
      const role = msg.role === "user" ? "User" : `Agent (${previousPersonaId})`;
      const content = typeof msg.content === "string"
        ? (msg.content.length > 300 ? msg.content.substring(0, 300) + "..." : msg.content)
        : JSON.stringify(msg.content).substring(0, 300);
      return `${role}: ${content}`;
    });

    const totalMessages = relevantMessages.length;
    const omitted = totalMessages - uniqueMessages.length;

    return [
      `Context summary from previous conversation with agent "${previousPersonaId}" (session: ${sessionId}, ${totalMessages} messages):`,
      ...(omitted > 0 ? [`[${omitted} messages omitted for brevity]`] : []),
      ...messageLines,
    ].join("\n");
  }

  // Create a new conversation
  private async getNewConversation(
    persona: IAIPersona,
    options?: {
      use_case?: string;
      edges?: { name: string; value: string; edge_type: string }[];
    }
  ): Promise<TReactorConversationDocument> {
    // Conversations are scoped by use case, so a chat opened beside a content
    // editor never adopts an empty standalone session and vice versa.
    const useCase = options?.use_case || 'standalone';
    const edges = options?.edges || [];
    // The owning client (WP-B2). Stamped on the reuse update and the insert below,
    // and pinned on the reuse filter so a blank-looking conversation belonging to a
    // different client can never be selected as this client's "new" chat.
    const clientKey = this.resolveConversationClientKey();
    this.context.debug("Creating new conversation", {
      personaId: persona?.id,
      userId: this.context.user?._id,
      timestamp: new Date().toISOString(),
    });

    // Check if the persona is valid
    if (!persona || !persona.id) {
      this.context.error("Invalid persona provided for new conversation", {
        persona: persona,
        personaId: persona?.id,
        userId: this.context.user?._id,
      });
      throw new Error("Invalid persona");
    }

    // Check if the user is valid
    if (!this.context.user) {
      this.context.error("No user context found for new conversation", {
        personaId: persona.id,
      });
      throw new Error("User not found");
    }

    // Check if there's an existing empty conversation for this persona and user
    // Use findOneAndUpdate with atomic operation to prevent race conditions
    const reuseFilter = this.newConversationReuseFilter(persona.id, useCase);

    // The array above stopped being the record of usage when the write path cut over: it is no longer
    // written, so a conversation with hundreds of messages still reads as blank. The store is the only
    // authority on blankness, so it must decide — and it must decide over the **whole** candidate set,
    // not a sample of it.
    //
    // ── Why this restricts to a VERIFIED set instead of excluding the used ones ──
    //
    // The first version of this sampled the 25 most recent candidates, asked the store which held a
    // transcript, and applied `_id: { $nin: [those used ones] }`. That is a NEGATIVE filter over a
    // SAMPLE, and it is wrong once the `$exists: false` arm above is in play: that arm matches every
    // conversation whose array was retired — which is nearly all of them. Measured on this instance:
    //
    //   filter matches 199 · hold content 191 · genuinely blank 8 · sampled 25 · used-but-unexcluded 166
    //
    // The `$nin` removed the 25 samples and left the other 166 used conversations still matching, with
    // `sort: { started: -1 }` free to return the most recently *started* one. "New chat" therefore
    // opened an old transcript — reproduced 5/5, conversations carrying 12–761 rows.
    //
    // The fix inverts the polarity: keep only candidates the store has CONFIRMED blank. An allow-list
    // cannot leak a used conversation the way a deny-list over a sample can.
    //
    // The window is wider now (a blank conversation is often an older, never-used one, so it is less
    // likely to be among the newest 25) but still bounded — it selects `_id` only, so it is cheap.
    const reuseStore = this.getMessageStore();
    if (reuseStore) {
      const reuseCandidateLimit = 200;
      const candidates: any[] = await ReactorConversationModel.find(reuseFilter)
        .sort({ started: -1 })
        .limit(reuseCandidateLimit)
        .select("_id")
        .lean()
        .exec();

      const candidateIds = (candidates ?? []).map((candidate: any) => String(candidate._id));
      const withContent = await reuseStore.conversationsWithContent(candidateIds);

      // Positively verified blanks, preserving the most-recent-first order.
      const blankIds = candidateIds.filter((id: string) => !withContent.has(id));

      // `$in: []` matches nothing, so `findOneAndUpdate` returns null and the caller falls through to
      // creating a new conversation — the correct outcome when there is nothing blank to reuse.
      // Never widen this back to "everything the filter matched".
      reuseFilter._id = { $in: blankIds };

      if (blankIds.length === 0) {
        this.sessionLog(
          "info",
          "No verified-blank conversation to reuse — creating a new one",
          {
            personaId: persona.id,
            userId: this.context.user._id?.toString(),
            scanned: candidateIds.length,
            heldContent: withContent.size,
          },
          undefined,
          persona.id
        );
      }
    } else {
      // The store cannot answer, so blankness cannot be established at all. Refusing to reuse is the
      // safe direction: the cost is one extra conversation, where the alternative is dropping the user
      // into a transcript that has content.
      this.sessionLog(
        "warn",
        "Message store unavailable — not reusing a blank conversation (cannot verify it is blank)",
        { personaId: persona.id, userId: this.context.user._id?.toString() },
        undefined,
        persona.id
      );
      reuseFilter._id = { $in: [] };
    }

    const lastConversation = await ReactorConversationModel.findOneAndUpdate(
      reuseFilter,
      {
        $set: {
          started: new Date(),
          updated: new Date(),
          // A reused blank conversation takes on the caller's scope, so its
          // edges reflect what it is about to be used for.
          use_case: useCase,
          edges,
          // Stamp (or re-affirm) the owning client. `$set` applies to both the
          // update and the insert, so a newly created conversation carries the key
          // too; it must not also appear in `$setOnInsert`, which would collide.
          ...(clientKey ? { clientKey } : {}),
        },
        $setOnInsert: {
          // These fields will only be set if no document is found and a new one is created
          sseSessionId: new ObjectId().toString(),
        },
      },
      {
        new: true,
        sort: { started: -1 }, // Get the most recent one
        populate: "user",
      }
    ).exec();

    if (lastConversation) {
      // Ensure SSE session ID is properly set
      if (!lastConversation.sseSessionId) {
        lastConversation.sseSessionId = lastConversation._id.toString();
      }

      // Re-sync maxTokens against the provider registry: a `default`-branch
      // resolution is a failed lookup, not a real 200 000 — never let it shrink the
      // budget. The limit comes from the provider, never from the persona.
      const currentModelId = lastConversation.modelId || persona.modelId;
      const currentProviderId = lastConversation.providerId || persona.providerId;
      const resolution = await this.resolveModelContextLength(
        currentModelId,
        currentProviderId
      );
      const nextMaxTokens = this.resolvePersistedMaxTokens(
        lastConversation.maxTokens,
        resolution
      );

      if (nextMaxTokens !== undefined && lastConversation.maxTokens !== nextMaxTokens) {
        this.sessionLog("info", "Updating reused conversation maxTokens to match provider config", {
          conversationId: lastConversation._id?.toString(),
          oldMaxTokens: lastConversation.maxTokens,
          newMaxTokens: nextMaxTokens,
          modelId: currentModelId,
          branch: resolution.source,
        }, lastConversation._id?.toString(), persona.id);
        lastConversation.maxTokens = nextMaxTokens;
      }

      await lastConversation.save();

      this.sessionLog("info", "Reusing existing empty conversation", {
        conversationId: lastConversation._id?.toString(),
        personaId: persona.id,
        userId: this.context.user._id,
        historyLength: lastConversation.history?.length || 0,
      }, lastConversation._id?.toString(), persona.id);

      return lastConversation;
    }

    // The limit comes from the provider registry, never from the persona. Resolved
    // through the shared creation helper so it is never `null`: a conversation
    // created without a budget cannot reach a compaction threshold at all.
    const maxTokens = (await this.resolveConversationBudget({
      modelId: persona.modelId,
      providerId: persona.providerId,
    })).maxTokens;

    const conversationData: any = {
      personaId: persona.id,
      user: this.context.user,
      modelId: persona.modelId,
      providerId: persona.providerId,
      history: [],
      vars: {},
      meta: {
        summary: "Reactor Chat Session with agent " + persona.name,
        title: "Chat with " + persona.name,
      },
      macros: [],
      tools: [],
      started: new Date(),
      toolApprovalMode: ToolApprovalMode.PROMPT,
      tokenCount: 0,
      maxTokens,
      use_case: useCase,
      edges,
    };

    try {
      // Create conversation data with all required fields including sessionId
      const sessionId = new ObjectId();
      const conversationData: any = {
        _id: sessionId, // Set the _id explicitly to avoid multiple saves
        personaId: persona.id,
        user: this.context.user,
        // Owning client (WP-B2): a new conversation must carry the same tenant key
        // its message rows will be stamped with.
        clientKey: clientKey ?? undefined,
        modelId: persona.modelId,
        providerId: persona.providerId,
        history: [],
        vars: {},
        meta: {
          summary: "Reactor Chat Session with agent " + persona.name,
          title: "Chat with " + persona.name,
        },
        macros: [],
        tools: [],
        started: new Date(),
        toolApprovalMode: ToolApprovalMode.PROMPT,
        tokenCount: 0,
        maxTokens,
        sseSessionId: sessionId.toString(),
        updated: new Date(),
        use_case: useCase,
        edges,
      };

      this.sessionLog("debug", "Creating new conversation with pre-set IDs", {
        sessionId: sessionId.toString(),
        personaId: conversationData.personaId,
        userId: conversationData.user?.toString(),
        timestamp: new Date().toISOString(),
      }, sessionId.toString(), persona.id);

      // Create and save conversation in single atomic operation
      const conversation = (await ReactorConversationModel.create(
        conversationData
      )) as unknown as TReactorConversationDocument;

      // Validate the saved conversation
      this.validateConversationDocument(
        conversation,
        "getNewConversation",
        "after_save"
      );

      this.context.info("Successfully created new conversation", {
        conversationId: conversation._id?.toString(),
        sessionId: conversation._id?.toString(),
        personaId: conversation.personaId,
        userId: conversation.user?.toString(),
        tokenCount: conversation.tokenCount,
        maxTokens: conversation.maxTokens,
      });

      return conversation;
    } catch (error: any) {
      // Handle duplicate key errors gracefully
      if (error.code === 11000) {
        this.context.warn(
          "Duplicate conversation detected, attempting to find existing conversation",
          {
            personaId: persona.id,
            userId: this.context.user._id,
            error: error.message,
          }
        );

        // Try to find the existing conversation that was just created
        const existingConversation = await ReactorConversationModel.findOne({
          personaId: persona.id,
          user: this.context.user,
          started: conversationData.started,
        })
          .populate("user", "firstName lastName email avatar")
          .exec();

        if (existingConversation) {
          return existingConversation;
        }
      }

      // Re-throw the error if it's not a duplicate key error or if we can't find the existing conversation
      throw error;
    }
  }

  /**
   * Execute chat with the specified provider
   *
   * @param provider - The AI provider to use
   * @param chatSessionId - The chat session ID
   * @param persona - The AI persona configuration
   * @param chatArgs - The chat arguments
   * @returns The AI provider response
   */
  /**
   * When a structured-output request was made, parse the (JSON) response body
   * and expose it on the adapted chat message as `structuredContent`. The raw
   * string remains on `content` for backward compatibility. No-op for error
   * responses, non-structured requests, or content that isn't valid JSON.
   */
  private attachStructuredContent(
    adapted: any,
    providerConfig?: ReactorProviderConfig,
  ): any {
    if (
      !providerConfig?.structuredOutput ||
      !adapted ||
      adapted.__typename !== "ReactorChatMessage"
    ) {
      return adapted;
    }
    const parsed = parseStructuredContent(adapted.content, providerConfig);
    if (parsed !== undefined) {
      adapted.structuredContent = parsed;
    }
    return adapted;
  }

  /**
   * Checks the model a service loaded from the conversation, when it is not the one already
   * checked. OpenAIService and OllamaAIService send the conversation's stored model, which a
   * per-request model does not always replace: a chat left on a limited model could
   * otherwise keep using it while naming an allowed one.
   */
  private async assertLoadedModelAccess(
    provider: string,
    checkedModelId: string | undefined,
    service: unknown,
  ): Promise<void> {
    const loaded = (service as { chatState?: { modelId?: string } | null } | null)?.chatState?.modelId;
    if (!loaded || loaded === checkedModelId) return;
    await this.providerService.assertModelAccess(provider, loaded);
  }

  /**
   * Tells an initialized service how to cache its next request, using the settings of the model
   * that request will name.
   */
  private async configurePromptCaching(
    service: { requestModelId?: string; configurePromptCaching(caching: ResolvedPromptCaching): void },
    providerId: string,
    type: string,
    personaModelId?: string,
    oneShot?: boolean,
  ): Promise<void> {
    const modelId = service.requestModelId ?? personaModelId;
    service.configurePromptCaching(await this.promptCachingFor(providerId, type, modelId, oneShot));
  }

  /** How to cache a request to this model. A failed registry read falls back to the defaults. */
  private async promptCachingFor(
    providerId: string,
    type: string,
    modelId?: string,
    oneShot?: boolean,
  ): Promise<ResolvedPromptCaching> {
    let entry: Awaited<ReturnType<typeof this.providerService.getProvider>> | undefined;
    try {
      entry = await this.providerService.getProvider?.(providerId);
    } catch (error: any) {
      this.context?.debug?.(`Prompt caching settings unavailable for ${providerId}: ${error?.message}`);
    }
    const model = entry?.models?.find((candidate: { id: string }) => candidate.id === modelId);
    return resolvePromptCaching({
      type, providerType: entry?.providerType, providerId, modelId, oneShot,
      provider: entry?.promptCaching, model: model?.promptCaching, contextLength: model?.contextLength,
    });
  }

  /**
   * Forgets where the conversation's cache markers were, after messages were archived. Never
   * throws: a marker left behind no longer matches the transcript and is dropped when it is used.
   * Like other writes of conversation state, it only reaches a conversation of this user and tenant.
   */
  private async resetPromptCache(conversationId: string, reason: string): Promise<void> {
    try {
      await ReactorConversationModel.updateOne(
        thinkingExecutionScope(this.context, conversationId), resetPromptCacheUpdate(reason),
      ).exec();
    } catch (error: any) {
      this.sessionLog("warn", "Prompt cache markers were not reset", { conversationId, reason, error: error?.message }, conversationId);
    }
  }

  /** Stores where a turn left the cache markers. Costs a cache miss, never the turn, if it fails. */
  private async savePromptCache(conversationId: string | undefined, state?: PromptCacheState): Promise<void> {
    if (!conversationId || !state) return;
    try {
      const { filter, update } = savePromptCacheUpdate(state);
      await ReactorConversationModel.updateOne(
        { ...thinkingExecutionScope(this.context, conversationId), ...filter }, update,
      ).exec();
    } catch (error: any) {
      this.sessionLog("warn", "Prompt cache markers were not saved", { conversationId, error: error?.message }, conversationId);
    }
  }

  private async executeProviderChat(
    provider: string,
    chatSessionId: string | undefined,
    persona: IAIPersona,
    chatArgs: {
      personaId: string;
      chatSessionId?: string;
      message: string | any;
      role?: "user" | "assistant" | "tool" | "system";
      tool_name?: string;
      tool_args?: any;
      tool_call_id?: string;
      streamingMode?: StreamingMode;
      providerConfig?: ReactorProviderConfig;
      /**
       * `id` of the turn as persisted in the transcript before this call.
       * Forwarded so the provider can exclude it from the history it loads,
       * preventing the current turn from being sent to the model twice.
       */
      currentTurnMessageId?: string;
      /** Adapter notifies before response events, tool effects or persistence. */
      onResponseStarted?: () => void;
      responseLanguageState?: import('./language/responseLanguage').ResponseLanguageState;
      /** The prompt is never sent again, so nothing in it is worth caching. */
      oneShot?: boolean;
    }
  ): Promise<any> {
    // Access gate. Every chat request in this service goes through here: user turns, tool
    // continuations, delegated agents, workflows and compaction summaries. Hiding a model
    // from a list does not stop a request that names it; this does.
    await this.providerService.assertModelAccess(provider, persona?.modelId);
    if (!chatArgs.providerConfig?.thinkingResolved && persona?.modelId) {
      const entry = await thinkingModel(this.context, provider, persona.modelId);
      const snapshot = buildThinkingSnapshot({ turnId: new ObjectId().toHexString(), providerId: entry.provider.id,
        modelId: persona.modelId, type: entry.type, metadata: entry.model.thinking, modelMaxTokens: entry.model.maxOutputTokens,
        persona: persona.modelConfig, config: chatArgs.providerConfig });
      chatArgs.providerConfig = applyThinkingSnapshot(chatArgs.providerConfig, snapshot);
    }

    // Capability gate: fail fast (and clearly) when structured output is requested
    // on a provider/model that cannot honour it, instead of an opaque SDK 400.
    if (chatArgs.providerConfig?.structuredOutput) {
      const supported = await this.providerService.modelSupportsStructuredOutput(
        provider,
        persona?.modelId,
      );
      if (!supported) {
        throw new Error(
          `Model ${persona?.modelId ?? "(unknown)"} on provider ${provider} does not support structured output. ` +
          `Use a supported provider/model, or add the "structured-output" capability to the model in the registry.`,
        );
      }
    }

    // Provider IDs from the registry (e.g. providers.yaml) may be cased
    // arbitrarily (e.g. "Ollama"). Normalize so routing is case-insensitive;
    // otherwise a mismatch silently falls through to the OpenAI-compatible default.
    // Normalise the persona to the routed provider BEFORE handing off to a
    // provider service. `executeProviderChat` selects the *service* from
    // `provider`, but `OpenAIService.initializeClient` (and the other services)
    // derive the *endpoint and credentials* from `persona.providerId`. When the
    // two disagree - e.g. a client-tool continuation passing the base persona
    // while the conversation runs on another provider - the request silently
    // targets the wrong endpoint with the wrong key. Keeping one source of
    // truth here closes that class of bug for every caller.
    const routedPersona = await this.resolveRoutedPersona(provider, persona);

    // Route by provider type where the type has a dedicated service, so a
    // gateway registered as providerType "anthropic" reaches AnthropicService
    // and every providerType "bedrock" provider reaches AWSBedrockService.
    const serviceType =
      (await this.providerService.resolveServiceType?.(provider)) ?? provider?.toLowerCase();

    const llmStartTime = Date.now();
    try {
      switch (serviceType) {
        case "ollama":
          // Ollama uses the native Ollama Node SDK via OllamaAIService
          await this.ollamaService.initialize(chatSessionId, routedPersona, chatArgs.responseLanguageState);
          await this.assertLoadedModelAccess(provider, persona?.modelId, this.ollamaService);
          this.ollamaService.excludeInFlightTurn(chatArgs.currentTurnMessageId);
          await this.configurePromptCaching(this.ollamaService, provider, serviceType, persona?.modelId, chatArgs.oneShot);
          return await this.ollamaService.chat({
            ...chatArgs,
            persistState: false, // Don't persist here since we handle it in ReactorConversationService
          });

        case "google":
          // Google AI service implementation
          await this.googleAIService.initialize(chatSessionId, routedPersona, chatArgs.responseLanguageState);
          this.googleAIService.excludeInFlightTurn(chatArgs.currentTurnMessageId);
          return await this.googleAIService.chat({
            ...chatArgs,
            persistState: false, // Don't persist here since we handle it in ReactorConversationService
          });
        case "bedrock":
          // Amazon Bedrock (any providerType "bedrock" provider, e.g. one per region)
          if (!this.bedrockService) {
            throw new Error("The Amazon Bedrock service is not available on this server.");
          }
          await this.bedrockService.initialize(chatSessionId, routedPersona, chatArgs.responseLanguageState);
          this.bedrockService.excludeInFlightTurn(chatArgs.currentTurnMessageId);
          await this.configurePromptCaching(this.bedrockService, provider, serviceType, persona?.modelId, chatArgs.oneShot);
          {
            const completion = await this.bedrockService.chat({
              ...chatArgs,
              persistState: false, // Don't persist here since we handle it in ReactorConversationService
            });
            await this.savePromptCache(chatSessionId, this.bedrockService.takePromptCacheState());
            return completion;
          }
        case "anthropic":
          // Anthropic service implementation
          await this.anthropicService.initialize(chatSessionId, routedPersona, chatArgs.responseLanguageState);
          this.anthropicService.excludeInFlightTurn(chatArgs.currentTurnMessageId);
          await this.configurePromptCaching(this.anthropicService, provider, serviceType, persona?.modelId, chatArgs.oneShot);
          {
            const completion = await this.anthropicService.chat({
              ...chatArgs,
              persistState: false, // Don't persist here since we handle it in ReactorConversationService
            });
            await this.savePromptCache(chatSessionId, this.anthropicService.takePromptCacheState());
            return completion;
          }
        default:
          // x-ai, openai, copilot, and azure-openai use the same OpenAI-compatible service
          await this.openaiService.initialize(chatSessionId, routedPersona, chatArgs.responseLanguageState);
          await this.assertLoadedModelAccess(provider, persona?.modelId, this.openaiService);
          this.openaiService.excludeInFlightTurn(chatArgs.currentTurnMessageId);
          await this.configurePromptCaching(this.openaiService, provider, serviceType, persona?.modelId, chatArgs.oneShot);
          {
            const completion = await this.openaiService.chat({
              ...chatArgs,
              persistState: false, // Don't persist here since we handle it in ReactorConversationService
            });
            await this.savePromptCache(chatSessionId, this.openaiService.takePromptCacheState());
            return completion;
          }
      }
    } finally {
      if (this.context?.telemetry) {
        const durationSec = (Date.now() - llmStartTime) / 1000;
        this.context.telemetry.recordHistogram("reactor_llm_request_duration_seconds", durationSec, {
          provider: provider?.toLowerCase() || "unknown",
          model: persona?.modelId || "unknown",
          personaId: persona?.id || chatArgs.personaId || "unknown",
        });
      }
    }
  }

  /**
   * Send a message to an AI persona using one of the persona's *canned prompts*
   * — a named entry in the persona's `prompts` map (e.g. "commitReviewPrompt").
   *
   * The prompt template's `content` is rendered with the supplied `variables`
   * using the same `${var}` interpolation the system prompt uses, then delegated
   * to {@link sendMessage}, so tool execution, persistence, provider selection
   * and structured output (`providerConfig`) all behave exactly as for a normal
   * message.
   *
   * Like the rest of the service, failures are returned as a
   * `ReactorErrorResponse` (not thrown) so callers can branch on `__typename`.
   *
   * @param args.personaId  The AI persona id.
   * @param args.promptKey  The key into the persona's `prompts` map.
   * @param args.variables  Values for the template's `${...}` placeholders.
   * @param args.role       Message role (default "user").
   * @since 1.0.0
   */
  async sendCannedPrompt(args: {
    personaId: string;
    promptKey: string;
    variables?: Record<string, any>;
    chatSessionId?: string;
    role?: string;
    streamingMode?: StreamingMode;
    modelId?: string;
    providerId?: string;
    continueAfterTools?: boolean;
    images?: string[];
    toolApprovalMode?: ToolApprovalMode;
    parentSessionId?: string;
    providerAuthOverride?: {
      apiKey?: string;
      endpoint?: string;
      organization?: string;
      deploymentName?: string;
      apiVersion?: string;
    };
    providerConfig?: ReactorProviderConfig;
    /** Internal approval-resume marker; not accepted from GraphQL clients. */
    resumeThinking?: boolean;
    expectedThinkingTurnId?: string;
  }): Promise<any> {
    const { personaId, promptKey, variables = {}, role, ...rest } = args;

    if (!personaId || !promptKey) {
      return this.createErrorResponse(
        ReactorErrorCode.MISSING_REQUIRED_FIELD,
        "sendCannedPrompt requires both personaId and promptKey",
        { operation: "sendCannedPrompt", recoverable: false },
      );
    }

    // Resolve the persona (and its prompts map).
    let persona: IAIPersona;
    try {
      persona = await this.context
        .getService<AIPersonaProvider>("reactor.AIPersonaProvider@1.0.0", {
          chatSessionId: rest.chatSessionId,
        })
        .getPersona(personaId);
    } catch (e: any) {
      return this.createErrorResponse(
        ReactorErrorCode.PERSONA_NOT_FOUND,
        `Persona "${personaId}" could not be resolved: ${e?.message ?? e}`,
        { operation: "sendCannedPrompt", recoverable: false },
      );
    }

    const template = persona?.prompts?.[promptKey];
    if (!template || !template.content) {
      const available = persona?.prompts
        ? Object.keys(persona.prompts).join(", ") || "(none)"
        : "(none)";
      return this.createErrorResponse(
        ReactorErrorCode.INVALID_INPUT,
        `Canned prompt "${promptKey}" not found for persona "${personaId}". Available prompts: ${available}`,
        { operation: "sendCannedPrompt", recoverable: false },
      );
    }

    // Render the template with the same ${var} interpolation used for system
    // prompts (see AIProviderBase.createSystemPrompt). Missing variables throw a
    // ReferenceError which we surface as a clear, actionable error.
    let message: string;
    try {
      message = this.context.utils.lodash.template(template.content)({
        persona,
        tools: persona.tools,
        macros: persona.macros,
        user: {
          id: this.context.user?.id,
          fullName: this.context.user?.fullName?.(false),
          firstName: this.context.user?.firstName,
          lastName: this.context.user?.lastName,
        },
        date: new Date().toISOString(),
        ...variables,
      });
    } catch (e: any) {
      return this.createErrorResponse(
        ReactorErrorCode.INVALID_INPUT,
        `Failed to render canned prompt "${promptKey}" for persona "${personaId}": ${e?.message ?? e}. Ensure all template variables are supplied.`,
        {
          operation: "sendCannedPrompt",
          recoverable: false,
          details: { promptKey, providedVariables: Object.keys(variables) },
        },
      );
    }

    return this.sendMessage({
      ...rest,
      personaId,
      message,
      role: role || "user",
    });
  }

  /**
   * Send a message to an AI persona and get a response
   *
   * This is the core method for AI conversation handling. It supports creating new
   * conversations or continuing existing ones, with comprehensive error handling,
   * token management, and retry logic.
   *
   * Key Features:
   * - Atomic message history updates to prevent race conditions
   * - Automatic token counting and conversation truncation
   * - Multi-provider AI support (OpenAI, xAI, Google AI)
   * - Tool call processing and response adaptation
   * - Comprehensive error handling with retry logic
   *
   * @param args - Message sending arguments
   * @param args.personaId - ID of the AI persona to interact with
   * @param args.chatSessionId - Optional existing session ID, creates new if not provided
   * @param args.message - The message content (string or structured object)
   * @param args.role - Message role: "user", "assistant", "system", or "tool" (default: "user")
   * @param args.tool_name - Optional tool name for tool response messages
   * @param args.tool_args - Optional tool arguments for tool response messages
   * @param args.tool_call_id - Optional tool call ID for linking tool responses
   *
   * @returns Promise resolving to AI response with session information
   *
   * @throws {ReactorErrorResponse} When validation fails, conversation not found, or provider errors
   *
   * @example
   * ```typescript
   * // Send a simple user message
   * const response = await service.sendMessage({
   *   personaId: "assistant-v1",
   *   message: "Hello, how are you?",
   *   role: "user"
   * });
   *
   * // Continue existing conversation
   * const followUp = await service.sendMessage({
   *   personaId: "assistant-v1",
   *   chatSessionId: response.sessionId,
   *   message: "Tell me a joke",
   *   role: "user"
   * });
   *
   * // Send tool response
   * const toolResponse = await service.sendMessage({
   *   personaId: "assistant-v1",
   *   chatSessionId: "session123",
   *   message: "Tool executed successfully",
   *   role: "tool",
   *   tool_name: "search_database",
   *   tool_call_id: "call_abc123"
   * });
   * ```
   *
   * @remarks
   * - The method automatically handles token counting and conversation truncation
   * - Retries up to 3 times for retryable errors (network issues, rate limits)
   * - Creates new conversations when chatSessionId is not provided
   * - Validates user permissions for existing conversations
   * - Supports all configured AI providers with unified response format
   *
   * @since 1.0.0
   */
  /**
   * Refuse a turn when the user's budget is spent and enforcement is on.
   *
   * Called for two kinds of spend, both of which stand at the head of a fresh
   * provider request:
   *
   *  - `user-turn` — the top of `sendMessage`, before the retry loop, so a blocked
   *    turn cannot be retried into a charge.
   *  - `client-tool-continuation` — the continuation inside
   *    `completeClientToolCalls`. That path re-enters the provider loop after the
   *    browser reports its tool results, and it bypassed this gate entirely,
   *    making it the one route by which a spent budget could still buy calls: a
   *    `hardStop` bounded the user's *messages* but not the AI turns they
   *    indirectly triggered.
   *
   * Deliberately NOT applied to a `tool` continuation inside a single `sendMessage`.
   * That is mid-exchange and already counted against the turn's initial check;
   * re-checking per tool iteration would abort a loop part-way and strand an
   * assistant message whose tool calls can never be answered, which is a worse
   * state than the incremental spend it would prevent.
   *
   * Returns null when the turn may proceed — including when the gate cannot be
   * evaluated, because `checkUserBudget` fails open by design and says so in its
   * reason.
   *
   * `checkUserBudget` was previously correct and unreachable — called only by the
   * display resolver — so `hardStop: true` configured limits that could never take
   * effect.
   */
  private async enforceUsageBudget(
    userId: string | undefined,
    turnKind: "user-turn" | "client-tool-continuation",
    chatSessionId?: string,
    personaId?: string
  ): Promise<any | null> {
    if (!userId) return null;

    try {
      const usageService = this.context.getService<any>(
        "reactor.ReactorAIUsageService@1.0.0"
      );
      if (!usageService || typeof usageService.checkUserBudget !== "function") {
        return null;
      }

      const status = await usageService.checkUserBudget(userId);
      if (status?.allowed !== false) {
        // A warning is worth recording: the admin asked to be told before the
        // limit is hit, and the turn is the moment that matters.
        if (status?.status === "WARNING") {
          this.sessionLog(
            "warn",
            "AI usage budget is approaching its limit",
            { userId, percentageUsed: status.percentageUsed },
            chatSessionId,
            personaId
          );
        }
        return null;
      }

      this.sessionLog(
        "warn",
        "Refusing AI turn: usage budget exceeded with hard stop enabled",
        {
          userId,
          percentageUsed: status?.percentageUsed,
          reason: status?.reason,
        },
        chatSessionId,
        personaId
      );

      if (this.context?.telemetry) {
        this.context.telemetry.increment("reactor_budget_blocked_total", 1, {
          personaId: personaId || "unknown",
        });
      }

      return this.createErrorResponse(
        ReactorErrorCode.BUDGET_EXCEEDED,
        status?.reason ||
          "Your AI usage budget has been reached, so this request was not sent. " +
            "Ask an administrator to raise the limit.",
        { operation: "sendMessage", recoverable: false }
      );
    } catch (error: any) {
      // Fail open, matching `checkUserBudget`. A gate that cannot be evaluated
      // must not become a gate that blocks everyone.
      this.sessionLog(
        "warn",
        `Usage budget could not be evaluated, allowing the turn: ${error?.message}`,
        { userId },
        chatSessionId,
        personaId
      );
      return null;
    }
  }

  /**
   * How long a server-owned continuation will wait for the client to re-attach its
   * SSE transport before giving up on a *live* stream.
   *
   * Only a live stream is at stake: `sendEventToSession` buffers for a reconnect, so
   * the turn completes either way. The wait exists so the common case streams
   * normally instead of being replayed from the buffer. Measured from the live
   * session that opened this ticket, the client re-registers its transport about
   * 1.1 s after submitting tool results, so the default is comfortably above that
   * and still invisible to a user.
   */
  private continuationTransportWaitMs(): number {
    const configured = Number(process.env.REACTOR_CONTINUATION_TRANSPORT_WAIT_MS);
    if (Number.isFinite(configured) && configured >= 0) return configured;
    return 5_000;
  }

  /**
   * Decide whether this conversation currently has a usable SSE presentation channel,
   * polling briefly if a wait is permitted.
   *
   * Reports *why* it is not ready rather than a bare boolean, because the previous
   * silent version of this check is what made a discarded turn look like a stalled
   * provider: three different failure modes (no session id, no session, no transport)
   * all produced identical, unlogged silence.
   *
   * Re-resolves the session id on every pass: when the client reconnects it registers a
   * brand-new id, so a value captured before the wait would be stale exactly in the case
   * the wait is meant to cover.
   */
  private async awaitStreamingTransport(
    chatSessionId: string,
    waitMs: number,
  ): Promise<{
    ready: boolean;
    reason: "ready" | "no-session-id" | "no-session" | "no-transport" | "probe-error";
    sseSessionId: string | null;
    waitedMs: number;
    error?: string;
  }> {
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(0, waitMs);
    const POLL_MS = 100;

    for (;;) {
      let reason: "ready" | "no-session-id" | "no-session" | "no-transport" | "probe-error" = "ready";
      let sseSessionId: string | null = null;
      let error: string | undefined;

      try {
        sseSessionId = this.streamingSessionManager.getSessionId(chatSessionId) || null;
        if (!sseSessionId) {
          reason = "no-session-id";
        } else {
          const sseSession = await this.streamingSessionManager.getSession(sseSessionId);
          if (!sseSession) {
            reason = "no-session";
          } else if (!this.streamingTransportManager.hasTransport(sseSessionId)) {
            reason = "no-transport";
          }
        }
      } catch (probeError: any) {
        // A probe failure is reported, not thrown: it must not turn a recoverable
        // presentation problem into a failed turn. `waitedMs` still bounds the loop.
        reason = "probe-error";
        error = probeError?.message || String(probeError);
      }

      if (reason === "ready") {
        return { ready: true, reason, sseSessionId, waitedMs: Date.now() - startedAt };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {
          ready: false,
          reason,
          sseSessionId,
          waitedMs: Date.now() - startedAt,
          ...(error ? { error } : {}),
        };
      }

      await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, remaining)));
    }
  }

  /**
   * Serialise turns within one conversation.
   *
   * WHY THIS IS NOT THE `processing` FLAG
   *
   * The conversation document already carries `processing`, and it does not work for this. It is set
   * by `sendMessage` before the AUTO tool loop and cleared by *every* attempt's catch — including an
   * attempt that then retries. So a turn that fails once and retries reports itself as not
   * processing, and a second send accepted during that window runs concurrently with the first. That
   * is not theoretical: a live session shows four turns overlapping over ~90 seconds
   * (`Sending message` ×4 with distinct turn ids, then appends interleaved from two of them), which
   * is how a tool result ended up four messages later than the call it answered, and how an assistant
   * message ended up in the middle of an earlier turn's tool batch.
   *
   * A flag on the document cannot fix this, because the bug is *which turn owns it*. This map is
   * keyed on the conversation and held for the whole turn — across retries — and released only when
   * the turn is genuinely finished, in a `finally`.
   *
   * Process-local by design. Overlapping writes from one process are what the transcript shows; a
   * second process would need a lock in the shared store, which is a larger change and belongs with
   * multi-process deployment rather than inferred from a single instance. Recorded here so the
   * boundary is visible rather than assumed.
   */
  private static activeTurns: Map<string, { turnId: string; startedAt: number; personaId?: string }> = new Map();

  /**
   * Acquire the per-conversation turn lock, waiting briefly before giving up.
   *
   * Waiting rather than refusing outright, because the common case is legitimate: a user who did not
   * see a response yet sends "continue". Refusing that would be a poor answer to a reasonable
   * action, and interleaving it corrupts the transcript — so it queues. The wait is bounded because a
   * front-end timeout would otherwise leave the request hanging with no answer at all, and a turn that
   * is genuinely stuck should surface as a refusal that names the problem, not as silence.
   *
   * Returns a release function, or null when the lock could not be taken.
   */
  private async acquireConversationTurn(
    chatSessionId: string,
    personaId?: string
  ): Promise<(() => void) | null> {
    const POLL_MS = 250;
    const MAX_WAIT_MS = 30_000;
    const deadline = Date.now() + MAX_WAIT_MS;
    let announcedWait = false;

    while (ReactorConversationService.activeTurns.has(chatSessionId)) {
      if (Date.now() >= deadline) {
        const holder = ReactorConversationService.activeTurns.get(chatSessionId);
        this.sessionLog(
          "warn",
          "Refusing to start a turn while another turn holds this conversation — overlapping turns interleave appends and make the transcript invalid for providers. The client should retry once the running turn finishes.",
          {
            chatSessionId,
            runningFor: holder ? Date.now() - holder.startedAt : null,
            runningTurnId: holder?.turnId ?? null,
            waitedMs: MAX_WAIT_MS,
          },
          chatSessionId,
          personaId
        );
        return null;
      }

      if (!announcedWait) {
        announcedWait = true;
        this.sessionLog(
          "info",
          "Waiting for the in-flight turn on this conversation to finish before starting this one",
          { chatSessionId, maxWaitMs: MAX_WAIT_MS },
          chatSessionId,
          personaId
        );
      }

      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }

    const turnId = new ObjectId().toString();
    ReactorConversationService.activeTurns.set(chatSessionId, {
      turnId,
      startedAt: Date.now(),
      personaId,
    });

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const holder = ReactorConversationService.activeTurns.get(chatSessionId);
      // Only the owner releases. A later turn can hold the lock by the time a slow predecessor
      // finishes, and clearing it here would let a third turn in beside that one.
      if (holder?.turnId === turnId) {
        ReactorConversationService.activeTurns.delete(chatSessionId);
      }
    };
  }

  async sendMessage(args: {
    language?: string;
    languagePreference?: LanguagePreference;
    personaId?: string;
    chatSessionId?: string;
    message: string | any;
    role?: string;
    tool_name?: string;
    tool_args?: any;
    tool_call_id?: string;
    streamingMode?: StreamingMode;
    modelId?: string;
    providerId?: string;
    continueAfterTools?: boolean;
    images?: string[];
    toolApprovalMode?: ToolApprovalMode;
    parentSessionId?: string;
    providerAuthOverride?: {
      apiKey?: string;
      endpoint?: string;
      organization?: string;
      deploymentName?: string;
      apiVersion?: string;
    };
    providerConfig?: ReactorProviderConfig;
    /** Internal approval-resume marker; not accepted from GraphQL clients. */
    resumeThinking?: boolean;
    expectedThinkingTurnId?: string;
  }): Promise<any> {
    // One turn at a time per conversation. See `acquireConversationTurn` for why the `processing`
    // flag on the document is not sufficient and cannot be made to be.
    const lockId = args?.chatSessionId;
    // Before the lock, which would refuse a malformed id with an error of its own.
    if (lockId) this.validateChatSessionId(lockId, "sendMessage");
    if (lockId && (args.resumeThinking || args.continueAfterTools || args.role === 'tool') && !args.expectedThinkingTurnId) {
      const origin = await ReactorConversationModel.findOne(thinkingExecutionScope(this.context, lockId), { activeThinking: 1 }).lean().exec();
      if (!origin?.activeThinking?.turnId) throw new Error('Continuation has no originating snapshot; start a new turn');
      args = { ...args, expectedThinkingTurnId: origin.activeThinking.turnId };
    }
    const release = lockId ? await this.acquireConversationTurn(lockId, args?.personaId) : undefined;
    if (lockId && !release) return this.createErrorResponse(ReactorErrorCode.CONVERSATION_PROCESSING,
      'Another turn is already running on this conversation.', { operation: 'sendMessage', conversationId: lockId, recoverable: true });
    let durable: Awaited<ReturnType<typeof acquireThinkingTurn>> | undefined;
    let created: { id: string; token: string } | undefined;
    try {
      if (lockId) durable = await acquireThinkingTurn(this.context, lockId);
      return await this.sendMessageUnlocked(args, (id, token) => { created = { id, token }; }, durable?.token);
    } catch (error: any) {
      // A lock refusal is an answer, not an unhandled failure. It used to reach the
      // resolver and be flattened into MESSAGE_PROCESSING_ERROR with "try rephrasing
      // your message" — wrong advice for a live turn and useless for an orphaned lock.
      if (isThinkingTurnLockError(error)) {
        return this.createErrorResponse(
          error.orphaned ? ReactorErrorCode.CONVERSATION_LOCKED_ORPHANED : ReactorErrorCode.CONVERSATION_PROCESSING,
          error.message,
          {
            operation: 'sendMessage',
            conversationId: lockId,
            recoverable: true,
            suggestion: error.suggestion,
            details: { lockToken: error.lockToken ?? null, ...(error.details || {}) },
          },
        );
      }
      throw error;
    } finally {
      try {
        await durable?.release();
        if (created) await releaseThinkingTurn(this.context, created.id, created.token);
      } finally { release?.(); }
    }
  }

  private async sendMessageUnlocked(args: {
    language?: string;
    languagePreference?: LanguagePreference;
    personaId?: string;
    chatSessionId?: string;
    message: string | any;
    role?: string;
    tool_name?: string;
    tool_args?: any;
    tool_call_id?: string;
    streamingMode?: StreamingMode;
    modelId?: string;
    providerId?: string;
    continueAfterTools?: boolean;
    images?: string[];
    toolApprovalMode?: ToolApprovalMode;
    parentSessionId?: string;
    providerAuthOverride?: {
      apiKey?: string;
      endpoint?: string;
      organization?: string;
      deploymentName?: string;
      apiVersion?: string;
    };
    providerConfig?: ReactorProviderConfig;
    /** Internal approval-resume marker; not accepted from GraphQL clients. */
    resumeThinking?: boolean;
    expectedThinkingTurnId?: string;
  }, onNewConversation?: (id: string, token: string) => void, turnLockToken?: string): Promise<any> {
    let {
      personaId,
      chatSessionId,
      message,
      // the message could be user or tool.
      role = "user",
      tool_name,
      tool_args,
      tool_call_id,
      streamingMode = StreamingMode.NONE,
      modelId: modelIdOverride,
      providerId: providerIdOverride,
      continueAfterTools = false,
      images,
      toolApprovalMode: toolApprovalModeOverride,
      parentSessionId,
      providerAuthOverride,
      providerConfig,
    } = args;
    const { user } = this.context;
    // Validate request preference before any transcript side effects.
    nextResponseLanguage(undefined, {
      language: args.language, languagePreference: args.languagePreference,
      role: args.role, continueAfterTools: args.continueAfterTools,
    }, (user as any)?.il8n?.locale || 'en');


    // Budget gate, before any provider work is done or tokens are spent. Placed
    // after persona/session resolution so the refusal can be logged against the
    // right conversation, but before the retry loop so a blocked turn cannot be
    // retried into a charge.
    //
    // Gated only for a fresh user turn. A `tool` continuation here is mid-exchange
    // and already covered by the turn's initial check; the client-tool
    // continuation carries its own gate in `completeClientToolCalls`.
    if (role === "user") {
      const budgetRefusal = await this.enforceUsageBudget(
        user?._id ? String(user._id) : undefined,
        "user-turn",
        chatSessionId,
        personaId
      );
      if (budgetRefusal) return budgetRefusal;
    }

    // Validate chatSessionId BEFORE anything reads it.
    //
    // The persona fallback below re-reads the session by id, so an id that is
    // missing or malformed has to be rejected here — as the standard
    // ReactorErrorCode failure every other method raises — instead of surfacing
    // from `getChatSession` later as a raw "Invalid conversation ID format"
    // (and, on the continuation path, as an unhandled rejection). Validating
    // first also guarantees the fallback only ever runs on an id that passed.
    if (chatSessionId) {
      this.validateChatSessionId(chatSessionId, "sendMessage");
    }

    // Fallback: If personaId is missing, attempt to resolve it from existing session
    if (!personaId && chatSessionId) {
      // `getChatSession` takes an object — passing the id positionally
      // destructured `{ id }` to `undefined` and threw
      // "Invalid conversation ID format: undefined" after a valid id had been
      // handed to `continueToolExecution` by the task-approval path
      // (REACTORY-302016408/20261108/1108891525).
      const existingSession = await this.getChatSession({ id: chatSessionId });
      if (existingSession) {
        personaId = (existingSession as any).personaId || (existingSession as any).botId || (existingSession as any).persona?.id;
      }
    }

    if (chatSessionId) {
      this.cancelGraphingSchedule(chatSessionId);
    }

    const turnStartTime = Date.now();

    // Open this turn's interrupt epoch before any provider work happens, and report
    // anything left over from a previous turn.
    //
    // Opening the epoch here — not at the AUTO loop — is the point: the interrupt that
    // killed this conversation in REACTORY-302016408/20261104/2715764250 was recorded
    // twelve minutes before the turn it killed, and a check that only runs once a tool
    // batch is already in flight cannot tell the difference between "the user wants to
    // stop" and "the user wanted to stop a turn that is long gone".
    //
    // `turnEpoch` is 0 for a turn with no conversation id yet (the very first message of
    // a new conversation); the epoch is opened on the new conversation's id further down,
    // once it exists, exactly once per turn — never twice, because a second epoch inside
    // one turn would orphan an interrupt raised during the first half of it.
    let turnEpoch = chatSessionId
      ? this.beginTurnInterruptEpoch(chatSessionId, personaId)
      : 0;

    this.sessionLog("debug", "Sending message", {
      personaId,
      chatSessionId,
      messageLength: typeof message === "string" ? message.length : "object",
      role,
      userId: user?._id,
      turnEpoch,
      timestamp: new Date().toISOString(),
    }, chatSessionId, personaId);

    const maxRetries = 3;
    let lastError: any;
    // Captured exactly once outside retries. Mutable registry/defaults never reinterpret this turn.
    let thinkingSnapshot: ThinkingSnapshot | undefined;
    const logicalThinkingTurnId = new ObjectId().toHexString();
    // One identity per logical input, including creation and every provider retry.
    const inputMessageId = new ObjectId();
    let persistedTurnId: string | undefined;
    let responseProcessingStarted = false;
    let openingProviderRequestInFlight = false;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      openingProviderRequestInFlight = false;
      try {
        // Get the persona's provider
        const persona = await this.context
          .getService<AIPersonaProvider>("reactor.AIPersonaProvider@1.0.0", {
            chatSessionId,
          })
          .getPersona(personaId);

        // When resuming a conversation, the stored modelId/providerId take
        // precedence over persona defaults but are overridden by per-message values.
        let storedModelId: string | undefined;
        let storedProviderId: string | undefined;
        if (chatSessionId) {
          const stored = await ReactorConversationModel.findOne(
            { ...thinkingExecutionScope(this.context, chatSessionId), 'thinkingTurnLock.token': turnLockToken },
            { modelId: 1, providerId: 1 }
          ).lean().exec();
          storedModelId = stored?.modelId || undefined;
          storedProviderId = stored?.providerId || undefined;
        }

        let effectiveModelId = modelIdOverride || storedModelId || persona.modelId;
        const provider = await this.resolveConversationProvider(
          chatSessionId,
          persona,
          providerIdOverride,
          storedProviderId
        );
        if (!effectiveModelId) effectiveModelId = (await this.providerService.getProvider(provider))?.defaultModel;
        // Apply overrides: if caller specified a different model/provider, use it
        // A copy owned by this request: `persona` can be the registry's shared
        // object, and the credentials resolved below belong to this user only.
        // With a model / provider override the persona's config is dropped, since
        // it holds settings for the persona's own model and provider.
        let effectivePersona = toRequestPersona(persona, { modelId: effectiveModelId, providerId: provider });

        // Refuse a provider or model the user may not use before the message is saved, so a
        // refused message does not stay in the transcript. `executeProviderChat` checks
        // again for every request; this is only the earlier answer.
        await this.providerService.assertModelAccess(provider, effectiveModelId);

        if (!thinkingSnapshot) {
          const resolvedModel = await thinkingModel(this.context, provider, effectiveModelId);
          const canonicalProvider = resolvedModel.provider.id;
          const thinkingState = chatSessionId ? await ReactorConversationModel.findOne(
            thinkingExecutionScope(this.context, chatSessionId), { thinkingPreferences: 1, activeThinking: 1 }
          ).lean().exec() : undefined;
          if (chatSessionId && !thinkingState) throw new Error('Conversation not found');
          const continuation = continueAfterTools || role === 'tool' || args.resumeThinking === true;
          if (continuation && thinkingState?.activeThinking) {
            thinkingSnapshot = resumeThinkingSnapshot(thinkingState.activeThinking, canonicalProvider, effectiveModelId, args.expectedThinkingTurnId);
          } else {
            if (continuation) throw new Error('Continuation has no snapshot; start a new turn');
            thinkingSnapshot = buildThinkingSnapshot({ turnId: logicalThinkingTurnId, providerId: canonicalProvider,
              modelId: effectiveModelId, type: resolvedModel.type, metadata: resolvedModel.model.thinking,
              modelMaxTokens: resolvedModel.model.maxOutputTokens,
              persona: canonicalProvider.toLowerCase() === persona.providerId?.toLowerCase() && effectiveModelId === persona.modelId ? effectivePersona.modelConfig : {},
              preference: preferenceFor(thinkingState?.thinkingPreferences, canonicalProvider, effectiveModelId), config: providerConfig });
          }
        } else if (thinkingSnapshot.modelId !== effectiveModelId || thinkingSnapshot.providerId.toLowerCase() !== provider.toLowerCase()) {
          throw new Error('Model routing changed during retry; start a new turn');
        }
        providerConfig = applyThinkingSnapshot(providerConfig, thinkingSnapshot);

        // Save message to conversation history
        let conversation;
        // Identity of the turn persisted below. Threaded to the provider so it can
        // drop the duplicate copy that `loadChatState` reads back out of the
        // transcript (see `AIProviderBase.excludeInFlightTurn`). Left undefined on
        // the `continueAfterTools` path, which pushes nothing new.
        if (chatSessionId) {
          // For SSE streaming on a resumed session, check that the SSE transport
          // is connected *before* persisting the message.  If the session/transport
          // is missing we return a ReactorInitiateSSE response so the client can
          // establish the SSE connection first, then re-send the message.
          if (streamingMode === "SSE") {
            // Is there a live presentation channel for this turn?
            //
            // The answer used to be a silent gate: if any of session id, session or
            // transport was missing, this returned an SSE-init response and the turn
            // simply ended. Nothing was logged, so the last line before the silence
            // was the provider-routing decision — which is why
            // REACTORY-302016408/20261104/523706518 read for two days as "the provider
            // went quiet" when in fact no provider request was ever made.
            //
            // For a USER send that contract is sound: the response asks the client to
            // reconnect the stream and re-send, and the client does exactly that (the
            // log shows the refusal and the re-send ~600 ms apart).
            //
            // For a SERVER-OWNED CONTINUATION it is fatal. The continuation is started
            // by `completeClientToolCalls` in an un-awaited background task after the
            // tool results have already been persisted, so nothing will ever re-send
            // it: there is no user gesture to repeat. A gate that refuses therefore
            // does not defer the turn, it discards it — leaving an assistant
            // `tool_call` answered in the transcript with no reply to it, and a client
            // waiting on a stream that will never emit. That is the whole defect.
            //
            // So a continuation waits briefly for the transport to come back (the
            // client re-registers about a second after submitting results) and, if it
            // still has not, PROCEEDS ANYWAY. Proceeding is safe because a missing
            // subscriber is a presentation problem, not a computation one:
            // `StreamingTransportManager.sendEventToSession` buffers events when no
            // transport is reachable and replays them on reconnect, and the transcript
            // is the source of truth regardless. Dropping the turn is never the lesser
            // evil here.
            // A retry whose input was already committed also cannot ask the client
            // to re-send: that would append the same logical input again.
            const serverOwnedContinuation = continueAfterTools || role === "tool" || !!persistedTurnId;
            const readiness = await this.awaitStreamingTransport(
              chatSessionId,
              serverOwnedContinuation ? this.continuationTransportWaitMs() : 0,
            );

            if (!readiness.ready) {
              this.sessionLog(
                serverOwnedContinuation ? "warn" : "debug",
                serverOwnedContinuation
                  ? "[sendMessage] no SSE transport for a server-owned continuation; continuing without one (events buffer and replay on reconnect) rather than discarding the turn — nothing would ever re-send it"
                  : "[sendMessage] no SSE transport; returning an SSE-init response so the client can reconnect and re-send",
                {
                  conversationId: chatSessionId,
                  reason: readiness.reason,
                  waitedMs: readiness.waitedMs,
                  sseSessionId: readiness.sseSessionId,
                  continueAfterTools,
                  role,
                },
                chatSessionId,
                personaId,
              );
            }

            if (!readiness.ready && !serverOwnedContinuation) {
              // Fetch the conversation without modifying it so we can build the SSE init response
              const existingConversation = await ReactorConversationModel.findOne(
                { ...thinkingExecutionScope(this.context, chatSessionId), 'thinkingTurnLock.token': turnLockToken },
              ).populate("user", "firstName lastName email avatar").exec();

              if (!existingConversation) {
                const errorResponse = this.createErrorResponse(
                  ReactorErrorCode.CONVERSATION_NOT_FOUND,
                  `Chat session with id ${chatSessionId} not found or you do not have permission to access it.`,
                  {
                    operation: "sendMessage",
                    conversationId: chatSessionId,
                    recoverable: false,
                  },
                );
                throw new Error(errorResponse.message);
              }

              return this.createInitiateSSEResponse(
                chatSessionId,
                existingConversation as unknown as ReactorConversationDocument,
              );
            }
          }

          // Guard: an empty user message is a lightweight SSE re-establishment probe
          // sent by the client to (re)connect the SSE transport.  We must NOT add
          // it to history or call the AI provider — doing so causes the AI to
          // "hallucinate" a response with no real user input.
          const isEmptyProbe =
            role === "user" &&
            !continueAfterTools &&
            (!message || (typeof message === "string" && message.trim() === ""));

          if (isEmptyProbe) {
            const probeConv = await ReactorConversationModel.findOne(
              { ...thinkingExecutionScope(this.context, chatSessionId), 'thinkingTurnLock.token': turnLockToken },
            ).populate("user", "firstName lastName email avatar").exec();

            if (!probeConv) {
              throw new Error(
                `Chat session with id ${chatSessionId} not found or you do not have permission to access it.`
              );
            }

            this.sessionLog(
              "debug",
              "Empty user-message probe — returning SSE init without calling AI",
              { chatSessionId, streamingMode },
              chatSessionId,
              personaId,
            );

            return this.createInitiateSSEResponse(
              chatSessionId,
              probeConv as unknown as ReactorConversationDocument,
            );
          }

          this.sessionLog("debug", "Finding existing conversation", {
            chatSessionId,
            userId: this.context.user?._id,
            timestamp: new Date().toISOString(),
            continueAfterTools,
          }, chatSessionId, personaId);

          if (continueAfterTools || persistedTurnId) {
            // Retries reuse the persisted input; continuations reuse tool results.
            // Load the conversation without appending another message.
            conversation = await ReactorConversationModel.findOne(
              { ...thinkingExecutionScope(this.context, chatSessionId), 'thinkingTurnLock.token': turnLockToken },
            ).populate("user", "firstName lastName email avatar").exec();
          } else {
            // Use findOneAndUpdate to atomically find and update the conversation
            // This prevents race conditions that could lead to duplicate creation
            // Build content-parts array when images are provided (vision models)
            const messageContent: string | any[] =
              images && images.length > 0 && typeof message === "string"
                ? [
                    { type: "text", text: message },
                    ...images.map((url) => ({
                      type: "image_url",
                      image_url: { url },
                    })),
                  ]
                : message;
            const messageToAdd = {
              _id: inputMessageId,
              id: inputMessageId,
              role: role as any,
              content: messageContent,
              timestamp: new Date(),
              tool_name,
              tool_args,
              tool_call_id,
            };

            conversation = await ReactorConversationModel.findOneAndUpdate(
              { ...thinkingExecutionScope(this.context, chatSessionId), 'thinkingTurnLock.token': turnLockToken },
              {
                $push: { history: messageToAdd },
                $set: {
                  updated: new Date(),
                  ...(modelIdOverride ? { modelId: modelIdOverride } : {}),
                  ...(providerIdOverride ? { providerId: providerIdOverride } : {}),
                },
              },
              { new: true, upsert: false }
            )
              .populate("user", "firstName lastName email avatar")
              .exec();

            // Phase 3 step 3a dual-write, applied AFTER the write so the row is
            // keyed on the `_id` Mongo assigned rather than the provisional one.
            if (conversation) persistedTurnId = String(messageToAdd.id);
            await this.mirrorPersistedAppend(chatSessionId, conversation, messageToAdd);
          }

          // Generate a title from the first user message (fire-and-forget)
          if (
            role === "user" &&
            conversation &&
            !(conversation as any).title
          ) {
            this.generateConversationTitle(
              conversation._id.toString(),
              message,
            );
          }

          // Validate the found/updated conversation
          this.validateConversationDocument(
            conversation,
            "sendMessage",
            "existing_conversation"
          );

          if (!conversation) {
            const errorResponse = this.createErrorResponse(
              ReactorErrorCode.CONVERSATION_NOT_FOUND,
              `Chat session with id ${chatSessionId} not found or you do not have permission to access it.`,
              {
                operation: "sendMessage",
                conversationId: chatSessionId,
                recoverable: false,
              }
            );
            throw new Error(errorResponse.message);
          }

          // Reconcile client-tool calls that have already blown their deadline, BEFORE
          // this turn's payload is built. See
          // `reconcileAbandonedClientToolsBeforeDispatch` for why this observation point
          // is the one that matters.
          await this.reconcileAbandonedClientToolsBeforeDispatch(
            conversation as any,
            conversation._id.toString(),
            personaId,
            { token: turnLockToken!, turnId: conversation.activeThinking?.turnId }
          );

          // Update token count and check limits in single atomic operation
          const tokenStatus = await this.updateTokenCountAndCheckLimits(
            conversation._id.toString()
          );

          // Check if truncation or compaction is needed based on updated token count
          //
          // `tokenStatus.maxTokens` is a concrete number: `updateTokenCountAndCheckLimits`
          // backfills a null limit from the provider registry. The reduction target is
          // therefore the model's real window rather than a per-consumer guess — and if
          // it is ever missing anyway, the substitution is logged instead of silently
          // becoming 200 000.
          if (
            tokenStatus.shouldTruncate ||
            tokenStatus.exceedsLimit ||
            tokenStatus.percentageUsed >= TOKEN_LIMITS.COMPACTION_THRESHOLD * 100
          ) {
            const thresholdConversationId = conversation._id.toString();
            const storedBudget = tokenStatus.maxTokens;
            const reductionBudget =
              typeof storedBudget === "number" && storedBudget > 0
                ? storedBudget
                : this.logDefaultMaxTokensSubstitution(
                    thresholdConversationId,
                    (conversation as any).modelId,
                    (conversation as any).providerId,
                  );
            const truncationTarget =
              reductionBudget * TOKEN_LIMITS.TRUNCATION_TARGET_MULTIPLIER;

            this.sessionLog("warn",
              `Token threshold reached (${Math.round(tokenStatus.percentageUsed)}%), initiating history reduction before dispatch`,
              {
                conversationId: thresholdConversationId,
                currentTokens: tokenStatus.currentTokens,
                maxTokens: reductionBudget,
                percentageUsed: tokenStatus.percentageUsed,
                shouldTruncate: tokenStatus.shouldTruncate,
                exceedsLimit: tokenStatus.exceedsLimit,
              }, thresholdConversationId, personaId
            );

            // `success: true` from compaction covers two no-op outcomes ("nothing to
            // archive" and "system messages exceed the target"). Recorded so the
            // growth guard can say whether a compaction actually ran.
            let compactionResult: {
              success: boolean;
              tokensBefore: number;
              tokensAfter: number;
              messagesArchived: number;
            } | null = null;

            if (tokenStatus.shouldTruncate) {
              await this.truncateConversationHistory(
                thresholdConversationId,
                truncationTarget
              );
            } else {
              try {
                compactionResult = await this.compactConversationHistory(
                  thresholdConversationId,
                  tokenStatus.currentTokens,
                  reductionBudget,
                  streamingMode,
                );

                if (didCompactionReduceTokens(compactionResult)) {
                  this.sessionLog("info", "Auto-compaction reduced the transcript", {
                    conversationId: thresholdConversationId,
                    tokensBefore: compactionResult.tokensBefore,
                    tokensAfter: compactionResult.tokensAfter,
                    messagesArchived: compactionResult.messagesArchived,
                    maxTokens: reductionBudget,
                  }, thresholdConversationId, personaId);
                } else {
                  // The compaction reported success but the transcript did not shrink.
                  // This is the measured gap behind "a delegated session reached 271 810
                  // tokens against a 200 000 fallback": the caller only fell back to
                  // truncation when compaction THREW, so a no-op compaction left the
                  // conversation over budget forever.
                  this.sessionLog("warn",
                    "Auto-compaction did not reduce the transcript — falling back to truncation",
                    {
                      conversationId: thresholdConversationId,
                      tokensBefore: compactionResult?.tokensBefore ?? tokenStatus.currentTokens,
                      tokensAfter: compactionResult?.tokensAfter ?? tokenStatus.currentTokens,
                      messagesArchived: compactionResult?.messagesArchived ?? 0,
                      maxTokens: reductionBudget,
                    }, thresholdConversationId, personaId
                  );
                  await this.truncateConversationHistory(
                    thresholdConversationId,
                    truncationTarget
                  );
                }
              } catch (compactionErr: any) {
                this.sessionLog("warn", `Auto-compaction failed, falling back to truncation: ${compactionErr.message}`, {
                  conversationId: thresholdConversationId,
                }, thresholdConversationId, personaId);
                await this.truncateConversationHistory(
                  thresholdConversationId,
                  truncationTarget
                );
              }
            }

            const freshConv = await ReactorConversationModel.findById(conversation._id).exec();
            if (freshConv) {
              conversation = freshConv;
            }

            // Delegated-growth guard. A sub-agent has nobody watching it, so an
            // unbounded transcript reads as "the agent stopped" rather than "the
            // budget was not applied". If a delegated conversation is still above a
            // configured multiple of its resolved limit AFTER the turn-boundary
            // reduction, the reduction did not work — say so, with whether a
            // compaction actually ran.
            // Derived from the document as well as the turn args: continuations (AUTO
            // loop, client-tool completions) send only `chatSessionId`, so trusting the
            // argument alone would skip the guard for most of a delegated run.
            const delegatedParentSessionId =
              parentSessionId || (conversation as any)?.parentSessionId || null;

            if (delegatedParentSessionId) {
              const guardMultiplier = resolveDelegationGrowthGuardMultiplier();
              const guardLimit = reductionBudget * guardMultiplier;
              const tokensAfterReduction =
                (conversation as any)?.tokenCount ?? tokenStatus.currentTokens;
              const compactionReduced = didCompactionReduceTokens(compactionResult);
              // Judge the worst point of this turn: a compaction that DID reduce the
              // transcript has already handled the growth.
              const observedTokens = Math.max(
                tokenStatus.currentTokens,
                tokensAfterReduction,
              );

              if (observedTokens > guardLimit && !compactionReduced) {
                this.sessionLog("warn",
                  "[delegation-guard] delegated conversation remains above its growth guard after history reduction — compaction is not holding the budget",
                  {
                    conversationId: thresholdConversationId,
                    parentSessionId: delegatedParentSessionId,
                    modelId: (conversation as any)?.modelId ?? null,
                    providerId: (conversation as any)?.providerId ?? null,
                    maxTokens: reductionBudget,
                    guardMultiplier,
                    guardLimit,
                    tokensBeforeReduction: tokenStatus.currentTokens,
                    tokensAfterReduction,
                    compactionRan: !!compactionResult,
                    compactionReduced,
                  }, thresholdConversationId, personaId
                );
              }
            }
          }
        } else {
          // Create new conversation only when no chatSessionId is provided
          const sessionId = new ObjectId();
          // Hoisted so the same object can be handed to `mirrorPersistedAppend` as the fallback.
          // A brand-new document is exempt from the strip policy, so `$push` lands and Mongo owns
          // this item's `_id` — the mirror must be given the item, not left to infer it.
          const initialHistoryItem = {
            // Mongo and the message store must expose the SAME identity: the
            // store rehydrates `id` from mongo_id (the embedded item's _id).
            _id: inputMessageId,
            id: inputMessageId,
            role: role as any,
            content: images?.length && typeof message === 'string'
              ? [{ type: 'text', text: message }, ...images.map(url => ({ type: 'image_url', image_url: { url } }))]
              : message,
            timestamp: new Date(),
            tool_name,
            tool_args,
            tool_call_id,
          };
          // Creation-time budget. This is the path every newly created conversation
          // takes — including a delegated (blocking) sub-agent — and it used to omit
          // `maxTokens` entirely. The schema default `null` then survived, the model's
          // declared window was never applied, `percentageUsed` was computed against
          // nothing, and no compaction threshold could ever be reached. That is how a
          // delegated run reached 271 810 tokens against a 1 000 000-token model.
          const creationBudget = await this.resolveConversationBudget({
            conversationId: sessionId.toString(),
            modelId: effectiveModelId,
            providerId: provider,
          });

          conversation = new ReactorConversationModel({
            personaId,
            thinkingTurnLock: thinkingLockDescriptor(logicalThinkingTurnId),
            user,
            // Owning client (WP-B2): keep the session document and its message
            // rows on the same tenant key.
            clientKey: this.context?.partner?.key ?? undefined,
            modelId: effectiveModelId,
            providerId: provider,
            // The model's declared context window, resolved from the provider
            // registry — never `null`, so the budget is enforced from the first turn.
            maxTokens: creationBudget.maxTokens,
            history: streamingMode === 'SSE' ? [] : [initialHistoryItem],
            vars: {},
            meta: {
              summary: "Reactor Chat Session with agent " + persona.name,
              title: "Chat with " + persona.name,
            },
            // A delegated (headless) session must never be handed client-side tools:
            // there is no browser to run them, and advertising one is what let the
            // AUTO loop pause on a tool that could never be answered. Interactive
            // sessions keep every tool — the browser is exactly where they run.
            macros: parentSessionId ? serverOnly(persona.macros) : (persona.macros || []),
            tools: parentSessionId ? serverOnly(persona.tools) : (persona.tools || []),
            started: new Date(),
            sseSessionId: sessionId,
            // A delegated conversation is headless: nothing can approve or execute
            // a tool call in the browser, so PROMPT/PLAN/SAFE_AUTO would leave the
            // model's tool_calls unexecuted and the turn would end on its opening
            // line while the caller was told the delegation completed. `AUTO` is
            // the only mode that runs the tools on the server, so headless
            // sessions are pinned to it; interactive sessions keep the requested
            // mode (default PROMPT).
            toolApprovalMode: resolveToolApprovalMode({
              parentSessionId,
              requested: toolApprovalModeOverride,
              interactiveDefault: ToolApprovalMode.PROMPT,
            }),
            parentSessionId: parentSessionId || null,
          });

          this.sessionLog("debug", "Saving new conversation in sendMessage", {
            sessionId: sessionId.toString(),
            personaId: conversation.personaId,
            userId: conversation.user?.toString(),
            timestamp: new Date().toISOString(),
          }, sessionId.toString(), personaId);

          await conversation.save();
          onNewConversation?.(conversation._id.toString(), logicalThinkingTurnId);
          // Retry the same persisted conversation; do not orphan a locked first
          // attempt by creating another document when the provider fails.
          chatSessionId = conversation._id.toString();
          turnLockToken = logicalThinkingTurnId;
          if (streamingMode === 'SSE') {
            // Create only the session until its presentation channel is ready. The
            // client re-sends the input after SSE init; nothing has been appended yet.
            const readiness = await this.awaitStreamingTransport(chatSessionId, 0);
            if (!readiness.ready) {
              return this.createInitiateSSEResponse(chatSessionId, conversation as unknown as ReactorConversationDocument);
            }
            conversation = await ReactorConversationModel.findOneAndUpdate(
              { ...thinkingExecutionScope(this.context, chatSessionId), 'thinkingTurnLock.token': turnLockToken },
              { $push: { history: initialHistoryItem } }, { new: true }
            ).exec();
            if (!conversation) throw new Error('Conversation turn lock changed before initial message persistence');
          }
          persistedTurnId = String(initialHistoryItem.id);

          // Dual-write the initial message of a brand-new conversation. The document is saved by
          // now, so `history[0]` carries Mongo's `_id` and wins over the fallback; the fallback is
          // supplied so the mirror is never left with nothing to write.
          await this.mirrorPersistedAppend(
            conversation._id.toString(),
            conversation,
            (conversation.history?.[0] as any) ?? initialHistoryItem
          );

          // Generate a title from the first user message (fire-and-forget)
          if (role === "user") {
            this.generateConversationTitle(
              conversation._id.toString(),
              message,
            );
          }

          // Validate the newly created conversation
          this.validateConversationDocument(
            conversation,
            "sendMessage",
            "new_conversation"
          );

          // Update token count for new conversation
          await this.updateConversationTokenCount(conversation._id.toString());
        }

        // Persist separately from history so compaction, persona changes and
        // server-owned tool continuations retain language without prompt drift.
        let previousLanguageState = (conversation as any).responseLanguageState;
        let inheritedLanguage: string | undefined;
        if (!previousLanguageState?.uiLanguage && parentSessionId) {
          const parent = await ReactorConversationModel.findOne({
            _id: parentSessionId, user: this.context.user._id, ...this.conversationReadScope(),
          }).exec();
          if (parent) {
            previousLanguageState = (parent as any).responseLanguageState;
            inheritedLanguage = previousLanguageState?.responseLanguage;
          }
        }
        const responseLanguageState = nextResponseLanguage(
          previousLanguageState?.uiLanguage ? previousLanguageState : undefined,
          { language: args.language, languagePreference: args.languagePreference, role, continueAfterTools, message },
          (this.context.user as any)?.il8n?.locale || 'en',
        );
        if (inheritedLanguage && args.language == null && args.languagePreference == null) {
          responseLanguageState.responseLanguage = inheritedLanguage;
        }
        await persistResponseLanguage(ReactorConversationModel, conversation._id, this.context.user._id, responseLanguageState);
        await ReactorConversationModel.updateOne(
          thinkingExecutionScope(this.context, conversation._id.toString()),
          { $set: { activeThinking: thinkingSnapshot } }
        ).exec();
        conversation.activeThinking = thinkingSnapshot;
        (conversation as any).responseLanguageState = responseLanguageState;

        // Get provider adapter
        const adapter = await this.providerService.getAdapter(provider);

        // Execute chat with the specified provider
        // Resolve user/app credentials and inject into persona config.
        // Per-request sessionOverride (client-supplied, never persisted) takes priority.
        const resolvedCreds = await this.providerService.resolveProviderCredentials(
          provider,
          effectivePersona.config,
          providerAuthOverride
        );
        effectivePersona = withResolvedCredentials(effectivePersona, resolvedCreds);

        openingProviderRequestInFlight = true;
        let response = await this.executeProviderChat(
          provider,
          chatSessionId,
          effectivePersona,
          {
            personaId,
            chatSessionId,
            message: images && images.length > 0 && typeof message === "string"
              ? [
                  { type: "text", text: message },
                  ...images.map((url) => ({
                    type: "image_url",
                    image_url: { url },
                  })),
                ]
              : message,
            role: role as "user" | "assistant" | "tool" | "system",
            tool_name,
            tool_args,
            tool_call_id,
            streamingMode,
            providerConfig,
            currentTurnMessageId: persistedTurnId,
            onResponseStarted: () => { responseProcessingStarted = true; },
            responseLanguageState,
          }
        );

        openingProviderRequestInFlight = false;
        if (response) response.responseLanguage = responseLanguageState.responseLanguage;

        // Once response persistence/tool execution starts, retrying the opening
        // request could replay completed actions. Only pre-response failures retry.
        responseProcessingStarted = true;
        response = await this.processAIResponse(
          response,
          conversation,
          message,
          streamingMode,
          turnStartTime,
          { providerId: provider, modelId: effectiveModelId }
        );

        // Server-side auto tool execution loop for AUTO mode.
        // When the AI returns tool calls and the conversation is in AUTO mode,
        // execute tools directly on the server instead of round-tripping to the client.
        const effectiveConversationId = chatSessionId || conversation._id.toString();

        // The first message of a new conversation has no id at `sendMessage` entry, so
        // its epoch could not be opened there. Open it now — once, on the id the
        // conversation was created with. `turnEpoch === 0` is the marker for "not yet
        // opened", and only that case opens one.
        if (!turnEpoch) {
          turnEpoch = this.beginTurnInterruptEpoch(effectiveConversationId, personaId);
        }

        await ReactorConversationModel.findByIdAndUpdate(
          effectiveConversationId,
          { $set: { processing: true, updated: new Date() } }
        ).exec();
        const responseToolCalls = response?.tool_calls || response?.choices?.[0]?.message?.tool_calls || [];
        if (
          conversation.toolApprovalMode === ToolApprovalMode.AUTO &&
          responseToolCalls.length > 0
        ) {
          // Budget for the tool EXECUTION loop. Resolution order and the
          // platform default live in `./toolIterations`, shared with the
          // provider-internal loop so the two can never disagree about what the
          // workflow asked for, and can never fall back to different defaults.
          const MAX_TOOL_ITERATIONS = resolveMaxToolIterations(
            (conversation as any).maxToolIterations,
          );
          let iteration = 0;
          let hasClientToolsPending = false;
          // The calls the turn will pause on, in the order they were forwarded.
          //
          // Kept beside the boolean because the pause now reports *which* calls it is
          // waiting for: a boolean cannot tell a client what to resume, and re-deriving
          // the list from the transcript at emit time would race the very placeholder
          // rows this loop just wrote.
          let pendingClientToolCalls: Array<{ toolCallId: string; toolName: string }> = [];

          // Per-turn keepalive for the AUTO tool loop.
          //
          // This is NOT the only thing keeping an idle stream alive, and it is
          // not what covers a supervised approval wait:
          //
          // - A supervised (non-AUTO) turn *returns* the tool calls to the
          //   client and stops; the user may sit on the approval prompt for
          //   minutes with no turn running, so this interval is not created at
          //   all. That wait is covered by StreamingTransportManager's
          //   heartbeat sweep, which sweeps every registered transport on its
          //   own cadence regardless of turn state or approval mode.
          // - While the AUTO loop is running, the sweep covers this turn too.
          //   This interval is therefore a redundant safety net inside one
          //   turn, kept because it fires from the loop's own timeline.
          //
          // Both paths call the same transport method and are throttled by the
          // manager's lastWriteAt check, so they emit ONE cadence of named
          // `heartbeat` frames (plus the proxy-facing comment) and never
          // interleave keepalives into an active token stream.
          const heartbeatInterval = streamingMode === StreamingMode.SSE
            ? setInterval(() => {
                // Throttled inside the manager: emits only if the stream has
                // been silent for a full heartbeat interval.
                this.streamingTransportManager.sendHeartbeatToSession(effectiveConversationId);
              }, 15_000)
            : null;

          try {
            while (
            (response?.tool_calls?.length > 0 || response?.choices?.[0]?.message?.tool_calls?.length > 0) &&
            iteration < MAX_TOOL_ITERATIONS &&
            // A provider that exhausted its own tool loop returns the calls it has
            // already executed. Re-entering here would execute that whole batch a
            // second time and then ask the provider for yet another turn, so stop
            // and let the post-loop check take the truncation/pause path.
            readToolLoopTruncation(response) === null
          ) {
            // Check for user-initiated interruption before each iteration.
            //
            // Epoch-scoped, and that is the whole fix. `takeTurnInterrupt` returns a stop
            // verdict only for an interrupt stamped with THIS turn's epoch; one left over
            // from an earlier turn is reported at WARN and ignored instead of breaking the
            // loop. Asking "is a flag set?" — which is what this used to do — cannot tell
            // the two apart, and is how a flag set twelve minutes earlier killed a turn at
            // `iteration = 0` with nothing in the log but "interrupted by user after 0
            // iteration(s)" (ticket REACTORY-302016408/20261104/2715764250).
            //
            // The check sits ahead of `iteration++` and ahead of any classification, so
            // whatever it stops is never executed, deferred, refused, or given a result —
            // hence the WARN naming every abandoned call below.
            const interruptVerdict = this.takeTurnInterrupt(effectiveConversationId, turnEpoch, personaId);

            if (interruptVerdict.stop) {
              const reason = interruptVerdict.reason;

              // Name every call being thrown away before leaving. This batch was never
              // classified, so the per-iteration summary below will not run for it and
              // these calls will never be answered: without this line the only trace is
              // a line that reads exactly like a turn with nothing to do.
              const abandoned = this.reportAbandonedToolCalls({
                conversationId: effectiveConversationId,
                personaId,
                toolCalls: response?.tool_calls || response?.choices?.[0]?.message?.tool_calls || [],
                iteration,
                turnEpoch,
                reason,
                cause: "user interrupt",
              });

              this.sessionLog("warn",
                `[sendMessage] AUTO mode: interrupted by user after ${iteration} iteration(s)`,
                {
                  conversationId: effectiveConversationId,
                  reason,
                  turnEpoch,
                  abandonedToolCallIds: abandoned.meta.abandonedToolCallIds,
                },
                effectiveConversationId, personaId
              );

              if (streamingMode === StreamingMode.SSE) {
                const interruptEvent: InterruptedStreamingEvent = {
                  type: StreamingEventType.INTERRUPTED,
                  sessionId: effectiveConversationId,
                  conversationId: effectiveConversationId,
                  messageId: new ObjectId().toString(),
                  timestamp: new Date(),
                  data: {
                    iterationsCompleted: iteration,
                    reason,
                  },
                };
                await this.streamingTransportManager.sendEventToSession(effectiveConversationId, interruptEvent);
              }
              break;
            }

            iteration++;
            const toolCalls = response.tool_calls || response.choices[0].message.tool_calls;

            // Classified as we go, so the summary line written after the batch
            // reports what actually happened. It used to be written *before*
            // classification and counted every call as "executing N tool(s)
            // server-side", then skipped one of those same tools as client-side —
            // two classification paths disagreeing inside a single iteration, and
            // a transcript that misreported a client tool as server-executed.
            const batch = createAutoToolBatch();

            // Partition tool calls into server-executable and client-only.
            // Client tools (runat: 'client') cannot be executed on the server —
            // persist a placeholder and forward to the client via SSE.
            // If any client tools are present in this batch, the AUTO loop will
            // pause after executing server tools, waiting for the client to
            // report results via ReactorCompleteClientToolCalls.
            // A tool is client-routed when the session says so, when the macro
            // registry says so, or when it belongs to a client macro's own tool
            // list. Checking only the session's own arrays was not enough: a
            // session that never recorded a client macro — the stale-session case
            // `syncClientCapabilities` repairs — left the tool unrecognised, and
            // the model's call then failed the turn instead of being forwarded to
            // the browser that could actually run it.
            const clientToolNames = this.collectClientRoutedToolNames(conversation);

            // Whether this turn has a client able to execute browser-side tools.
            // A delegated sub-agent never does; neither does any non-SSE turn.
            // Client tools are REFUSED (and the loop continues) on a headless turn
            // rather than forwarded-and-paused — the pause is what silently stalled
            // delegated agents after a call or two, because no browser ever answers.
            const headlessTurn = isHeadlessTurn(conversation, streamingMode);

            // Every tool this conversation actually declares, server or client.
            //
            // A model can ask for a tool that is not in here at all — most often a
            // client-only capability (the `chart` tool has no server-side macro
            // definition, so it exists only if the browser reported it) for a
            // session whose conversation document never recorded it. Without this
            // set the model's request was passed to `executeMacro`, which threw
            // `Macro chart not found in chat session`, failing the whole turn and
            // — because the failure path re-resolves the provider — risking the
            // follow-up request being routed to the default OpenAI-compatible
            // endpoint instead of the conversation's own provider.
            const knownToolNames = new Set<string>();
            for (const t of (conversation.tools || [])) {
              const name = (t as any).function?.name || (t as any).name;
              if (name) knownToolNames.add(name);
            }
            for (const m of (conversation.macros || [])) {
              const name = (m as any).alias || (m as any).name;
              if (name) knownToolNames.add(name);
            }

            hasClientToolsPending = false;
            pendingClientToolCalls = [];

            for (const toolCall of toolCalls) {
              const toolName = toolCall.function?.name;

              // Parse the model's arguments defensively.
              //
              // This is the one throwable statement ahead of the per-tool `try` below.
              // A malformed `arguments` string therefore escaped the per-tool catch
              // entirely, aborted the batch before any call was classified, and left the
              // loop's own catch to report it as a failed *turn* — with nothing naming the
              // call that was actually broken. Naming it here, at WARN, is what makes the
              // abort attributable; the rethrow keeps the existing failure semantics
              // (the turn still fails) rather than silently inventing a result shape for
              // arguments nobody could read.
              let toolArgs: any;
              try {
                toolArgs = typeof toolCall.function?.arguments === 'string'
                  ? JSON.parse(toolCall.function.arguments)
                  : toolCall.function?.arguments;
              } catch (argumentError: any) {
                this.sessionLog("warn",
                  `[sendMessage] AUTO mode: abandoning tool call ${toolName || '(unnamed)'} (${toolCall.id || 'no-call-id'}) — its arguments are not valid JSON: ${argumentError.message}`,
                  {
                    toolName: toolName || null,
                    toolCallId: toolCall.id || null,
                    rawArguments: typeof toolCall.function?.arguments === 'string'
                      ? toolCall.function.arguments.slice(0, 500)
                      : null,
                    conversationId: effectiveConversationId,
                    iteration,
                  },
                  effectiveConversationId,
                  personaId
                );
                throw argumentError;
              }

              // Fail fast on a tool this conversation does not declare.
              //
              // The model is told, in the tool result, exactly what went wrong and
              // the turn continues — rather than the whole request failing with an
              // opaque macro error the model cannot act on. A client-only tool
              // that was not registered for this session is called out by name,
              // because that is the actionable cause.

              if (toolName && !knownToolNames.has(toolName)) {
                // Consult the macro registry as well as the session's own tools.
                // The session's recorded set can be stale — see
                // `syncClientCapabilities` — and the registry may still know the
                // name, including the case that matters most here: a macro the
                // server knows runs in the browser.
                //
                // The decision itself lives in `classifyUndeclaredToolCall` so the
                // policy is a pure function that can be asserted without standing
                // up the AUTO loop.
                const verdict = this.classifyUndeclaredToolCall(toolName, conversation);

                // A client tool the registry vouches for is forwarded, not refused.
                // The browser can run it, so continuing the turn is strictly better
                // than failing it merely because this session never recorded the
                // capability.
                if (verdict.forwardToClient) {
                  // A browser could run this, but only an interactive turn has one.
                  // On a headless turn there is nobody to forward to, so refusing
                  // — rather than pausing — is what keeps the delegated agent moving.
                  if (headlessTurn) {
                    await this.persistHeadlessClientToolRefusal({
                      conversationId: effectiveConversationId,
                      toolCall,
                      toolName,
                      personaId,
                    });
                    batch.deferredClientTools.push(toolName);
                    continue; // Skip to next tool call
                  }

                  hasClientToolsPending = true;
                  pendingClientToolCalls.push({ toolCallId: String(toolCall.id), toolName });
                  batch.deferredClientTools.push(toolName);

                  // The plumbing — placeholder persistence, mirror, SSE forward —
                  // lives in its own method so it can be exercised directly. It was
                  // inline here, reachable only by standing up a provider, an SSE
                  // transport and Mongo, which meant the two things most likely to
                  // be silently wrong (the placeholder row's shape and the emitted
                  // event) had no test at all.
                  await this.persistClientToolForwarding({
                    conversationId: effectiveConversationId,
                    toolCall,
                    toolName,
                    streamingMode,
                    personaId,
                  });

                  continue; // Skip to next tool call
                }

                const message = verdict.message;

                this.sessionLog(
                  "warn",
                  `[sendMessage] AUTO mode: refusing undeclared tool "${toolName}"`,
                  {
                    conversationId: effectiveConversationId,
                    refusalReason: verdict.reason,
                    knownTools: [...knownToolNames].slice(0, 40),
                  },
                  effectiveConversationId,
                  personaId
                );

                const undeclaredEntry = {
                  id: new ObjectId(),
                  role: 'tool' as const,
                  content: message,
                  tool_call_id: toolCall.id,
                  tool_name: toolName,
                  timestamp: new Date(),
                  tool_results: [],
                  tool_errors: [{ code: 'TOOL_NOT_DECLARED', message }],
                };

                const undeclaredUpdated = await ReactorConversationModel.findOneAndUpdate(
                  { _id: effectiveConversationId },
                  { $push: { history: undeclaredEntry }, $set: { updated: new Date() } },
                  { new: true }
                ).exec();

                await this.mirrorPersistedAppend(
                  effectiveConversationId,
                  undeclaredUpdated,
                  undeclaredEntry
                );

                batch.refusedTools.push(toolName);
                continue; // Skip to next tool call
              }

              // Skip client-only tools — they can only run in the browser.
              // Store a placeholder tool result so the AI provider receives a
              // response for this tool_call_id and the conversation can proceed.
              if (clientToolNames.has(toolName)) {
                // Headless turns have no browser to run this in. Answer the call
                // with an explicit refusal and continue, instead of forwarding and
                // pausing for a result that will never arrive.
                if (headlessTurn) {
                  await this.persistHeadlessClientToolRefusal({
                    conversationId: effectiveConversationId,
                    toolCall,
                    toolName,
                    personaId,
                  });
                  batch.deferredClientTools.push(toolName);
                  continue; // Skip to next tool call
                }

                hasClientToolsPending = true;
                pendingClientToolCalls.push({ toolCallId: String(toolCall.id), toolName });
                batch.deferredClientTools.push(toolName);
                this.sessionLog("info", `[sendMessage] AUTO mode: skipping client-side tool "${toolName}" — will be forwarded to client`, {
                  toolName,
                  conversationId: effectiveConversationId,
                }, effectiveConversationId, personaId);

                // Persist a placeholder tool result in conversation history
                //
                // Hoisted so the mirror receives the item that was pushed. The `$push` is stripped
                // for an existing document, so `updated.history` cannot be used to recover it: its
                // last entry is the *previous* message. Passing `undefined` here is what left the
                // assistant's `tool_call` unanswered and permanently wedged the conversation.
                const clientToolPlaceholder = {
                  id: new ObjectId(),
                  role: 'tool',
                  content: `[Client-side tool "${toolName}" will be executed in the user\'s browser. The result is not available server-side.]`,
                  tool_call_id: toolCall.id,
                  tool_name: toolName,
                  timestamp: new Date(),
                  tool_results: [] as any[],
                };

                const clientToolPlaceholderUpdated = await ReactorConversationModel.findOneAndUpdate(
                  { _id: effectiveConversationId },
                  {
                    $push: { history: clientToolPlaceholder },
                    $set: { updated: new Date() },
                  },
                  { new: true }
                ).exec();

                await this.mirrorPersistedAppend(
                  effectiveConversationId,
                  clientToolPlaceholderUpdated,
                  clientToolPlaceholder
                );

                // Forward the tool call to the client via SSE so the client can execute it
                if (streamingMode === StreamingMode.SSE) {
                  try {
                    const clientToolEvent = StreamingEventFactory.createToolCallEvent(
                      toolCall.id,
                      toolName,
                      typeof toolCall.function?.arguments === 'string'
                        ? toolCall.function.arguments
                        : JSON.stringify(toolCall.function?.arguments || {}),
                      false,
                      undefined,
                      {
                        sessionId: effectiveConversationId,
                        conversationId: effectiveConversationId,
                        messageId: new ObjectId().toString(),
                      },
                    );
                    await this.streamingTransportManager.sendEventToSession(effectiveConversationId, clientToolEvent);
                  } catch (sseError: any) {
                    this.sessionLog("warn", `[sendMessage] AUTO mode: failed to forward client tool via SSE: ${sseError.message}`, {
                      toolName,
                      conversationId: effectiveConversationId,
                    }, effectiveConversationId, personaId);
                  }
                }
                continue; // Skip to next tool call
              }

              // Notify the client that a tool is being invoked so it can show progress in AUTO mode
              if (streamingMode === StreamingMode.SSE) {
                try {
                  const toolCallEvent = StreamingEventFactory.createToolCallEvent(
                    toolCall.id,
                    toolName,
                    typeof toolCall.function?.arguments === 'string'
                      ? toolCall.function.arguments
                      : JSON.stringify(toolCall.function?.arguments || {}),
                    false,
                    undefined,
                    {
                      sessionId: effectiveConversationId,
                      conversationId: effectiveConversationId,
                      messageId: new ObjectId().toString(),
                    },
                  );
                  await this.streamingTransportManager.sendEventToSession(effectiveConversationId, toolCallEvent);
                } catch (sseError: any) {
                  this.sessionLog("warn", `[sendMessage] AUTO mode: failed to send tool_call SSE event: ${sseError.message}`, {
                    toolName,
                    conversationId: effectiveConversationId,
                  }, effectiveConversationId, personaId);
                }
              }

              // Atomically mark this tool call as 'running' in MongoDB
              await this.updateToolCallStatus(effectiveConversationId, toolCall.id, 'running');

              batch.executedServerTools.push(toolName);

              try {
                const macroResult = await this.executeMacro({
                  macro: toolName,
                  personaId,
                  chatSessionId: effectiveConversationId,
                  calledBy: 'server-auto',
                  callId: toolCall.id,
                  args: toolArgs,
                });

                // Send tool_call completion event so the client knows this tool finished
                if (streamingMode === StreamingMode.SSE) {
                  try {
                    // Extract a displayable result from the macro response.
                    // The adapted response may wrap the actual output in tool_results.
                    const toolResultContent = macroResult?.tool_results?.[0]?.content
                      ?? macroResult?.tool_results?.[0]?.result
                      ?? macroResult?.content
                      ?? undefined;
                    const toolCompleteEvent = StreamingEventFactory.createToolCallEvent(
                      toolCall.id,
                      toolName,
                      typeof toolCall.function?.arguments === 'string'
                        ? toolCall.function.arguments
                        : JSON.stringify(toolCall.function?.arguments || {}),
                      true, // isComplete: true
                      toolResultContent,
                      {
                        sessionId: effectiveConversationId,
                        conversationId: effectiveConversationId,
                        messageId: new ObjectId().toString(),
                      },
                    );
                    await this.streamingTransportManager.sendEventToSession(effectiveConversationId, toolCompleteEvent);
                  } catch (sseError: any) {
                    this.sessionLog("warn", `[sendMessage] AUTO mode: failed to send tool_call complete SSE event: ${sseError.message}`, {
                      toolName,
                      conversationId: effectiveConversationId,
                    }, effectiveConversationId, personaId);
                  }
                }
              } catch (toolError: any) {
                // The dispatcher's own record of a macro failure.
                //
                // This is the ONLY place a tool that reached `executeMacro` can fail
                // without the transcript noticing, so it names the tool AND the
                // `tool_call_id` the provider will key the result on. Without the id the
                // line could not be joined to the assistant message's `tool_calls`, which
                // is precisely the question asked when a call has no result: was it never
                // dispatched, or did it fail? Ticket
                // REACTORY-302016408/20261104/2715764250 was diagnosed by hand because the
                // answer was not in the log.
                this.sessionLog("warn", `[sendMessage] AUTO tool execution failed for ${toolName} (${toolCall.id}): ${toolError.message}`, {
                  toolName,
                  toolCallId: toolCall.id,
                  conversationId: effectiveConversationId,
                  iteration,
                });
                await this.updateToolCallStatus(effectiveConversationId, toolCall.id, 'error');
                // Add an error tool result to history so the AI knows the tool failed.
                //
                // The error result is what *closes* the tool call, so it must not be skipped: a
                // failed tool whose result is missing is indistinguishable, to the provider, from a
                // tool that was never answered. Hoisted and passed explicitly for that reason.
                const toolExecErrorEntry = {
                  id: new ObjectId(),
                  role: 'tool',
                  content: `Error executing tool ${toolName}: ${toolError.message}`,
                  tool_call_id: toolCall.id,
                  tool_name: toolName,
                  timestamp: new Date(),
                  tool_results: [] as any[],
                };

                const toolExecErrorUpdated = await ReactorConversationModel.findOneAndUpdate(
                  { _id: effectiveConversationId },
                  {
                    $push: { history: toolExecErrorEntry },
                    $set: { updated: new Date() },
                  },
                  { new: true }
                ).exec();

                await this.mirrorPersistedAppend(
                  effectiveConversationId,
                  toolExecErrorUpdated,
                  toolExecErrorEntry
                );
              }
            }

            // One truthful line per iteration, after classification. `tools` is
            // exactly the set the server ran; client-routed and refused calls are
            // reported separately so a transcript can never claim a client tool
            // was executed server-side.
            const batchSummary = describeAutoToolBatch(batch, iteration);
            this.sessionLog(
              "info",
              batchSummary.message,
              { ...batchSummary.meta, conversationId: effectiveConversationId },
              effectiveConversationId,
              personaId
            );

            // If any client tools are pending, pause the AUTO loop.
            // The client will execute these tools and call
            // ReactorCompleteClientToolCalls to persist results and
            // continue the AI processing loop.
            if (hasClientToolsPending) {
              this.sessionLog("info", `[sendMessage] AUTO mode: pausing — client-side tool(s) pending. Server will resume when client reports results via ReactorCompleteClientToolCalls.`, {
                conversationId: effectiveConversationId,
              }, effectiveConversationId, personaId);
              break;
            }

            // Send tool results back to AI to get the next response
            response = await this.executeProviderChat(
              provider,
              effectiveConversationId,
              effectivePersona,
              {
                personaId,
                chatSessionId: effectiveConversationId,
                message: '',
                role: 'tool',
                streamingMode,
                providerConfig,
              }
            );
            response = await this.processAIResponse(
              response,
              conversation,
              '',
              streamingMode,
              turnStartTime,
              { providerId: provider, modelId: (effectivePersona as any)?.modelId }
            );
          }

          // Two independent loops share this budget: the one below (tool batches
          // executed by this service) and the provider-internal model round-trip
          // loop. If EITHER stops at its limit the turn is truncated, and a
          // truncated turn must take the pause path — reporting it as complete is
          // how a reviewer approves a partial fix (ticket
          // REACTORY-302016408/20261017/3478149265).
          const providerTruncation = readToolLoopTruncation(response);
          const truncatedByProvider = providerTruncation !== null && iteration < MAX_TOOL_ITERATIONS;

          if (iteration >= MAX_TOOL_ITERATIONS || providerTruncation !== null) {
            // Report the budget that was actually hit. When the provider's inner
            // loop exhausted first, its own counters describe the turn; reusing the
            // outer `iteration` would claim a 200-call run completed 1 of 200.
            const iterationsCompleted = truncatedByProvider
              ? (providerTruncation!.iterationsCompleted ?? iteration)
              : iteration;
            const iterationBudget = truncatedByProvider
              ? (providerTruncation!.maxToolIterations ?? MAX_TOOL_ITERATIONS)
              : MAX_TOOL_ITERATIONS;

            this.sessionLog("warn", `[sendMessage] AUTO tool execution reached max iterations (${iterationBudget}${truncatedByProvider ? ', provider tool loop' : ''})`, {
              conversationId: effectiveConversationId,
              iterationsCompleted,
              iterationBudget,
              truncatedByProvider,
            }, effectiveConversationId, personaId);

            const partialContent = response?.choices?.[0]?.message?.content || response?.content || '';

            // Add assistant message so the user sees the pause. The wording states
            // plainly that the turn was truncated: "completed" alone is what made a
            // capped run look finished in the transcript.
            // Per-item so the mirror can receive the same object as the fallback.
            const iterationLimitItem = {
              id: new ObjectId(),
              role: 'assistant',
              content: `I've completed ${iterationsCompleted} tool call iterations and reached the configured limit of ${iterationBudget}. The turn was truncated — the work is not finished. You can adjust the limit and continue, or accept the current results.`,
              timestamp: new Date(),
            };

            const iterationLimitItemUpdated = await ReactorConversationModel.findOneAndUpdate(
              { _id: effectiveConversationId },
              {
                $push: { history: iterationLimitItem },
                $set: { updated: new Date(), processing: false },
              },
              // Required by the mirror: it reads the persisted item, which needs the
              // `_id` Mongo assigns on write.
              { new: true }
            ).exec();

            await this.mirrorPersistedAppend(
              effectiveConversationId,
              iterationLimitItemUpdated,
              iterationLimitItem
            );

            const componentFqn = 'core.WorkflowTaskApproval@1.0.0';
            const componentProps = {
              sessionId: effectiveConversationId,
              chatSessionId: effectiveConversationId,
              personaId,
              persona: {
                id: effectivePersona?.id,
                name: effectivePersona?.name,
                avatar: effectivePersona?.avatar,
              },
              iterationsCompleted,
              maxIterations: iterationBudget,
              title: 'Tool Execution Limit Reached',
              description: `The agent completed ${iterationsCompleted} of ${iterationBudget} allowed tool calls and paused. You can approve additional iterations to continue.`,
              pendingTools: (response?.tool_calls || response?.choices?.[0]?.message?.tool_calls || []).map((tc: any) => tc.function?.name || tc.name).filter(Boolean),
            };

            // Check if SSH / SSE connection is active
            const isConnectionActive = await this.streamingTransportManager.isChatSessionActive(effectiveConversationId);

            if (isConnectionActive && streamingMode === StreamingMode.SSE) {
              try {
                const limitEvent: ToolIterationLimitStreamingEvent = {
                  type: StreamingEventType.TOOL_ITERATION_LIMIT,
                  sessionId: effectiveConversationId,
                  conversationId: effectiveConversationId,
                  messageId: new ObjectId().toString(),
                  timestamp: new Date(),
                  data: {
                    iterationsCompleted,
                    maxIterations: iterationBudget,
                    partialContent,
                    componentFqn,
                    componentProps,
                  },
                };
                await this.streamingTransportManager.sendEventToSession(
                  effectiveConversationId,
                  limitEvent
                );
                this.sessionLog("info", `[sendMessage] AUTO mode: sent tool iteration limit approval event via SSE`, {
                  conversationId: effectiveConversationId,
                }, effectiveConversationId, personaId);
              } catch (sseError: any) {
                this.sessionLog("warn", `[sendMessage] Failed to send tool iteration limit SSE event: ${sseError.message}`, {
                  conversationId: effectiveConversationId,
                }, effectiveConversationId, personaId);
              }
              // Skip the normal completion event — the client will handle the limit event
              return this.attachStructuredContent(adapter.adaptResponse(response), providerConfig);
            }

            // If no SSH session is active (or user not on chat page), create a task in the user's task queue
            try {
              const pendingTask = await TaskModel.findOne({
                instanceId: effectiveConversationId,
                status: 'pending',
                componentFqn,
              }).exec();

              if (!pendingTask && this.context.user?._id) {
                const taskDoc = new TaskModel({
                  title: `Tool Execution Approval: ${effectivePersona?.name || 'Reactor Agent'}`,
                  description: `Agent reached tool execution limit (${iterationsCompleted}/${iterationBudget}) in chat session. Approval required to resume.`,
                  category: 'workflow',
                  workflowStatus: 'awaiting_input',
                  status: 'pending',
                  instanceId: effectiveConversationId,
                  componentFqn,
                  componentProps,
                  user: this.context.user._id,
                  createdAt: new Date(),
                  updatedAt: new Date(),
                });
                await taskDoc.save();
                this.sessionLog("info", `[sendMessage] No active SSH session — created task queue item ${taskDoc._id} for user ${this.context.user._id}`, {
                  conversationId: effectiveConversationId,
                  taskId: taskDoc._id.toString(),
                }, effectiveConversationId, personaId);
              }
            } catch (taskErr: any) {
              this.sessionLog("error", `[sendMessage] Failed to create task queue item for limit approval: ${taskErr.message}`, {
                conversationId: effectiveConversationId,
              }, effectiveConversationId, personaId);
            }

            // For non-streaming mode, flag the response so the client can detect it
            // The response reaching this point has usually been flattened by
            // `processAIResponse` ({ __typename, content, ... }), so the old
            // `response.choices[0].message` guard matched nothing and no caller
            // could tell a truncated turn from a finished one. Flag the object the
            // caller actually receives, and the message when it still exists.
            const limitFields = {
              toolIterationLimitReached: true,
              iterationsCompleted,
              maxToolIterations: iterationBudget,
              componentFqn,
              componentProps,
            };

            if (response && typeof response === 'object') {
              Object.assign(response, limitFields);
              if (response?.choices?.[0]?.message) {
                Object.assign(response.choices[0].message, limitFields);
              }
            }
          }

          // In SSE mode, the provider may have already streamed the final
          // response (including a completion event) if the last executeProviderChat
          // call used streaming and the response had no tool calls. In that case,
          // skip sending a duplicate completion event — the client already has it.
          //
          // We detect this by checking whether the final response has no tool
          // calls (meaning the provider sent its own completion) AND has content
          // (meaning tokens were streamed).
          const lastResponseToolCalls = response?.tool_calls || response?.choices?.[0]?.message?.tool_calls || [];
          const providerAlreadySentCompletion = lastResponseToolCalls.length === 0
            && (response?.content || response?.choices?.[0]?.message?.content);
          const streamTermination = this.resolveStreamTermination({
            streamingMode,
            hasClientToolsPending,
            providerAlreadySentCompletion,
          });
          if (streamTermination === "paused_for_client_tool") {
            // The turn is PAUSED, not finished.
            //
            // The gate below used to test only `!providerAlreadySentCompletion`, so a
            // turn that paused on a client tool fell straight into the COMPLETE emitter:
            // it announced a finished turn whose content was empty (nothing has been
            // produced yet — the tool result has not arrived) and, worse, told the
            // client there was nothing left to do. A client that believed it never
            // reported the outstanding result, and the placeholder row was left to wait
            // for the deadline reconciler.
            //
            // CONTRACT CHANGE, stated plainly for callers: `awaiting_client_tool` means
            // "turn paused, result outstanding". It is not a completion. Callers must not
            // finalise the assistant message or clear a busy state on it; the turn
            // resumes server-side when the browser reports the result through
            // `ReactorCompleteClientToolCalls`.
            try {
              const awaitingSessionId = this.streamingSessionManager.getSessionId(effectiveConversationId);
              if (awaitingSessionId) {
                const awaitingEvent: AwaitingClientToolStreamingEvent = {
                  type: StreamingEventType.AWAITING_CLIENT_TOOL,
                  sessionId: effectiveConversationId,
                  conversationId: effectiveConversationId,
                  messageId: new ObjectId().toString(),
                  timestamp: new Date(),
                  data: { pendingToolCalls: pendingClientToolCalls },
                };
                await this.streamingTransportManager.sendEventToSession(
                  effectiveConversationId,
                  awaitingEvent
                );
                this.sessionLog("info", `[sendMessage] AUTO mode: sent awaiting-client-tool event via SSE — turn paused, ${pendingClientToolCalls.length} result(s) outstanding`, {
                  conversationId: effectiveConversationId,
                  pendingToolCalls: pendingClientToolCalls,
                }, effectiveConversationId, personaId);
              } else {
                this.sessionLog("warn", `[sendMessage] AUTO mode: no SSE session found for conversation ${effectiveConversationId} — the paused turn cannot be announced`, {
                  conversationId: effectiveConversationId,
                  pendingToolCalls: pendingClientToolCalls,
                }, effectiveConversationId, personaId);
              }
            } catch (sseError: any) {
              this.sessionLog("warn", `[sendMessage] AUTO mode: failed to send awaiting-client-tool event: ${sseError.message}`, {
                conversationId: effectiveConversationId,
              }, effectiveConversationId, personaId);
            }
          } else if (streamTermination === "complete") {
            // processAIResponse normalizes the response to { __typename, content, ... }
            // so response.choices no longer exists. Read content from both formats.
            let finalContent = response?.choices?.[0]?.message?.content
              || response?.content
              || '';
            let finalThinking = response?.thinking || response?.__reasoning || undefined;

            // DB fallback: if the in-memory response has empty content and no client tools are pending,
            // check if the last assistant message in MongoDB has content.
            // Note: We only check the very last message in history, NOT older turns,
            // to avoid echoing previous conversation turns when a response only contained tool calls.
            if (!finalContent && !hasClientToolsPending) {
              this.sessionLog("warn", `[sendMessage] AUTO final response content is empty — checking last DB message`, {
                conversationId: effectiveConversationId,
              }, effectiveConversationId, personaId);
              try {
                const conv = await ReactorConversationModel.findById(effectiveConversationId).lean();
                const lastEntry = conv?.history?.[conv.history.length - 1] as any;
                if (lastEntry && lastEntry.role === 'assistant' && lastEntry.content) {
                  finalContent = lastEntry.content;
                  if (!finalThinking && lastEntry.thinking) finalThinking = lastEntry.thinking;
                }
              } catch (dbErr: any) {
                this.sessionLog("error", `[sendMessage] DB fallback failed: ${dbErr.message}`, {
                  conversationId: effectiveConversationId,
                }, effectiveConversationId, personaId);
              }
            }

            this.sessionLog("debug", `[sendMessage] AUTO final response content`, {
              contentLength: finalContent.length,
              contentPreview: finalContent ? `${finalContent.substring(0, 100)}...` : '(empty)',
              hasThinking: !!finalThinking,
            }, effectiveConversationId, personaId);
            try {
              const sseSessionId = this.streamingSessionManager.getSessionId(effectiveConversationId);
              if (sseSessionId) {
                const completionEvent: CompletionStreamingEvent = {
                  type: StreamingEventType.COMPLETE,
                  sessionId: effectiveConversationId,
                  conversationId: effectiveConversationId,
                  messageId: new ObjectId().toString(),
                  timestamp: new Date(),
                  data: {
                    content: finalContent,
                    finishReason: 'stop',
                    thinking: finalThinking,
                  },
                };
                await this.streamingTransportManager.sendEventToSession(
                  effectiveConversationId,
                  completionEvent
                );
                this.sessionLog("info", `[sendMessage] AUTO mode: sent final completion event via SSE`, {
                  conversationId: effectiveConversationId,
                  contentLength: finalContent.length,
                }, effectiveConversationId, personaId);
              } else {
                this.sessionLog("warn", `[sendMessage] AUTO mode: no SSE session found for conversation ${effectiveConversationId}`, {
                  conversationId: effectiveConversationId,
                }, effectiveConversationId, personaId);
              }
            } catch (sseError: any) {
              this.sessionLog("warn", `[sendMessage] AUTO mode: failed to send final SSE completion event: ${sseError.message}`, {
                conversationId: effectiveConversationId,
              }, effectiveConversationId, personaId);
            }
          }
          } catch (toolLoopError: any) {
            // Anything thrown out of the batch itself — an unparseable `arguments`
            // string, a persistence failure, a refused oversize result that was not
            // caught per tool — aborts the iteration with the remaining calls in the
            // batch neither executed nor answered. Without this line the turn failed
            // and those calls left no trace at all, which reads identically to "the
            // model's tools were ignored".
            //
            // One line naming every call in the batch and the iteration it died in is
            // the floor the ticket asks for: no tool call may end a turn with no result
            // and no explanation.
            this.reportAbandonedToolCalls({
              conversationId: effectiveConversationId,
              personaId,
              toolCalls: response?.tool_calls || response?.choices?.[0]?.message?.tool_calls || [],
              iteration,
              turnEpoch,
              cause: toolLoopError?.message || "unknown error",
            });
            throw toolLoopError;
          } finally {
            // Always clear the heartbeat interval when the tool loop exits
            if (heartbeatInterval) clearInterval(heartbeatInterval);
          }
        }

        await ReactorConversationModel.findByIdAndUpdate(
          effectiveConversationId,
          { $set: { processing: false, updated: new Date() } }
        ).exec();

        // Return adapted response
        return this.attachStructuredContent(adapter.adaptResponse(response), providerConfig);
      } catch (error: any) {
        lastError = error;

        if (chatSessionId) {
          await ReactorConversationModel.findByIdAndUpdate(
            chatSessionId,
            { $set: { processing: false, updated: new Date() } }
          ).exec();
        }

        // Check if this is a retryable error
        // Do not replay ambiguous persistence failures (the database may have
        // committed before returning an error), or any response/tool side effects.
        const isRetryable = openingProviderRequestInFlight && !responseProcessingStarted && !isProviderReplayUnsafe(error) && this.isRetryableError(error);

        this.sessionLog("warn",
          `SendMessage attempt ${attempt} failed: ${error.message}`,
          {
            error: error.message,
            attempt,
            maxRetries,
            isRetryable,
            personaId,
            chatSessionId,
          }, chatSessionId, personaId
        );

        if (attempt < maxRetries && isRetryable) {
          // Wait before retry with exponential backoff
          const backoffDelay = Math.pow(2, attempt) * 1000;
          this.sessionLog("debug",
            `Waiting ${backoffDelay}ms before retry attempt ${attempt + 1}`,
            { backoffDelay, attempt },
            chatSessionId, personaId
          );
          await new Promise((resolve) => setTimeout(resolve, backoffDelay));
          continue;
        }

        // If not retryable or max retries reached, break and throw
        break;
      }
    }

    // If we get here, all retries failed
    this.sessionLog("error",
      `Error sending message after ${maxRetries} attempts: ${
        lastError?.message ?? lastError?.toString()
      }`,
      { error: lastError, args },
      chatSessionId, personaId
    );

    // Record the failure so it is attributable.
    //
    // This is the terminal failure path — retries are exhausted and the turn is
    // about to be reported as failed. Recording here rather than at each attempt
    // means one row per failed *turn* rather than per provider call, which is what
    // an error rate needs to be meaningful: retries are part of one attempt to
    // serve a turn, not separate turns.
    //
    // Best effort by contract. We are inside the error handler and a throw here
    // would replace a clear provider error with an obscure telemetry error, so the
    // service swallows its own failures and returns a boolean we deliberately
    // ignore. Without this call `errorCount` stays structurally 0 — the dashboard
    // would still be unable to show that anything is failing.
    try {
      const usageAnalytics = this.context.getService<any>(
        'reactor.ReactorUsageAnalyticsService@1.0.0'
      );
      if (usageAnalytics && typeof usageAnalytics.recordFailure === 'function') {
        const failureConversation = chatSessionId
          ? await ReactorConversationModel.findById(chatSessionId)
              .select('providerId modelId personaId user use_case')
              .lean()
              .exec()
          : null;

        await usageAnalytics.recordFailure({
          userId: (failureConversation as any)?.user
            ? String((failureConversation as any).user)
            : this.context.user?._id
              ? String(this.context.user._id)
              : null,
          conversationId: chatSessionId ?? null,
          personaId:
            (failureConversation as any)?.personaId ?? personaId ?? null,
          providerId: (failureConversation as any)?.providerId ?? null,
          modelId: (failureConversation as any)?.modelId ?? null,
          useCase: (failureConversation as any)?.use_case ?? null,
          // The code is a stable classification; the message is free text and
          // varies by provider SDK, so both are kept but only one is groupable.
          errorCode: this.classifyProviderError(lastError),
          errorMessage: lastError?.message ?? String(lastError ?? 'Unknown error'),
          retryable: this.isRetryableError(lastError),
          // Attempts *made*, which equals maxRetries once the loop is exhausted.
          attempts: maxRetries,
          durationMs: Date.now() - turnStartTime,
          turnKind: role === 'user' ? 'user-turn' : 'continuation',
        });
      }
    } catch (recordErr: any) {
      this.sessionLog(
        'warn',
        `Failed to record AI usage failure: ${recordErr?.message}`,
        { conversationId: chatSessionId },
        chatSessionId,
        personaId
      );
    }

    const failureCode = isProviderAccessError(lastError) ? ReactorErrorCode.FORBIDDEN : ReactorErrorCode.MESSAGE_ERROR;

    // When in SSE mode, send an error event so the client can exit the
    // "thinking" state. Without this the client waits for an SSE COMPLETE
    // event that never arrives.
    if (streamingMode === StreamingMode.SSE && chatSessionId) {
      try {
        const sseSessionId = this.streamingSessionManager.getSessionId(chatSessionId);
        if (sseSessionId) {
          // `signIn` names the provider to sign in to when signing in again fixes the failure
          // (an expired AWS SSO session), so the client can offer it in the error card.
          const signIn = lastError?.meta?.signIn;
          const errorEvent = StreamingEventFactory.createErrorEvent(
            failureCode,
            lastError?.message || "Error sending message after multiple attempts",
            { conversationId: chatSessionId, recoverable: true, ...(signIn ? { signIn } : {}) },
            { sessionId: sseSessionId, conversationId: chatSessionId },
          );
          await this.streamingTransportManager.sendEventToSession(
            chatSessionId,
            errorEvent,
          );
        }
      } catch (sseErr: any) {
        this.sessionLog("warn",
          `Failed to send SSE error event: ${sseErr?.message}`,
          { conversationId: chatSessionId },
          chatSessionId, personaId
        );
      }
    }

    return this.createErrorResponse(
      failureCode,
      lastError?.message || "Error sending message after multiple attempts",
      {
        details: lastError,
        operation: "sendMessage",
        conversationId: chatSessionId,
        recoverable: true,
      }
    );
  }

  /**
   * Process AI response and update conversation history
   *
   * @param response - The AI provider response
   * @param conversation - The conversation document
   * @param message - The original user message for context
   * @returns The processed response with sessionId added
   */
  private async processAIResponse(
    response: any,
    conversation: any,
    message: string | any,
    streamingMode: StreamingMode = StreamingMode.NONE,
    turnStartTime: number = Date.now(),
    /**
     * The provider and model the router actually dispatched to.
     *
     * Supplied by the caller because only it knows: `resolveConversationProvider`
     * may return a provider that differs from `conversation.providerId` (an
     * override, a persona default, or the global fallback), and
     * `executeProviderChat` then normalises the persona to match. Attributing the
     * turn to the *session's* declared provider instead of the routed one is how a
     * mis-routed request gets priced at the wrong provider's rates — silently.
     *
     * Absent, attribution falls back to the session's own values and reports no
     * divergence, which is the pre-existing behaviour.
     */
    routing?: { providerId?: string | null; modelId?: string | null }
  ): Promise<any> {
    // Add AI response if available
    if (response?.choices && response?.choices?.length > 0) {
      // The assistant message for THIS turn, hoisted to the block scope.
      //
      // The telemetry and usage blocks below also need it. They previously
      // referenced `aiMessage`, which is declared *inside* the `__persisted`
      // guard further down and is therefore out of scope here — so every turn
      // threw `ReferenceError: aiMessage is not defined`. The surrounding catch
      // swallowed it and logged "Failed to record AI usage telemetry", but the
      // throw aborted the whole `try` **before `usageService.recordUsage` ran**,
      // which silently switched usage recording off for every turn.
      const responseMessage = response?.choices?.[0]?.message;

      const snapshotToolCalls = responseMessage?.tool_calls || response?.tool_calls || [];
      if (conversation.activeThinking?.turnId && snapshotToolCalls.length) {
        const ids = snapshotToolCalls.map((call: any) => call.id).filter((id: any) => typeof id === 'string');
        await ReactorConversationModel.updateOne({ ...thinkingExecutionScope(this.context, conversation._id.toString()),
          'activeThinking.turnId': conversation.activeThinking.turnId },
          { $addToSet: { 'activeThinking.toolCallIds': { $each: ids } } }).exec();
      }

      // When the provider streamed tool_calls, it may have already persisted
      // the assistant message to avoid a race condition with executeMacro
      // (the client starts executing tools as soon as the SSE completion event
      // arrives, which can happen before this method runs). Skip the duplicate
      // persist in that case.
      if (!(response as any).__persisted) {
        // Extract reasoning/thinking from provider response
        const thinking = response.reasoning || response.__reasoning || undefined;
        // Extract generated images from provider response
        let images = response.images || response.__images || undefined;

        // Save base64 images to the session folder and replace with CDN URLs
        if (images && Array.isArray(images) && images.length > 0) {
          const conversationId = conversation._id?.toString();
          const personaId = conversation.personaId;
          const sessionLogger = conversationId && personaId
            ? this.getSessionLogger(conversationId, personaId)
            : null;
          if (sessionLogger) {
            const saved = sessionLogger.saveImages(images);
            images = saved;
            // Update the response so downstream consumers (GraphQL, SSE) see URLs
            if (response.images) response.images = saved;
            if (response.__images) response.__images = saved;
          }
        }

        // Use findOneAndUpdate for atomic update
        const toolCallsWithStatus = (responseMessage?.tool_calls || []).map((tc: any) => ({
          ...tc,
          status: tc.status || 'pending',
        }));
        // The message store reads the language of a turn back from the stored response. A reply
        // to tool results in the AUTO loop does not carry it, so it is added here.
        const responseLanguage = response?.responseLanguage || conversation.responseLanguageState?.responseLanguage;
        if (response && responseLanguage) response.responseLanguage = responseLanguage;
        // Per-item so the mirror can receive the same object as the fallback.
        const assistantHistoryItem = {
          id: new ObjectId(),
          responseLanguage,
          response, // add the original response for debugging
          role: responseMessage?.role,
          content: responseMessage?.content,
          thinking,
          // Verbatim signed reasoning blocks (Anthropic, Bedrock Claude). A
          // provider must replay them on the next tool turn, so they are saved
          // with the turn; the message store keeps them in `thinking_blocks`.
          thinking_blocks: responseMessage?.thinking_blocks ?? response?.thinking_blocks ?? undefined,
          images,
          timestamp: new Date(),
          tool_calls: toolCallsWithStatus,
          tool_results: [],
        };

        const assistantHistoryItemUpdated = await ReactorConversationModel.findOneAndUpdate(
          { _id: conversation._id },
          {
            $push: { history: assistantHistoryItem },
            $set: { updated: new Date() },
          },
          // Required by the mirror: it reads the persisted item, which needs the
          // `_id` Mongo assigns on write.
          { new: true }
        ).exec();

        // Usage attribution, captured while the routing decision is still known.
        // Without this the row lands with NULL provider/model/cost and only a
        // re-run of the backfill can attribute it.
        const usageAttribution = await this.buildUsageAttribution(
          conversation,
          response,
          Date.now() - turnStartTime,
          routing
        );

        await this.mirrorPersistedAppend(
          conversation._id.toString(),
          assistantHistoryItemUpdated,
          assistantHistoryItem,
          usageAttribution
        );
      }

      // Update token count after adding AI response — prefer provider-reported usage.
      // The conversation's size, not what the turn cost: a provider-side tool loop
      // sums its requests (see `contextTokensFromUsage`).
      await this.updateConversationTokenCount(
        conversation._id.toString(),
        ReactorConversationService.contextTokensFromUsage(response),
      );

      // Record AI usage telemetry event
      try {
        const promptTokens = response?.usage?.promptTokens || (response?.usage as any)?.prompt_tokens || 0;
        const completionTokens = response?.usage?.completionTokens || (response?.usage as any)?.completion_tokens || 0;
        const totalTokens = response?.usage?.totalTokens || (response?.usage as any)?.total_tokens || (promptTokens + completionTokens);

        const cacheUsage = extractUsage(response);
        const cacheRead = cacheUsage.cacheHitTokens;
        const cacheWritten = cacheUsage.cacheWriteTokens ?? 0;
        const cacheUncached = Math.max((cacheUsage.cacheMissTokens ?? 0) - cacheWritten, 0);

        if (cacheRead !== null && promptTokens > 0) {
          this.sessionLog("debug", "Prompt cache usage", {
            read: cacheRead,
            written: cacheWritten,
            uncached: cacheUncached,
            hitRate: Math.round((cacheRead / promptTokens) * 1000) / 1000,
            provider: routing?.providerId || conversation.providerId,
            model: routing?.modelId || conversation.modelId,
          }, conversation._id?.toString(), conversation.personaId);
        }

        // Emit real-time Prometheus conversation metrics via context.telemetry
        if (this.context?.telemetry) {
          const telemetryAttr = {
            personaId: conversation.personaId || personaId || 'default',
            provider: conversation.providerId || (conversation as any).provider || 'default',
            model: conversation.modelId || 'default',
            use_case: conversation.use_case || 'standalone',
          };
          this.context.telemetry.increment('reactor_conversation_turns_total', 1, { ...telemetryAttr, status: 'success' });
          if (promptTokens > 0) {
            this.context.telemetry.increment('reactor_tokens_total', promptTokens, { ...telemetryAttr, type: 'prompt' });
          }
          if (completionTokens > 0) {
            this.context.telemetry.increment('reactor_tokens_total', completionTokens, { ...telemetryAttr, type: 'completion' });
          }
          // Its own metric: these are prompt tokens already counted in
          // `reactor_tokens_total`, so another `type` there would double a sum.
          if (cacheRead !== null) {
            for (const [type, count] of [
              ['read', cacheRead],
              ['write', cacheWritten],
              ['uncached', cacheUncached],
            ] as const) {
              if (count > 0) {
                this.context.telemetry.increment('reactor_prompt_cache_tokens_total', count, { ...telemetryAttr, type });
              }
            }
          }
          const turnDurationSec = (Date.now() - turnStartTime) / 1000;
          this.context.telemetry.recordHistogram('reactor_conversation_turn_duration_seconds', turnDurationSec, telemetryAttr);
          if (responseMessage?.tool_calls?.length) {
            this.context.telemetry.recordHistogram('reactor_tool_calls_per_turn', responseMessage.tool_calls.length, telemetryAttr);
          }
        }

        const usageService = this.context.getService<any>('reactor.ReactorAIUsageService@1.0.0');
        if (usageService && typeof usageService.recordUsage === 'function') {
          await usageService.recordUsage({
            userId: (conversation.user as any)?._id || conversation.user,
            organizationId: (this.context.user as any)?.organization?._id,
            businessUnitId: (this.context.user as any)?.businessUnit?._id,
            chatSessionId: conversation._id.toString(),
            parentSessionId: conversation.parentSessionId,
            personaId: conversation.personaId,
            // Prefer the routed provider/model over the session's declared values,
            // so the ledger agrees with the message attribution.
            provider: routing?.providerId || conversation.providerId || (conversation as any).provider || 'default',
            model: routing?.modelId || conversation.modelId,
            promptTokens,
            completionTokens,
            totalTokens,
            cacheHitTokens: cacheUsage.cacheHitTokens,
            cacheMissTokens: cacheUsage.cacheMissTokens,
            cacheWriteTokens: cacheUsage.cacheWriteTokens,
            cacheLongWriteTokens: cacheUsage.cacheLongWriteTokens,
            use_case: conversation.use_case || 'standalone',
            status: 'success',
            toolCallsCount: responseMessage?.tool_calls?.length || 0,
            toolsUsed: responseMessage?.tool_calls?.map((tc: any) => tc.function?.name || tc.name).filter(Boolean) || [],
          });
        }
      } catch (usageErr: any) {
        this.sessionLog("warn", "Failed to record AI usage telemetry", { error: usageErr.message, stack: usageErr.stack }, conversation._id?.toString(), conversation.personaId);
      }

      // Check if auto-compaction is needed
      const convMaxTokens = conversation.maxTokens;
      if (convMaxTokens) {
        const updatedConv = await ReactorConversationModel.findById(conversation._id).lean().exec();
        const currentTokens = (updatedConv as any)?.tokenCount || 0;
        const percentageUsed = currentTokens / convMaxTokens;

        if (percentageUsed >= TOKEN_LIMITS.COMPACTION_THRESHOLD) {
          this.sessionLog("info", "Token threshold reached, triggering auto-compaction", {
            conversationId: conversation._id.toString(),
            currentTokens,
            maxTokens: convMaxTokens,
            percentageUsed: Math.round(percentageUsed * 100),
          }, conversation._id?.toString(), conversation.personaId);

          try {
            await this.compactConversationHistory(
              conversation._id.toString(),
              currentTokens,
              convMaxTokens,
              streamingMode,
            );
          } catch (compactionError: any) {
            // Compaction failure should not break the response flow
            this.sessionLog("error", "Auto-compaction failed", {
              conversationId: conversation._id.toString(),
              error: compactionError.message,
            }, conversation._id?.toString(), conversation.personaId);
          }
        }
      }
    } else {
      this.sessionLog("warn", `No AI response received for message: ${message}`, {
        response,
      }, conversation._id?.toString(), conversation.personaId);

      // Per-item so the mirror can receive the same object as the fallback.
      const noResponseItem = {
        id: new ObjectId(),
        role: "system",
        content: "No AI response received",
        timestamp: new Date(),
        tool_results: [],
      };

      const noResponseItemUpdated = await ReactorConversationModel.findOneAndUpdate(
        { _id: conversation._id },
        {
          $push: { history: noResponseItem },
          $set: { updated: new Date() },
        },
        // Required by the mirror: it reads the persisted item, which needs the
        // `_id` Mongo assigns on write.
        { new: true }
      ).exec();

      await this.mirrorPersistedAppend(
        conversation._id.toString(),
        noResponseItemUpdated,
        noResponseItem
      );

      // Update token count after adding system message
      await this.updateConversationTokenCount(conversation._id.toString());
    }

    // Normalize the response into a flat ReactorChatMessage shape so the
    // GraphQL union resolver can identify it (it relies on __typename).
    // Provider responses arrive as { choices: [{ message: {...} }] } but
    // the GraphQL schema expects { __typename, sessionId, role, content, tool_calls, ... }.
    const sessionId = conversation._id.toString();
    if (response?.choices?.[0]?.message && !response.__typename) {
      const msg = response.choices[0].message;
      // A provider that exhausted its own tool loop must not lose that fact in
      // normalisation. The flat shape is what the AUTO loop and the workflow step
      // receive, and a capped turn is otherwise indistinguishable from a finished
      // one — same content, no pending tool calls. Ticket
      // REACTORY-302016408/20261017/3478149265.
      const toolLoopTruncation = readToolLoopTruncation(response);
      return {
        __typename: 'ReactorChatMessage',
        sessionId,
        id: response.id || new ObjectId().toString(),
        role: msg.role,
        content: msg.content,
        responseLanguage: response.responseLanguage || conversation.responseLanguageState?.responseLanguage,
        thinking: response.reasoning || response.__reasoning || undefined,
        images: resolveImageUrls(response.images || response.__images) || undefined,
        timestamp: new Date(),
        tool_calls: (msg.tool_calls || []).map((tc: any) => ({
          ...tc,
          status: tc.status || 'pending',
        })),
        tool_results: [],
        tool_errors: [],
        ...(toolLoopTruncation ? toolLoopTruncationFields(toolLoopTruncation) : {}),
      };
    }

    // @ts-ignore — fallback for already-normalized or non-standard responses
    response.sessionId = sessionId;
    if (!response.__typename) {
      response.__typename = 'ReactorChatMessage';
    }

    // Schedule async conversation graphing 60s after message completion
    if (sessionId) {
      this.scheduleGraphing(sessionId);
    }

    return response;
  }

  /**
   * Execute a macro/tool within a conversation context
   *
   * This method executes macros (custom tools) that are available to the AI persona
   * within the context of a conversation. It handles permission checking, execution,
   * and result processing with proper error handling.
   *
   * @param args - Macro execution arguments
   * @param args.macro - Name or alias of the macro to execute
   * @param args.personaId - ID of the persona context for execution
   * @param args.chatSessionId - ID of the conversation session
   * @param args.calledBy - Who initiated the macro call (default: "assistant")
   * @param args.callId - Unique identifier for this macro call (auto-generated if not provided)
   * @param args.args - Arguments to pass to the macro function
   *
   * @returns Promise resolving to adapted macro execution result
   *
   * @throws {ReactorErrorResponse} When macro not found, permission denied, or execution fails
   *
   * @example
   * ```typescript
   * // Execute a database search macro
   * const result = await service.executeMacro({
   *   macro: "search_database",
   *   personaId: "assistant-v1",
   *   chatSessionId: "session123",
   *   args: { query: "users", limit: 10 }
   * });
   *
   * // Execute with custom call tracking
   * const trackedResult = await service.executeMacro({
   *   macro: "send_email",
   *   personaId: "assistant-v1",
   *   chatSessionId: "session123",
   *   callId: "email_call_001",
   *   calledBy: "user",
   *   args: { to: "user@example.com", subject: "Test" }
   * });
   * ```
   *
   * @remarks
   * - Validates macro availability in conversation context
   * - Checks user role permissions if macro has role restrictions
   * - Automatically calculates token count for results
   * - Handles token limit exceeded scenarios with chunking
   * - Updates conversation history with tool execution results
   * - Returns provider-adapted responses for consistency
   *
   * @since 1.0.0
   */
  /**
   * Decide what to persist as `maxTokens`, given a resolution and the current value.
   *
   * Returns the value to store, or `undefined` to leave the stored value alone.
   *
   * Only `provider-hit` / `cross-provider-hit` are authoritative. `persona-fallback`
   * and `default` both mean the model could NOT be resolved from providers.yaml, so
   * the number is a guess — and a guess may never SHRINK an existing budget. That is
   * precisely how a real 1 000 000 collapsed to 200 000.
   *
   * All three writers (`setChatModelProvider`, the `getNewConversation` reuse path
   * and `startChatSession`) apply this same rule; before the fix, none of them did.
   */
  private resolvePersistedMaxTokens(
    currentMaxTokens: number | null | undefined,
    resolution: IModelContextLengthResolution
  ): number | undefined {
    // Nothing resolved: leave whatever the conversation already has.
    if (resolution?.value == null) {
      return undefined;
    }

    // A model-declared limit is authoritative in both directions.
    if (resolution.authoritative) {
      return resolution.value;
    }

    // A fallback may never shrink an existing budget. It MAY raise one, or set one
    // where none existed: an over-large budget fails loudly at the provider, whereas
    // an under-sized one silently disables every tool and misreports the cause.
    if (typeof currentMaxTokens === "number" && currentMaxTokens > resolution.value) {
      return undefined;
    }
    return resolution.value;
  }

  /**
   * Resolve the budget a single tool result is judged against.
   *
   * Defaults to the conversation budget, which preserves historical behaviour
   * exactly. Set `REACTORY_MACRO_RESULT_TOKEN_BUDGET` to separate "how big may one
   * result be" from "how big is this conversation's window".
   */
  private resolveMacroResultBudget(conversationMaxTokens?: number | null): number | null {
    const configured = Number(process.env.REACTORY_MACRO_RESULT_TOKEN_BUDGET);
    if (Number.isFinite(configured) && configured > 0) {
      return configured;
    }
    return conversationMaxTokens ?? null;
  }

  /**
   * Decide whether a macro result may be appended to a conversation.
   *
   * Pure and `static` on purpose: this predicate is what was wrong, so it is unit
   * tested directly rather than through the whole service (which needs Mongo and a
   * provider registry to reach the macro path at all).
   *
   * The two questions are deliberately separated:
   *  - `result-exceeds-conversation`: the result alone is larger than the result
   *    budget, so it could never be delivered in any conversation.
   *  - `conversation-over-budget`: the result is fine, but the conversation it would
   *    join is already at/over its budget. A conversation condition — never a macro failure.
   */
  static evaluateToolResultBudget(input: {
    macro: string;
    chatSessionId: string;
    resultTokens: number;
    conversationTokens?: number | null;
    conversationMaxTokens?: number | null;
    resultMaxTokens?: number | null;
  }): IToolResultBudgetDecision {
    const {
      macro,
      chatSessionId,
      resultTokens,
      conversationTokens = 0,
      conversationMaxTokens = null,
      resultMaxTokens = null,
    } = input;

    const usedConversation = conversationTokens ?? 0;

    if (conversationMaxTokens == null) {
      return {
        allowResult: true,
        resultTokens,
        conversationTokens: usedConversation,
        conversationMaxTokens,
        message: "",
      };
    }

    const resultBudget = resultMaxTokens ?? conversationMaxTokens;

    // Question 1 — can this result ever fit, in any conversation?
    if (resultTokens > resultBudget) {
      return {
        allowResult: false,
        reason: "result-exceeds-conversation",
        resultTokens,
        conversationTokens: usedConversation,
        conversationMaxTokens,
        message:
          `Macro ${macro} produced a result larger than the tool-result budget; it cannot be delivered. ` +
          `Result tokens: ${resultTokens}, result budget: ${resultBudget}, conversation budget: ${conversationMaxTokens}, conversation: ${chatSessionId}. ` +
          `Reduce the amount of data the macro returns.`,
      };
    }

    // Question 2 — is the conversation already over its budget?
    const projected = resultTokens + usedConversation;
    if (projected > conversationMaxTokens) {
      return {
        allowResult: false,
        reason: "conversation-over-budget",
        resultTokens,
        conversationTokens: usedConversation,
        conversationMaxTokens,
        message:
          `Conversation ${chatSessionId} is over its context budget. ` +
          `Conversation tokens: ${usedConversation}, result tokens: ${resultTokens}, projected: ${projected}, conversation budget: ${conversationMaxTokens}. ` +
          `This is a conversation context-limit condition, not a macro failure.`,
      };
    }

    return {
      allowResult: true,
      resultTokens,
      conversationTokens: usedConversation,
      conversationMaxTokens,
      message: "",
    };
  }

  /**
   * The error a tool call gets when the conversation is over its context budget.
   *
   * That is NOT a macro failure, and refusing does not reduce the conversation, so it
   * is a clean refusal attributed to the conversation. Given `resultTokens`, the macro
   * already ran and only its result is withheld; without, the macro was not run.
   *
   * There is intentionally NO truncation/compaction here. The conversation was already under
   * budget when this turn was dispatched (`sendMessage` reduces before dispatch), so an
   * over-budget state mid-turn means it grew *during* the turn. Truncating from inside tool
   * execution is unsafe: `truncateConversationHistory` keeps a contiguous recent suffix and
   * then drops leading non-user messages, so in a tool-heavy turn it can archive the
   * assistant message that owns the *in-flight* tool call and orphan this very result. The
   * anchor loop in that method pops from the front with no lower bound, so the in-flight
   * exchange is not protected. Recovery belongs in the pre-dispatch path, where the boundary
   * is known; here we fail cleanly and attribute the condition correctly.
   */
  private async conversationBudgetRefusal(input: {
    macro: string;
    chatSessionId: string;
    conversationTokens: number;
    conversationBudget?: number | null;
    resultTokens?: number;
  }): Promise<Error> {
    const { macro, chatSessionId, conversationTokens, conversationBudget, resultTokens } = input;
    const ran = resultTokens !== undefined;

    this.sessionLog("warn", ran
      ? "Tool result does not fit the conversation's context budget"
      : "Conversation is over its context budget; tool call refused before it ran", {
      macro,
      chatSessionId,
      cachedConversationTokens: conversationTokens,
      conversationMaxTokens: conversationBudget,
      resultTokens,
    }, chatSessionId);

    // Recompute rather than trusting the loaded document's cached tokenCount. A failure here
    // must not surface as a macro error — the condition is still the conversation's budget.
    let freshTokens = conversationTokens;
    let freshMaxTokens: number | null = conversationBudget ?? null;
    try {
      const fresh = await this.updateTokenCountAndCheckLimits(chatSessionId);
      freshTokens = fresh.currentTokens;
      freshMaxTokens = fresh.maxTokens ?? conversationBudget ?? null;
    } catch (freshErr: any) {
      this.sessionLog("error", "Failed to recompute conversation token count while over budget", {
        macro,
        chatSessionId,
        error: freshErr?.message,
      }, chatSessionId);
    }

    const budgetMessage = ran
      ? `Conversation ${chatSessionId} is over its context budget. ` +
        `Conversation tokens: ${freshTokens}, result tokens: ${resultTokens}, conversation budget: ${freshMaxTokens}. ` +
        `Macro ${macro} ran, but its result does not fit and was not added; do not run it again to see the result. ` +
        `This is a conversation context-limit condition, not a macro failure.`
      : `Conversation ${chatSessionId} is over its context budget. ` +
        `Conversation tokens: ${freshTokens}, conversation budget: ${freshMaxTokens}. ` +
        `Macro ${macro} was not run. ` +
        `This is a conversation context-limit condition, not a macro failure.`;
    this.sessionLog("error", budgetMessage, {
      macro,
      chatSessionId,
      currentTokens: freshTokens,
      resultTokens,
      conversationMaxTokens: freshMaxTokens,
    }, chatSessionId);
    return new Error(budgetMessage);
  }

  async executeMacro(args: {
    macro: string;
    personaId: string;
    chatSessionId: string;
    calledBy?: string;
    callId?: string;
    args?: any;
  }): Promise<any> {
    const {
      macro,
      personaId,
      chatSessionId,
      calledBy = "assistant",
      callId = v4(),
    } = args;

    // Validate chatSessionId
    this.validateChatSessionId(chatSessionId, "executeMacro");

    const toolStart = Date.now();

    try {
      // Get the persona's provider
      const persona = await this.context
        .getService<AIPersonaProvider>("reactor.AIPersonaProvider@1.0.0", { chatSessionId })
        .getPersona(personaId);

      // Get provider adapter
      // Use conversation-level override if stored, otherwise fall back to persona default
      const conversation = await ReactorConversationModel.findOne({
        _id: chatSessionId,
        user: this.context.user,
      }).exec();

      if (!conversation) {
        throw new Error("Conversation not found");
      }

      const provider = await this.resolveConversationProvider(
        chatSessionId,
        persona,
        undefined,
        conversation.providerId || undefined
      );
      const adapter = await this.providerService.getAdapter(provider);

      // @ts-ignore
      conversation.context = this.context;

      // check if the macro is available on the chat session
      let macroDef = conversation.macros.find((m) => m.name === macro);
      if (!macroDef) {
        // check using the alias
        macroDef = (conversation as TReactorConversationDocument).macros.find(
          (m: { alias: string }) => m.alias === macro
        );
      }

      // Fallback: if the macro isn't on the conversation (e.g. YAML-defined personas
      // where macros weren't fully resolved), check the global macro service registry.
      // Also check if a matching tool exists on the conversation to authorize execution.
      if (!macroDef) {
        const hasMatchingTool = conversation.tools?.some(
          (t: any) => t.function?.name === macro && t.runat === 'server'
        );
        if (hasMatchingTool && this.macroService.getMacro(macro)) {
          macroDef = { name: macro, runat: 'server', roles: [] } as any;
        }
      }

      if (!macroDef) {
        throw new Error(`Macro ${macro} not found in chat session`);
      }

      // Guard: client-side macros cannot be executed on the server
      if ((macroDef as any).runat === 'client') {
        throw new Error(
          `Macro ${macro} is a client-side macro (runat: 'client') and cannot be executed on the server`
        );
      }

      // Effective configuration (tools.yaml → database) for both the session tool and
      // the macro, so an override is honoured at execution as well as collection.
      const toolConfig = this.resolveToolConfigService();
      const sessionTool = (conversation.tools || []).find(
        (t: any) => t?.function?.name === macro || t?.function?.name === macroDef?.name
      );
      const effectiveMacroDef: any = toolConfig ? toolConfig.getEffectiveMacro(macroDef as any) : macroDef;
      const effectiveTool: any = sessionTool && toolConfig ? toolConfig.getEffectiveTool(sessionTool as any) : sessionTool;

      // Guard: execution environment. A tool marked LOCAL or CLOUD must not run on the
      // other environment even if a stale (or forged) session still lists it.
      const executionEnvironment = resolveEffectiveToolEnvironment(effectiveTool, effectiveMacroDef);
      if (!isToolEnvironmentAllowed(executionEnvironment)) {
        throw new Error(
          `Tool ${macro} is only available in ${executionEnvironment}; this server runs as ${getRuntimeEnvironment()}.`
        );
      }

      // check if the macro or its tool has roles and if the user has permission to execute
      // in theory this should not be needed as only macros that the user has access to should be available
      // to the user in the first place.
      const requiredRoles: string[] = effectiveTool?.roles?.length
        ? effectiveTool.roles
        : (effectiveMacroDef?.roles || []);
      if (requiredRoles.length > 0) {
        const allowed = this.context.hasAnyRole(requiredRoles);
        if (!allowed) {
          throw new Error(
            `User does not have permission to execute macro ${macro}`
          );
        }
      }

      const macroFunction = this.macroService.getMacro(macroDef.name);
      if (!macroFunction) {
        throw new Error(`Macro ${macro} not found in macro registry`);
      }

      // Is the *conversation* already over its context budget? Asked BEFORE the
      // macro runs. It used to be asked only after, so a refused call had already
      // executed: a shell command ran, had its side effects, and its output was
      // thrown away. A conversation with no room left refuses without running.
      const conversationBudget = conversation.maxTokens;
      const conversationTokens = (conversation as any).tokenCount ?? 0;
      const conversationDecision = ReactorConversationService.evaluateToolResultBudget({
        macro,
        chatSessionId,
        resultTokens: 0,
        conversationTokens,
        conversationMaxTokens: conversationBudget,
      });
      if (!conversationDecision.allowResult && conversationDecision.reason === "conversation-over-budget") {
        throw await this.conversationBudgetRefusal({
          macro,
          chatSessionId,
          conversationTokens,
          conversationBudget,
        });
      }

      // Execute the macro
      if (callId) {
        await this.updateToolCallStatus(chatSessionId, callId, 'running');
      }

      // Snapshot `vars` BEFORE the macro runs. Macros receive `conversation` as their
      // ChatState, so they mutate `conversation.vars` in place; the difference between
      // this snapshot and the post-run state is exactly what this call changed, and is
      // what we persist below (see `buildVarsUpdate`). Capturing it here — rather than
      // writing the whole object — is what stops an unrelated concurrent write (an
      // out-of-band async delegation record) from being clobbered.
      const varsBefore = snapshotVars(conversation.vars);

      // @ts-ignore
      let result: any = await macroFunction(
        args.args,
        conversation as any,
        this.context
      );
      if (!result) {
        throw new Error(`Macro ${macro} returned no result`);
      }

      // Redact and bound the result as every other tool path does (`ReactorMacroService.executeTool`):
      // a result over the inline limit (REACTORY_TOOL_MAX_OUTPUT_SIZE, 40,000 characters) is saved
      // to a file and replaced by a notice naming it. This path called the macro directly, so no
      // credential redaction ran and a result of any size went into the transcript verbatim — a
      // PNG read as text (580,000 characters) and then a state dump that repeated it (1.1M)
      // filled a 1M-token window in two calls and forced the compaction that lost the session.
      result = ToolResultProcessor.process(macro, args.args, result, conversation as any, this.context).result;

      // Token accounting for the result. Two *separate* questions used to be
      // conflated here and both reported as "Macro X result is too large":
      //   1. Is the result itself deliverable at all?   (a result-level budget)
      //   2. Is the *conversation* over its context budget?  (a conversation condition)
      // Question 2 is not a macro failure, and refusing the result did nothing to reduce
      // the conversation — it just disabled every tool while the conversation stayed over
      // budget. That misattribution is the defect these guards used to cause.
      //
      // A conversation already over its budget was refused above, before the macro ran.
      // What can still happen here is a result that does not fit the room that was left.
      const resultString = JSON.stringify(result);
      const resultTokens = await this.chunkingService.estimateTokenCount(
        resultString
      );

      const resultDecision = ReactorConversationService.evaluateToolResultBudget({
        macro,
        chatSessionId,
        resultTokens,
        conversationTokens,
        conversationMaxTokens: conversationBudget,
        resultMaxTokens: this.resolveMacroResultBudget(conversationBudget),
      });

      if (!resultDecision.allowResult && resultDecision.reason === "result-exceeds-conversation") {
        // The result alone cannot fit any conversation. Refusing is correct — but say so
        // in terms of the result budget, not as a vague "result is too large" that
        // collides with the conversation budget figure.
        this.sessionLog("error", "Tool result exceeds the tool-result budget", {
          macro,
          chatSessionId,
          resultTokens,
          conversationMaxTokens: conversationBudget,
        }, chatSessionId);
        throw new Error(resultDecision.message);
      }

      if (!resultDecision.allowResult && resultDecision.reason === "conversation-over-budget") {
        // The conversation had room when the call started, but not for this result. The
        // macro HAS run, so the refusal says so: a model told only "over budget" may run a
        // side-effecting command again. The result is still withheld, because the AUTO tool
        // loop sends the next request without the pre-dispatch reduction `sendMessage` does,
        // and a history past its budget may be rejected by the provider.
        throw await this.conversationBudgetRefusal({
          macro,
          chatSessionId,
          conversationTokens,
          conversationBudget,
          resultTokens,
        });
      }

      // Build a content string that includes the actual result data so the AI
      // provider can see tool output (not just a status message).
      let toolContentString: string;
      try {
        toolContentString = resultString;
      } catch {
        toolContentString = `Tool ${macro} (${callId || "no call id"}) executed successfully.`;
      }

      const toolResult = {
        __typename: "ReactorChatMessage",
        role: "tool",
        content: toolContentString,
        tool_results: [
          {
            id: callId,
            name: macro,
            result: result,
          },
        ],
        tool_call_id: callId,
        tool_name: macro,
        tool_args: args.args,
        id: new ObjectId(),
        timestamp: new Date(),
      };

      // Use atomic update to add macro result to conversation history.
      //
      // Persist only the `vars` DELTA this call changed, never the whole object.
      // Writing the whole object used to destroy anything written to `vars` by another
      // writer during the call — which is how the async delegation record was silently
      // stripped to `{status, response, completedAt}` and `followup` by delegationId
      // broke (`buildVarsUpdate` documents the full mechanism). A key that existed
      // before and is gone now is a deletion, so it becomes an `$unset` and the `var`
      // macro's delete still works. Keys this call never saw are not referenced at all.
      const varsUpdate = buildVarsUpdate(varsBefore, conversation.vars);

      const persistUpdate: Record<string, any> = {
        $push: { history: toolResult },
        $set: { updated: new Date() },
      };

      if (varsUpdate.requiresMerge && varsUpdate.changedKeys.length > 0) {
        // A changed key contains a `.` (e.g. `reactor.todos`), which cannot be addressed as
        // a leaf path — `$set: { 'vars.reactor.todos': X }` would create NESTED fields rather
        // than the literal key the todo/variable macros use. Re-read the CURRENT `vars` and
        // apply only the changed keys on top, so an out-of-band write made during the tool
        // call (an async delegation record) survives the unavoidable whole-object write.
        const current = await ReactorConversationModel.findOne(
          { _id: chatSessionId },
          { vars: 1 }
        ).lean().exec();
        persistUpdate.$set.vars = applyChangedKeys(
          (current as any)?.vars,
          conversation.vars,
          varsUpdate.changedKeys
        );
      } else {
        Object.assign(persistUpdate.$set, varsUpdate.$set || {});
        if (varsUpdate.$unset) persistUpdate.$unset = varsUpdate.$unset;
      }

      const toolResultConversation = await ReactorConversationModel.findOneAndUpdate(
        { _id: chatSessionId },
        persistUpdate,
        { new: true }
      ).exec();

      await this.mirrorPersistedAppend(chatSessionId, toolResultConversation, toolResult);
      // Backfill tool_results on the original assistant message that initiated this tool call
      if (callId) {
        const macroResultStore = this.getMessageStore();
        const macroResultEntry = {
          id: callId,
          name: macro,
          content: result,
          timestamp: new Date(),
        };
        if (macroResultStore) {
          // The array is frozen, so `$push "history.$.tool_results"` would match nothing. The tool
          // call id is not a row key, so the owning row is found by JSONB containment.
          //
          // The result row is already stored, so this copy is bookkeeping. A failure here used to
          // reach the catch below, which reported a tool that had run as failed and appended a
          // second, error, result row for the same call.
          try {
            await macroResultStore.appendToolResultToOwningMessage(chatSessionId, callId, macroResultEntry);
          } catch (backfillError: any) {
            this.sessionLog("warn", "Tool ran and its result was stored, but copying it onto the calling message failed", {
              macro, chatSessionId, callId, error: backfillError?.message,
            }, chatSessionId);
          }
        } else {
          await ReactorConversationModel.findOneAndUpdate(
            {
              _id: chatSessionId,
              "history.tool_calls.id": callId,
            },
            {
              $push: {
                "history.$.tool_results": macroResultEntry,
              },
            }
          ).exec();
        }

        await this.updateToolCallStatus(chatSessionId, callId, 'success');
      }

      if (this.context?.telemetry) {
        const durationSec = (Date.now() - toolStart) / 1000;
        const attr = {
          tool_name: macro,
          personaId: personaId || "unknown",
          runat: "server",
          status: "success",
        };
        this.context.telemetry.increment("reactor_tool_execution_total", 1, attr);
        this.context.telemetry.recordHistogram("reactor_tool_execution_duration_seconds", durationSec, attr);
      }

      return adapter.adaptResponse(toolResult);
    } catch (error: any) {
      if (callId) {
        await this.updateToolCallStatus(chatSessionId, callId, 'error');
      }

      if (this.context?.telemetry) {
        const durationSec = (Date.now() - toolStart) / 1000;
        const attr = {
          tool_name: macro,
          personaId: personaId || "unknown",
          runat: "server",
          status: "error",
          error_type: error.name || "Error",
        };
        this.context.telemetry.increment("reactor_tool_execution_total", 1, attr);
        this.context.telemetry.recordHistogram("reactor_tool_execution_duration_seconds", durationSec, attr);
        this.context.telemetry.increment("reactor_tool_execution_errors_total", 1, attr);
      }

      const correlationId = v4();
      this.sessionLog("error", `Error executing macro: ${error.message}`, {
        error: error.message,
        macro,
        personaId,
        chatSessionId,
        correlationId,
      }, chatSessionId, personaId);

      // Build a valid tool-role error message so the LLM sees the failure
      // as a tool result and can suggest alternative approaches rather than
      // leaving the conversation in a broken state.
      const errorMessage = error.message || "Tool execution failed";
      const toolErrorContent = JSON.stringify({
        error: true,
        errorMessage,
        toolName: macro,
        correlationId,
        suggestion:
          "This tool is unavailable or encountered an error. " +
          "Please let the user know what happened, suggest alternative approaches " +
          "if any exist, and ask whether they would like to try a different method.",
      });

      const toolErrorEntry = {
        id: new ObjectId(),
        role: "tool",
        content: toolErrorContent,
        tool_results: [
          {
            id: callId,
            name: macro,
            result: null,
          },
        ],
        tool_errors: [
          {
            name: macro,
            error: errorMessage,
          },
        ],
        tool_call_id: callId,
        tool_name: macro,
        tool_args: args.args,
        timestamp: new Date(),
        isError: true,
      };

      // Persist the error entry to conversation history so the AI provider
      // can read the failure on the next turn.
      try {
        const errorConversation = await ReactorConversationModel.findOneAndUpdate(
          { _id: chatSessionId },
          {
            $push: { history: toolErrorEntry },
            $set: { updated: new Date() },
          },
          { new: true }
        ).exec();
        await this.mirrorPersistedAppend(chatSessionId, errorConversation, toolErrorEntry);
      } catch (persistError: any) {
        this.sessionLog(
          "warn",
          `Failed to persist tool error to conversation history: ${persistError.message}`,
          { chatSessionId, macro },
          chatSessionId
        );
      }

      // Attempt to return an adapter-formatted response so callers receive a
      // consistent shape; fall back to the raw entry if the adapter is unavailable.
      try {
        const conv = await ReactorConversationModel.findOne({
          _id: chatSessionId,
        }).exec();
        const providerAdapter = await this.providerService.getAdapter(
          await this.resolveConversationProvider(
            chatSessionId,
            persona,
            undefined,
            conv?.providerId || undefined
          )
        );
        return providerAdapter.adaptResponse(toolErrorEntry);
      } catch {
        return toolErrorEntry;
      }
    }
  }

  async executeTool(args: {
    tool: string;
    toolArgs?: any;
    personaId: string;
    chatSessionId: string;
    callId?: string;
  }): Promise<any> {
    const { tool, personaId, chatSessionId } = args;

    // Validate chatSessionId
    this.validateChatSessionId(chatSessionId, "executeTool");

    return this.executeMacro({
      macro: tool,
      personaId,
      chatSessionId,
      args: args.toolArgs,
      callId: args.callId,
    });
  }

  /**
   * Reports the completion of client-side tool executions.
   * Replaces placeholder tool results in the conversation history with
   * the real results, then optionally continues the AI processing loop.
   */
  /**
   * Which end-of-turn signal the SSE emitter should send, if any.
   *
   * Extracted from the AUTO loop for the same reason `classifyUndeclaredToolCall` was:
   * this is the branch that decides whether a turn is announced as finished, and BOTH ways
   * of getting it wrong are silent.
   *
   *   - announcing `complete` while a client tool result is outstanding tells every caller
   *     the turn ended, so the client never reports the result and the turn sits paused
   *     until the deadline reconciler fails it. That is the defect.
   *   - announcing nothing at all leaves the client waiting on a turn that is over.
   *
   * As a pure function of (streaming mode, pending state, provider state) the decision can
   * be asserted without standing up a provider, an SSE transport and Mongo — which is the
   * only way it can be asserted at all, since the AUTO loop has no other test harness.
   *
   * `providerAlreadySentCompletion` is passed in already evaluated (it is derived from the
   * provider's last response) so the precedence is visible in one place: a paused turn wins
   * over everything, because the outstanding result is the thing the client must act on.
   */
  private resolveStreamTermination(args: {
    streamingMode?: StreamingMode;
    hasClientToolsPending: boolean;
    providerAlreadySentCompletion: any;
  }): "paused_for_client_tool" | "complete" | "none" {
    const { streamingMode, hasClientToolsPending, providerAlreadySentCompletion } = args;

    if (streamingMode !== StreamingMode.SSE) return "none";
    if (hasClientToolsPending) return "paused_for_client_tool";
    if (providerAlreadySentCompletion) return "none";
    return "complete";
  }

  async completeClientToolCalls(args: {
    chatSessionId: string;
    personaId: string;
    results: Array<{
      toolCallId: string;
      toolName: string;
      result?: any;
      isError?: boolean;
      error?: string;
      // Declared here because the body has always read them: the approval paths below
      // predate this signature and were only reachable in a type check as errors.
      // `IReactorConversationsService` already declares both, so this syncs the
      // implementation with the contract callers are typed against.
      decision?: 'approved' | 'declined' | 'instructed';
      userInstruction?: string;
    }>;
    continueProcessing?: boolean;
    streamingMode?: StreamingMode;
  }): Promise<any> {
    this.validateChatSessionId(args.chatSessionId, 'completeClientToolCalls');
    const scope = thinkingExecutionScope(this.context, args.chatSessionId);
    // Capture before waiting, then re-read under exclusion. A queued report must
    // never attach to a newer turn, including report-only submissions.
    const origin = await ReactorConversationModel.findOne(scope, { activeThinking: 1 }).lean().exec();
    const expectedTurnId = origin?.activeThinking?.turnId;
    if (!expectedTurnId) throw new Error('Continuation has no originating snapshot; start a new turn');
    const release = await this.acquireConversationTurn(args.chatSessionId, args.personaId);
    if (!release) throw new Error('Conversation is busy; retry the tool result after the active turn');
    let durable: Awaited<ReturnType<typeof acquireThinkingTurn>> | undefined;
    let background: Promise<any> | undefined;
    const finish = async () => { try { await durable?.release(); } finally { release(); } };
    try {
      durable = await acquireThinkingTurn(this.context, args.chatSessionId);
      return await this.completeClientToolCallsUnlocked(args,
        { token: durable.token, turnId: expectedTurnId }, task => { background = task; });
    } finally {
      // The background SSE continuation owns both locks until it finishes. Never
      // call sendMessage here: acquiring our own lock again would deadlock.
      if (background) void background.finally(finish).catch(error => {
        this.sessionLog('error', 'Client-tool continuation lock release failed', { error: error?.message }, args.chatSessionId, args.personaId);
      });
      else await finish();
    }
  }

  private async completeClientToolCallsUnlocked(
    args: Parameters<ReactorConversationService['completeClientToolCalls']>[0],
    fence: { token: string; turnId: string },
    onBackground: (task: Promise<any>) => void,
  ): Promise<any> {
    const {
      chatSessionId,
      personaId,
      results,
      continueProcessing = true,
      streamingMode = StreamingMode.NONE,
    } = args;

    this.validateChatSessionId(chatSessionId, "completeClientToolCalls");

    const conversation = await ReactorConversationModel.findOne({
      ...thinkingExecutionScope(this.context, chatSessionId),
      'thinkingTurnLock.token': fence.token,
      'activeThinking.turnId': fence.turnId,
    }).populate("user", "firstName lastName email avatar").exec();

    if (!conversation) {
      throw new Error("Conversation not found or you do not have permission to access it");
    }

    const expectedThinkingTurnId = fence.turnId;
    const originatingCalls = conversation.activeThinking?.toolCallIds;
    if (!Array.isArray(originatingCalls) || !originatingCalls.length ||
        results.some(result => !result?.toolCallId || !originatingCalls.includes(result.toolCallId))) {
      throw new Error('Tool result has no positive current-turn origin; continuation refused');
    }

    this.sessionLog("info", `[completeClientToolCalls] Receiving ${results.length} client tool result(s)`, {
      toolNames: results.map(r => r.toolName),
      conversationId: chatSessionId,
    }, chatSessionId, personaId);

    // Reconcile BEFORE anything is persisted.
    //
    // A result that arrives after the deadline must be recognised, not silently
    // duplicated. Closing expired calls first turns that race into a definite outcome:
    // the timed-out call now has a `tool` row, so the late submission is rejected as
    // already answered (see the duplicate guard in the loop below) instead of writing a
    // second result row for the same call id.
    //
    // A call the turn is still paused on is kept (`keepParked`): its late result is the
    // answer the pause was waiting for, and the model has been told nothing yet. Failing
    // it here would refuse the result of a browser that reopened the chat and ran the
    // call, and leave the turn stopped. See `getPendingClientToolCalls`.
    //
    // Warned and swallowed: a reconciler failure must not stop a result the browser has
    // already produced from being recorded. The worst case is the old behaviour — the
    // deadline simply is not applied on this request.
    try {
      const expired = await this.reconcileExpiredClientToolCallsWithin(
        conversation as any,
        chatSessionId,
        personaId,
        { keepParked: true, fence }
      );
      if (expired.length > 0) {
        this.sessionLog(
          "warn",
          `[completeClientToolCalls] ${expired.length} client tool call(s) had already timed out; the incoming results are treated as duplicates of those failures`,
          {
            conversationId: chatSessionId,
            toolCalls: expired.map((c) => ({ toolName: c.toolName, toolCallId: c.toolCallId, ageMs: c.ageMs })),
          },
          chatSessionId,
          personaId
        );
      }
    } catch (reconcileError: any) {
      this.sessionLog(
        "warn",
        `[completeClientToolCalls] deadline reconciliation failed, continuing: ${reconcileError?.message}`,
        { conversationId: chatSessionId },
        chatSessionId,
        personaId
      );
    }



    // One read, after reconciliation, for both the empty-submission gate below and the
    // duplicate guard inside the loop. It has to happen after the reconciler wrote its
    // failures, or a call closed by the deadline would still look pending here.
    const clientToolState = await this.readClientToolState(conversation as any, chatSessionId, Date.now(), true);

    // Reject an empty submission while calls are outstanding.
    //
    // A submission that carries no result cannot move the turn, and the old behaviour —
    // fall through to `sendMessage({ message: '', role: 'tool', continueAfterTools: true })` —
    // re-entered the provider loop with nothing new to show it. The provider then either
    // answered the same unanswered `tool_call` again (another pause, another empty
    // submission, an infinite soft loop) or failed the turn, and the caller had no way to
    // know its report had been empty.
    //
    // Rejected at the boundary, as a returned value rather than a throw: this method is
    // called from the SSE continuation path, and an exception there becomes a stream error
    // with no explanation of which calls are outstanding. A structured result lets the
    // caller show the pending calls and re-report them.
    //
    // Zero results with NOTHING pending keeps the previous behaviour: that is a legitimate
    // report-only call for a turn whose results all arrived already, and it must still be
    // able to continue.
    if (results.length === 0 && clientToolState.pending.length > 0) {
      const pendingTools = clientToolState.pending.map((call) => ({
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        ageMs: call.ageMs,
      }));

      this.sessionLog(
        "warn",
        `[completeClientToolCalls] rejecting empty submission — ${pendingTools.length} client tool call(s) are still awaiting a result: ${pendingTools.map((c) => `${c.toolName} (${c.toolCallId})`).join(", ")}`,
        { conversationId: chatSessionId, pendingToolCalls: pendingTools },
        chatSessionId,
        personaId
      );

      return {
        __typename: "ReactorErrorResponse",
        code: "CLIENT_TOOL_RESULT_REQUIRED",
        message:
          `No client tool results were submitted, but ${pendingTools.length} tool call(s) are ` +
          `still awaiting a result: ${pendingTools.map((c) => c.toolName).join(", ")}. ` +
          `Submit a result for each outstanding call before continuing.`,
        pendingToolCalls: pendingTools,
        timestamp: new Date(),
        recoverable: true,
      };
    }

    // Persist each tool result: replace the placeholder history entry (if one
    // exists from the AUTO+SSE path) or insert a new tool message (for
    // PROMPT/SAFE_AUTO paths where no placeholder was created).
    // Also backfill into the assistant message's tool_results array.
    //
    // The write itself lives in `persistClientToolResultRow` because the timeout
    // reconciler needs the identical sequence; see that method for why the append
    // fallback and the mirror are load-bearing.
    // Submissions this request refused, in arrival order.
    //
    // Reported in the returned value so a client can tell a rejected report from a
    // persisted one — silence is what let the duplicate go unnoticed.
    const rejectedResults: Array<{
      toolCallId: string;
      toolName: string;
      reason: string;
      message: string;
    }> = [];

    for (const toolResult of results) {
      const submittedCallId = toolResult?.toolCallId ? String(toolResult.toolCallId) : "";

      // A call is answered once.
      //
      // The loop had no such check, so a client that submitted the same result twice —
      // observed 55 ms apart on the ticket — persisted it twice: the placeholder row was
      // replaced twice and the owning message's `tool_results` gained two entries for one
      // call id, leaving a transcript no provider will accept.
      //
      // `answered` comes from the same transcript read the pending query uses, so "already
      // answered" means the same thing here as it does there, including the placeholder
      // rule (`isClientToolPlaceholderEntry`): a forwarded call whose placeholder still
      // holds the un-replaced marker is NOT answered, which is what lets the first
      // legitimate result through. It is extended as this submission persists, so an id is
      // written at most once even when it appears twice in one request.
      if (!submittedCallId || clientToolState.answered.has(submittedCallId)) {
        const reason = submittedCallId ? "already-answered" : "missing-tool-call-id";
        const message = submittedCallId
          ? `Tool "${toolResult.toolName}" (callId: ${submittedCallId}) already has a result recorded. The duplicate submission was ignored.`
          : `A client tool result was submitted without a toolCallId and was ignored.`;

        this.sessionLog(
          "warn",
          `[completeClientToolCalls] rejecting result for tool "${toolResult?.toolName}" (callId: ${submittedCallId || "(missing)"}) — a result is already recorded for this call, not persisting again`,
          {
            conversationId: chatSessionId,
            toolName: toolResult?.toolName ?? null,
            toolCallId: submittedCallId || null,
            reason,
          },
          chatSessionId,
          personaId
        );

        rejectedResults.push({
          toolCallId: submittedCallId,
          toolName: toolResult?.toolName ?? "(unknown)",
          reason,
          message,
        });
        continue;
      }

      if (this.context?.telemetry) {
        const clientStatus = toolResult.isError ? 'error' : (toolResult.decision || 'success');
        this.context.telemetry.increment('reactor_tool_execution_total', 1, {
          tool_name: toolResult.toolName,
          personaId: personaId || 'unknown',
          runat: 'client',
          status: clientStatus,
        });
        if (toolResult.isError) {
          this.context.telemetry.increment('reactor_tool_execution_errors_total', 1, {
            tool_name: toolResult.toolName,
            personaId: personaId || 'unknown',
            error_type: 'ClientToolError',
          });
        }
      }

      // A submission with no payload is not a result.
      //
      // `result === undefined` or `null` — with no `decision` and no `isError` — fell through
      // to `JSON.stringify(toolResult.result ?? 'No result')`, so the literal string
      // `"No result"` was persisted as a successful result. The model then read a successful
      // tool call whose output was the words "No result", which is worse than a failure: it
      // has no reason to retry and no evidence anything went wrong.
      //
      // Rejected here, naming the tool. The two paths that legitimately carry no `result` are
      // preserved exactly as they were: a user decision (`declined`/`instructed`, which carries
      // `userInstruction` or its own wording) and an explicit `isError` report (which carries
      // `error`). An empty *string* result is still accepted: it is a deliberate "the tool
      // produced nothing", which the model can see, unlike a missing payload it cannot.
      const hasApprovalDecision =
        toolResult.decision === "declined" || toolResult.decision === "instructed";
      const hasUsablePayload = toolResult.result !== undefined && toolResult.result !== null;

      if (!hasApprovalDecision && !toolResult.isError && !hasUsablePayload) {
        this.sessionLog(
          "warn",
          `[completeClientToolCalls] rejecting result for tool "${toolResult.toolName}" (callId: ${submittedCallId}) — the submission carried no result payload`,
          {
            conversationId: chatSessionId,
            toolName: toolResult.toolName,
            toolCallId: submittedCallId,
            reason: "empty-result",
          },
          chatSessionId,
          personaId
        );

        rejectedResults.push({
          toolCallId: submittedCallId,
          toolName: toolResult.toolName,
          reason: "empty-result",
          message: `Tool "${toolResult.toolName}" was reported with no result payload. Submit the tool's output, an error, or a user decision.`,
        });
        continue;
      }

      let content: string;

      // Handle user approval decisions (declined/instructed) differently from errors
      if (toolResult.decision === 'declined') {
        content = `The user chose not to run tool "${toolResult.toolName}". This is a deliberate user choice, not a failure. Continue without this tool and ask the user what they'd like to do instead.`;
      } else if (toolResult.decision === 'instructed') {
        content = `Instead of running tool "${toolResult.toolName}", the user provided this guidance: ${toolResult.userInstruction || toolResult.result || 'No instruction provided'}. Follow the user's instruction.`;
      } else if (toolResult.isError) {
        content = `Error executing client tool ${toolResult.toolName}: ${toolResult.error}`;
      } else {
        // No `?? 'No result'` fallback: the guard above guarantees a payload, and the
        // fallback is what turned a contentless submission into a successful result.
        content = typeof toolResult.result === 'string'
          ? toolResult.result
          : JSON.stringify(toolResult.result);
      }

      const clientToolResultEntry = {
        id: toolResult.toolCallId,
        name: toolResult.toolName,
        content: toolResult.isError ? toolResult.error : toolResult.result,
        timestamp: new Date(),
      };

      const hadPlaceholder = await this.persistClientToolResultRow({
        conversationId: chatSessionId,
        toolCallId: toolResult.toolCallId,
        toolName: toolResult.toolName,
        content,
        toolResultsEntry: clientToolResultEntry,
        status: toolResult.isError ? "error" : "success",
        fence,
      });

      this.sessionLog("debug", `[completeClientToolCalls] Persisted result for tool "${toolResult.toolName}" (callId: ${toolResult.toolCallId})`, {
        isError: toolResult.isError,
        // `true` is the GOOD path: a placeholder row existed and this result replaced it.
        // It is not evidence that a placeholder is still stored — see WP-B A5.
        hasPlaceholder: hadPlaceholder,
        conversationId: chatSessionId,
      }, chatSessionId, personaId);

      // Now answered: a second submission for this id in the same request is refused
      // above, and so is a later one that re-reads the transcript.
      clientToolState.answered.add(submittedCallId);
    }

    // Nothing recorded and everything refused: do not continue.
    //
    // Continuing would ask the provider to answer a call whose only new information was
    // rejected, which is the same dead end the empty-submission gate above refuses. A
    // partial rejection still continues: real results were recorded and the agent should
    // see them; the refusals are warned and returned.
    if (rejectedResults.length > 0 && rejectedResults.length === results.length) {
      this.sessionLog(
        "warn",
        `[completeClientToolCalls] no results recorded — all ${rejectedResults.length} submitted result(s) were rejected`,
        {
          conversationId: chatSessionId,
          rejectedResults: rejectedResults.map((r) => ({
            toolName: r.toolName,
            toolCallId: r.toolCallId,
            reason: r.reason,
          })),
        },
        chatSessionId,
        personaId
      );

      return {
        __typename: "ReactorErrorResponse",
        code: "CLIENT_TOOL_RESULT_REJECTED",
        message:
          `No client tool results were recorded: ${rejectedResults
            .map((r) => `${r.toolName} (${r.toolCallId || "missing id"}): ${r.reason}`)
            .join("; ")}.`,
        rejectedResults,
        timestamp: new Date(),
        recoverable: true,
      };
    }

    if (rejectedResults.length > 0) {
      this.sessionLog(
        "warn",
        `[completeClientToolCalls] recorded ${results.length - rejectedResults.length} result(s) and rejected ${rejectedResults.length} (duplicates or empty submissions); continuing with what was recorded`,
        {
          conversationId: chatSessionId,
          rejectedResults: rejectedResults.map((r) => ({
            toolName: r.toolName,
            toolCallId: r.toolCallId,
            reason: r.reason,
          })),
        },
        chatSessionId,
        personaId
      );
    }

    if (!continueProcessing) {
      // Return the last assistant message from the conversation
      const updated = await ReactorConversationModel.findOne(thinkingExecutionScope(this.context, chatSessionId)).lean().exec();
      const lastAssistant = [...(updated?.history || [])].reverse().find((h: any) => h.role === 'assistant');
      return {
        __typename: "ReactorChatMessage",
        id: lastAssistant?.id?.toString() || new ObjectId().toString(),
        role: lastAssistant?.role || "assistant",
        content: lastAssistant?.content || "Client tool results received.",
        timestamp: lastAssistant?.timestamp || new Date(),
        tool_calls: lastAssistant?.tool_calls || [],
        tool_results: lastAssistant?.tool_results || [],
        tool_errors: [],
        sessionId: chatSessionId,
      };
    }

    // Budget gate for the continuation.
    //
    // This path re-enters the provider loop to let the agent see the tool results,
    // so it stands at the head of a fresh, billable request — one the `sendMessage`
    // gate never saw. Placed *after* the persistence loop above and after the
    // `!continueProcessing` early return, so:
    //
    //   - tool results the browser already produced are recorded (they cost
    //     nothing and losing them would corrupt the transcript), and
    //   - a report-only call, which makes no provider request, is never refused.
    //
    // Refusing here is the right trade. A `hardStop` that bounded the user's
    // *messages* but not the AI turns they indirectly triggered is not a stop.
    // The transcript stays structurally valid either way: an assistant `tool_call`
    // with a matching `tool` result is exactly the shape providers require, so
    // stopping before the follow-up leaves nothing dangling.
    const continuationRefusal = await this.enforceUsageBudget(
      this.context.user?._id ? String(this.context.user._id) : undefined,
      "client-tool-continuation",
      chatSessionId,
      personaId
    );
    if (continuationRefusal) {
      this.sessionLog(
        "warn",
        "[completeClientToolCalls] Budget exhausted; tool results persisted but the continuation was refused",
        { chatSessionId, personaId },
        chatSessionId,
        personaId
      );
      return continuationRefusal;
    }

    // Re-enter the provider loop through `sendMessage`.
    //
    // The continuation must behave exactly like any other tool-result turn, and
    // `sendMessage` is the only path that owns the server-side AUTO tool loop.
    // This method previously called `executeProviderChat` / `processAIResponse`
    // directly — a *single* provider turn — so when the model answered the tool
    // results with a server-side tool call, nothing executed it: the turn ended
    // with that call unanswered and the UI sat in a pending/approval state until
    // the user explicitly resumed. Routing the continuation through `sendMessage`
    // (the same mechanism `continueToolExecution` uses) makes it run the AUTO
    // loop, so server tools execute immediately after a client-tool result.
    //
    // `continueAfterTools: true` is the flag built for this: the tool results are
    // already persisted above, so `sendMessage` loads the conversation and calls
    // the provider without appending a duplicate message.
    if (streamingMode === StreamingMode.SSE) {
      // The browser keeps its transport open for this conversation, so the turn
      // streams to it. Return the initiate-SSE shape the client expects and run
      // the continuation in the background, exactly as before.
      const updatedConversation = await ReactorConversationModel.findOne(thinkingExecutionScope(this.context, chatSessionId))
        .populate("user", "firstName lastName email avatar").exec();

      const response = await this.createInitiateSSEResponse(
        chatSessionId, updatedConversation as unknown as ReactorConversationDocument);
      onBackground((async () => {
        try {
          await this.sendMessageUnlocked({
            personaId,
            chatSessionId,
            message: '',
            role: 'tool',
            streamingMode,
            continueAfterTools: true,
            expectedThinkingTurnId,
          }, undefined, fence.token);
        } catch (err: any) {
          this.sessionLog("error", `[completeClientToolCalls] SSE continuation failed: ${err.message}`, {
            conversationId: chatSessionId,
          }, chatSessionId, personaId);
        }
      })());

      return response;
    }

    // Non-streaming: run the continuation and return its (normalised) response.
    return this.sendMessageUnlocked({
      personaId,
      chatSessionId,
      message: '',
      role: 'tool',
      streamingMode: StreamingMode.NONE,
      continueAfterTools: true,
      expectedThinkingTurnId,
    }, undefined, fence.token);
  }

  async attachImage(args: {
    image: string;
    personaId: string;
    chatSessionId: string;
  }): Promise<any> {
    const { image, personaId, chatSessionId } = args;

    // Validate chatSessionId
    this.validateChatSessionId(chatSessionId, "attachImage");

    try {
      // Validate conversation exists and user has access
      const conversation = await ReactorConversationModel.findOne({
        _id: chatSessionId,
        user: this.context.user,
      }).exec();

      if (!conversation) {
        throw new Error(
          "Conversation not found or you do not have permission to access it"
        );
      }

      const persona = await this.context
        .getService<AIPersonaProvider>("reactor.AIPersonaProvider@1.0.0", { chatSessionId })
        .getPersona(personaId);
      const provider = await this.resolveConversationProvider(
        chatSessionId,
        persona,
        undefined,
        conversation.providerId || undefined
      );
      const adapter = await this.providerService.getAdapter(provider);

      // Use atomic update to add image message to history
      // The attached-image message is a real turn input, so it is mirrored from the item that was
      // pushed rather than left to be inferred from `updated.history`.
      const imageAttachedEntry = {
        id: new ObjectId(),
        role: "user",
        content: "[Image attached]",
        timestamp: new Date(),
        // @ts-ignore
        imageData: image,
      };

      const imageAttachedUpdated = await ReactorConversationModel.findOneAndUpdate(
        { _id: chatSessionId },
        {
          $push: { history: imageAttachedEntry },
          $set: { updated: new Date() },
        },
        { new: true }
      ).exec();

      await this.mirrorPersistedAppend(
        chatSessionId,
        imageAttachedUpdated,
        imageAttachedEntry
      );

      // Process image with AI if supported
      let response;
      if (provider === "openai" && persona.modelId === "gpt-4-vision-preview") {
        // This call goes to the service directly, not through executeProviderChat.
        await this.providerService.assertModelAccess(provider, persona.modelId);
        // @ts-ignore
        // Auxiliary image analysis uses registry/persona defaults through the same
        // dispatch gate, not an unvalidated direct SDK call. It does not alter the
        // user's active logical-turn snapshot or conversation preferences.
        response = await this.executeProviderChat(provider, chatSessionId, persona, {
          personaId, chatSessionId, message: "What do you see in this image?", role: 'user',
        });

        if (response.choices && response.choices.length > 0) {
          const aiMessage = response.choices[0].message;
          // Use atomic update to add AI response
          // Per-item so the mirror can receive the same object as the fallback.
          const imageReplyItem = {
            id: new ObjectId(),
            role: aiMessage.role,
            content: aiMessage.content,
            timestamp: new Date(),
            tool_calls: aiMessage.tool_calls,
          };

          const imageReplyItemUpdated = await ReactorConversationModel.findOneAndUpdate(
            { _id: chatSessionId },
            {
              $push: { history: imageReplyItem },
              $set: { updated: new Date() },
            },
            // Required by the mirror: it reads the persisted item, which needs the
            // `_id` Mongo assigns on write.
            { new: true }
          ).exec();

          await this.mirrorPersistedAppend(
            chatSessionId,
            imageReplyItemUpdated,
            imageReplyItem
          );
        }
      }

      if (response) {
        return adapter.adaptResponse(response);
      } else {
        return {
          __typename: "ReactorChatMessage",
          id: Math.random().toString(36).substring(2, 15),
          role: "system",
          content: "Image attached successfully",
          timestamp: new Date(),
        };
      }
    } catch (error: any) {
      this.sessionLog("error", `Error attaching image: ${error.message}`, {
        error: error.message,
        personaId,
        chatSessionId,
        correlationId: v4(),
      }, chatSessionId, personaId);

      return this.createErrorResponse(
        ReactorErrorCode.IMAGE_ERROR,
        error.message || "Error attaching image",
        {
          details: error,
          operation: "attachImage",
          conversationId: chatSessionId,
          recoverable: true,
        }
      );
    }
  }

  async attachFiles(args: {
    files: ReactoryFileDocument[];
    chatSessionId: string;
  }): Promise<any> {
    const { files, chatSessionId } = args;

    this.sessionLog("info", "Attaching files to chat session", {
      chatSessionId,
      filesCount: files?.length || 0,
      userId: this.context.user?._id,
    }, chatSessionId);

    try {
      // Validate chatSessionId
      this.validateChatSessionId(chatSessionId, "attachFiles");

      if (files === null || files === undefined || files.length === 0) {
        throw new Error("Files are required for attachFiles");
      }

      // Validate conversation exists and user has access
      const conversation = await ReactorConversationModel.findOne({
        _id: chatSessionId,
        user: this.context.user,
      }).exec();

      if (!conversation) {
        throw new Error(
          "Conversation not found or you do not have permission to access it"
        );
      }

      const fileDetails = files.map((f) =>
        `- "${f.filename || f.alias || 'Unknown'}" (${f.mimetype || 'unknown type'}, ${f.size ? Math.round(f.size / 1024) + 'KB' : 'unknown size'}, path: ${f.path || 'N/A'}, id: ${f._id || f.id})`
      ).join("\n");

      const fileMessage = {
        id: new ObjectId(),
        role: "user" as const,
        content: `I have attached ${files.length} file(s) to this chat session:\n${fileDetails}\n\nYou can read the contents of any attached file using the readChatFile tool with the file id.`,
        timestamp: new Date(),
      };

      // extract all the file ids from the files array
      const fileIds = files.map((file) => {
        if (file._id) {
          return file._id;
        } else if (file.id) {
          return file.id;
        } else {
          // skip files that do not have an id
          this.context.warn("File does not have an ID, skipping", {
            file,
            chatSessionId,
          });
          return null;
        }
      }).filter((id) => id !== null);

      // Use atomic $push operation instead of push + save to avoid race conditions
      const updatedConversation =
        await ReactorConversationModel.findOneAndUpdate(
          {
            _id: chatSessionId,
            user: this.context.user._id,
          },
          {
            $push: { history: fileMessage, files: { $each: fileIds } },
            $set: { updated: new Date() },
          },
          {
            new: true,
            runValidators: true,
          }
        ).exec();

      if (!updatedConversation) {
        throw new Error("Failed to update conversation with file attachment");
      }

      await this.mirrorPersistedAppend(chatSessionId, updatedConversation, fileMessage);

      // Update token count after adding file attachment message
      await this.updateConversationTokenCount(chatSessionId);

      return {
        __typename: "ReactorChatMessage",
        sessionId: chatSessionId,
        ...fileMessage,
      };
    } catch (error: any) {
      this.context.error(`Error attaching files: ${error.message}`, {
        error,
        chatSessionId,
        filesCount: files?.length || 0,
        correlationId: v4(),
      });

      return this.createErrorResponse(
        ReactorErrorCode.FILE_ERROR,
        error.message || "Error attaching files",
        {
          details: error,
          operation: "attachFiles",
          conversationId: chatSessionId,
          recoverable: true,
        }
      );
    }
  }

  async attachUserFileToSession(
    sessionId: string,
    userFileId: string,
    path: string,
    options?: { description?: string; referenceOnly?: boolean }
  ): Promise<any> {
    const referenceOnly = options?.referenceOnly === true;

    this.sessionLog("info", "Attaching user file to session", {
      sessionId,
      userFileId,
      path,
      referenceOnly,
      userId: this.context.user?._id,
    }, sessionId);

    try {
      this.validateChatSessionId(sessionId, "attachUserFileToSession");

      if (!userFileId) {
        throw new Error("User file ID is required");
      }

      if (!path) {
        throw new Error("File path is required");
      }

      const conversation = await ReactorConversationModel.findOne({
        _id: sessionId,
        user: this.context.user,
      }).exec();

      if (!conversation) {
        throw new Error(
          "Conversation not found or you do not have permission to access it"
        );
      }

      let fileModel = await this.fileService.getFileModel(userFileId);

      if (!fileModel && referenceOnly) {
        const fileOid = ObjectId.isValid(userFileId)
          ? ObjectId.createFromHexString(userFileId)
          : new ObjectId();
        const baseName = nodePath.basename(path);
        let size = 0;
        try {
          if (fs.existsSync(path)) {
            size = fs.statSync(path).size;
          }
        } catch {
          // path may be virtual or inaccessible from server
        }
        fileModel = await ReactoryFile.create({
          _id: fileOid,
          id: fileOid,
          path,
          alias: baseName,
          filename: baseName,
          mimetype: "application/octet-stream",
          size,
          uploadContext: "desktop_local_reference",
          status: "reference",
          tags: ["desktop_local_reference"],
          owner: this.context.user?._id,
          uploadedBy: this.context.user?._id,
          created: new Date(),
        });
      }

      if (!fileModel) {
        fileModel = await this.fileService.getUserFileByPath(path);
        if (!fileModel && path && fs.existsSync(path)) {
          const fileOid = ObjectId.isValid(userFileId)
            ? ObjectId.createFromHexString(userFileId)
            : new ObjectId();
          const baseName = nodePath.basename(path);
          let size = 0;
          try {
            size = fs.statSync(path).size;
          } catch {
            // path may be virtual or inaccessible from server
          }
          fileModel = await ReactoryFile.create({
            _id: fileOid,
            id: fileOid,
            path,
            alias: baseName,
            filename: baseName,
            mimetype: this.fileService?.getMimeType ? this.fileService.getMimeType(nodePath.extname(path)) : "application/octet-stream",
            size,
            uploadContext: "desktop_local_reference",
            status: "reference",
            tags: ["desktop_local_reference"],
            owner: this.context.user?._id,
            uploadedBy: this.context.user?._id,
            created: new Date(),
          });
        }
      }

      if (fileModel === null || fileModel === undefined) {
        throw new Error(`File not found: ${userFileId} or ${path}`);
      }

      if (fileModel.isNew === true) {
        fileModel._id = ObjectId.createFromHexString(userFileId);
        fileModel.id = ObjectId.createFromHexString(userFileId);
        await fileModel.save();
      }

      if (!referenceOnly && fileModel.status === "reference") {
        const catalogPath = path || fileModel.path;
        if (catalogPath && fs.existsSync(catalogPath)) {
          const catalogged = await this.fileService.catalogFile(
            catalogPath,
            fileModel.mimetype,
            fileModel.alias,
            `chat::${sessionId}`,
            this.context.partner,
            this.context.user
          );
          if (catalogged) {
            fileModel = catalogged;
          }
        }
      }

      if (!fileModel || !fileModel._id) {
        throw new Error("Unable to resolve file model for attachment");
      }

      const resolvedFileId = fileModel._id.toString();

      const existingAttachment = conversation.files?.find(
        (f: any) =>
          f._id?.toString() === resolvedFileId ||
          (f as any)?.path === path
      );

      if (existingAttachment) {
        return {
          __typename: "ReactorAttachFileResponse",
          success: true,
          message: "File is already attached to this session",
          sessionId,
          fileId: resolvedFileId,
          path,
        };
      }

      const desc = options?.description?.trim();
      const fileMessage = {
        id: new ObjectId(),
        role: "user" as const,
        content: `I have attached a file from my files to this chat session:\n- "${fileModel.filename}" (${fileModel.mimetype || "unknown type"}, path: ${path}, id: ${resolvedFileId})${desc ? `\n\nContext: ${desc}` : ""}\n\nYou can read the contents using the readChatFile tool.`,
        timestamp: new Date(),
      };

      const updatedConversation = await ReactorConversationModel.findOneAndUpdate(
        {
          _id: sessionId,
          user: this.context.user?._id,
        },
        {
          $push: {
            files: fileModel._id,
            history: fileMessage,
          },
          $set: { updated: new Date() },
        },
        {
          new: true,
          runValidators: true,
        }
      ).exec();

      await this.mirrorPersistedAppend(
        sessionId,
        updatedConversation,
        fileMessage
      );

      if (!updatedConversation) {
        throw new Error("Failed to attach user file to session");
      }

      this.context.info("User file attached to session", {
        sessionId,
        userFileId: resolvedFileId,
        path,
        userId: this.context.user?._id,
        referenceOnly,
      });

      return {
        __typename: "ReactorAttachFileResponse",
        success: true,
        message: "File successfully attached to session",
        sessionId,
        fileId: resolvedFileId,
        path,
      };
    } catch (error: any) {
      this.context.error(`Error attaching user file to session: ${error.message}`, {
        error,
        sessionId,
        userFileId,
        path,
        correlationId: v4(),
      });

      return this.createErrorResponse(
        ReactorErrorCode.FILE_ERROR,
        error.message || "Error attaching user file to session",
        {
          details: error,
          operation: "attachUserFileToSession",
          conversationId: sessionId,
          recoverable: true,
        }
      );
    }
  }

  async pinFolderToSession(
    sessionId: string,
    folderPath: string,
    folderName: string
  ): Promise<any> {
    this.sessionLog("info", "Pinning folder to session", {
      sessionId,
      folderPath,
      folderName,
      userId: this.context.user?._id,
    }, sessionId);

    try {
      this.validateChatSessionId(sessionId, "pinFolderToSession");
      if (!folderPath) {
        throw new Error("Folder path is required");
      }

      const conversation = await ReactorConversationModel.findOne({
        _id: sessionId,
        user: this.context.user,
      }).exec();

      if (!conversation) {
        throw new Error(
          "Conversation not found or you do not have permission to access it"
        );
      }

      const pins = conversation.pinnedFolders || [];
      if (pins.some((p) => p.path === folderPath)) {
        return {
          __typename: "ReactorPinFolderResponse",
          success: true,
          message: "Folder is already pinned to this session",
          sessionId,
          path: folderPath,
        };
      }

      const folderMessage = {
        id: new ObjectId(),
        role: "user" as const,
        content: `I have pinned a folder for this chat session:\n- "${folderName}" (path: ${folderPath})\n\nUse list/read tools with this path when working with files in this folder.`,
        timestamp: new Date(),
      };

      const updated = await ReactorConversationModel.findOneAndUpdate(
        {
          _id: sessionId,
          user: this.context.user._id,
        },
        {
          $push: {
            pinnedFolders: { path: folderPath, name: folderName || folderPath },
            history: folderMessage,
          },
          $set: { updated: new Date() },
        },
        { new: true, runValidators: true }
      ).exec();

      await this.mirrorPersistedAppend(
        sessionId,
        updated,
        folderMessage
      );

      if (!updated) {
        throw new Error("Failed to pin folder to session");
      }

      return {
        __typename: "ReactorPinFolderResponse",
        success: true,
        message: "Folder pinned to session",
        sessionId,
        path: folderPath,
      };
    } catch (error: any) {
      this.context.error(`Error pinning folder: ${error.message}`, {
        error,
        sessionId,
        folderPath,
        correlationId: v4(),
      });
      return this.createErrorResponse(
        ReactorErrorCode.FILE_ERROR,
        error.message || "Error pinning folder to session",
        {
          details: error,
          operation: "pinFolderToSession",
          conversationId: sessionId,
          recoverable: true,
        }
      );
    }
  }

  async pinGraphPerspectiveToSession(
    sessionId: string,
    perspective: {
      label: string;
      kind?: string;
      rootId?: number;
      nodeId?: number;
      nodeName?: string;
      nodeType?: string;
    }
  ): Promise<any> {
    this.sessionLog("info", "Pinning graph perspective to session", {
      sessionId,
      perspective,
      userId: this.context.user?._id,
    }, sessionId);

    try {
      this.validateChatSessionId(sessionId, "pinGraphPerspectiveToSession");
      if (!perspective?.label) {
        throw new Error("Perspective label is required");
      }

      const conversation = await ReactorConversationModel.findOne({
        _id: sessionId,
        user: this.context.user,
      }).exec();

      if (!conversation) {
        throw new Error(
          "Conversation not found or you do not have permission to access it"
        );
      }

      const { label, kind, rootId, nodeId, nodeName, nodeType } = perspective;
      const hasRoot = rootId !== undefined && rootId !== null;
      const hasNode = nodeId !== undefined && nodeId !== null;

      const lines: string[] = [
        `I have pinned a system graph perspective for this chat session:`,
        `- Perspective: "${label}"${hasRoot ? ` (graph root node id: ${rootId})` : ""}${kind ? ` [${kind}]` : ""}`,
      ];
      if (hasNode) {
        lines.push(`- Focus node: "${nodeName || nodeId}" (node id: ${nodeId}${nodeType ? `, type: ${nodeType}` : ""})`);
      }
      lines.push(
        "",
        `When I ask questions, use the graph tools (searchGraph, getGraphNode, graphChildren, exploreGraph, graphLinks) to walk and search this perspective${hasRoot ? ` starting from root node ${rootId}` : ""}${hasNode ? `, prioritising the focus node ${nodeId}` : ""} before answering.`
      );

      const perspectiveMessage = {
        id: new ObjectId(),
        role: "user" as const,
        content: lines.join("\n"),
        timestamp: new Date(),
      };

      const updated = await ReactorConversationModel.findOneAndUpdate(
        {
          _id: sessionId,
          user: this.context.user._id,
        },
        {
          $push: { history: perspectiveMessage },
          $set: { updated: new Date() },
        },
        { new: true, runValidators: true }
      ).exec();

      if (!updated) {
        throw new Error("Failed to pin graph perspective to session");
      }

      await this.mirrorPersistedAppend(sessionId, updated, perspectiveMessage);

      return {
        __typename: "ReactorPinPerspectiveResponse",
        success: true,
        message: "Graph perspective pinned to session",
        sessionId,
      };
    } catch (error: any) {
      this.context.error(`Error pinning graph perspective: ${error.message}`, {
        error,
        sessionId,
        perspective,
        correlationId: v4(),
      });
      return this.createErrorResponse(
        ReactorErrorCode.FILE_ERROR,
        error.message || "Error pinning graph perspective to session",
        {
          details: error,
          operation: "pinGraphPerspectiveToSession",
          conversationId: sessionId,
          recoverable: true,
        }
      );
    }
  }

  async unpinFolderFromSession(sessionId: string, folderPath: string): Promise<any> {
    this.sessionLog("info", "Unpinning folder from session", {
      sessionId,
      folderPath,
      userId: this.context.user?._id,
    }, sessionId);

    try {
      this.validateChatSessionId(sessionId, "unpinFolderFromSession");
      if (!folderPath) {
        throw new Error("Folder path is required");
      }

      const conversation = await ReactorConversationModel.findOne({
        _id: sessionId,
        user: this.context.user,
      }).exec();

      if (!conversation) {
        throw new Error(
          "Conversation not found or you do not have permission to access it"
        );
      }

      const updated = await ReactorConversationModel.findOneAndUpdate(
        {
          _id: sessionId,
          user: this.context.user._id,
        },
        {
          $pull: { pinnedFolders: { path: folderPath } },
          $set: { updated: new Date() },
        },
        { new: true, runValidators: true }
      ).exec();

      if (!updated) {
        throw new Error("Failed to unpin folder from session");
      }

      return {
        __typename: "ReactorPinFolderResponse",
        success: true,
        message: "Folder unpinned from session",
        sessionId,
        path: folderPath,
      };
    } catch (error: any) {
      this.context.error(`Error unpinning folder: ${error.message}`, {
        error,
        sessionId,
        folderPath,
        correlationId: v4(),
      });
      return this.createErrorResponse(
        ReactorErrorCode.FILE_ERROR,
        error.message || "Error unpinning folder from session",
        {
          details: error,
          operation: "unpinFolderFromSession",
          conversationId: sessionId,
          recoverable: true,
        }
      );
    }
  }

  async detachUserFileFromSession(sessionId: string, 
    userFileId: string, 
    path: string, 
    deleteFile?: boolean): Promise<any> {
    this.sessionLog("info", "Detaching user file from session", {
      sessionId,
      userFileId,
      path,
      deleteFile,
      userId: this.context.user?._id,
    }, sessionId);

    try {
      // Validate inputs
      this.validateChatSessionId(sessionId, "detachUserFileFromSession");
      
      if (!userFileId) {
        throw new Error("User file ID is required");
      }
      
      if (!path) {
        throw new Error("File path is required");
      }

      // Validate conversation exists and user has access
      const conversation = await ReactorConversationModel.findOne({
        _id: sessionId,
        user: this.context.user,
      }).exec();

      if (!conversation) {
        throw new Error(
          "Conversation not found or you do not have permission to access it"
        );
      }

      // Use atomic update to remove the file attachment
      const updatedConversation = await ReactorConversationModel.findOneAndUpdate(
        {
          _id: sessionId,
          user: this.context.user._id,
        },
        {
          $pull: { 
            files: new ObjectId(userFileId)
          },
          $set: { updated: new Date() },
        },
        {
          new: true,
          runValidators: true,
        }
      ).exec();

      if (!updatedConversation) {
        throw new Error("Failed to detach user file from session");
      }

      if (deleteFile) {
        // If deleteFile is true, delete the file from the user's profile
        const fileModel = await this.fileService.getFileModel(userFileId);
        if (!fileModel) {
          this.context.warn(`File model not found for ID ${userFileId}`, {
            userId: this.context.user._id,
            sessionId,
            path,
          });

          return {
            __typename: "ReactorDetachFileResponse",
            success: true,
            message: "File successfully detached from session, but file model not found",
            sessionId,
            userFileId,
            path
          };
        }

        // Proceed to delete the file
        await this.fileService.deleteFile(fileModel);
      }

      this.context.info("User file detached from session", {
        sessionId,
        userFileId,
        path,
        userId: this.context.user._id
      });

      return {
        __typename: "ReactorDetachFileResponse",
        success: true,
        message: "File successfully detached from session",
        sessionId,
        userFileId,
        path
      };

    } catch (error: any) {
      this.context.error(`Error detaching user file from session: ${error.message}`, {
        error,
        sessionId,
        userFileId,
        path,
        correlationId: v4(),
      });

      return this.createErrorResponse(
        ReactorErrorCode.FILE_ERROR,
        error.message || "Error detaching user file from session",
        {
          details: error,
          operation: "detachUserFileFromSession",
          conversationId: sessionId,
          recoverable: true,
        }
      );
    }
  }

  async deleteChatSession(args: { id: string }): Promise<boolean> {
    const { id } = args;

    this.sessionLog("info", "Deleting chat session", {
      chatSessionId: id,
      userId: this.context.user?._id,
    }, id);

    try {
      const result = await ReactorConversationModel.deleteOne({
        _id: id,
        user: this.context.user,
        // Only the owning client may delete its conversation (WP-B2).
        ...this.conversationClientScope(),
      }).exec();

      if (result.deletedCount > 0 && this.context?.telemetry) {
        this.context.telemetry.increment("reactor_chat_sessions_deleted_total", 1, {
          personaId: "unknown",
        });
      }

      // Rows are removed ONLY when the document delete actually happened. Pruning rows for a
      // conversation we did not delete (wrong owner, already gone) would destroy a transcript that
      // still belongs to someone.
      if (result.deletedCount > 0) {
        await this.mirrorDeletedConversation(String(id));
      }

      this.sessionLog(result.deletedCount > 0 ? "info" : "warn",
        result.deletedCount > 0 ? "Chat session deleted" : "Chat session not found for deletion",
        { chatSessionId: id, deletedCount: result.deletedCount }, id);

      return result.deletedCount > 0;
    } catch (error) {
      this.sessionLog("error", `Error deleting chat session: ${(error as Error).message}`, {
        error: (error as Error).message,
        chatSessionId: id,
      }, id);
      return false;
    }
  }

  async deleteToolCall(chatSessionId: string, toolCallId: string, messageId?: string): Promise<boolean> {
    this.sessionLog("info", `Deleting tool call ${toolCallId}`, {
      chatSessionId,
      toolCallId,
      messageId,
      userId: this.context.user?._id,
    }, chatSessionId);

    try {
      const conversation = await ReactorConversationModel.findOne({
        _id: chatSessionId,
        user: this.context.user,
      }).exec();

      if (!conversation) {
        throw new Error(`Conversation ${chatSessionId} not found`);
      }

      let modified = false;
      // Phase 3 step 3b: the loop below mutates the Mongo document only, but
      // reads may be served from Postgres. Record exactly what changed so the
      // same change can be mirrored onto the message rows — otherwise the
      // deletion lands in Mongo and the tool call still appears in the UI.
      const removedMessageIds: string[] = [];
      const updatedMessages: any[] = [];

      // The working set comes from the message store. The array is retired, so iterating it would
      // examine an empty set — and its `Array.isArray` guard would skip the ENTIRE operation,
      // leaving the tool call visible in the transcript.
      const workingHistory: any[] = await this.loadActiveHistory(chatSessionId);

      {
        for (let i = workingHistory.length - 1; i >= 0; i--) {
          const msg: any = workingHistory[i];
          const isTargetMsg = messageId ? (msg.id?.toString() === messageId || msg.id === messageId) : true;

          if (isTargetMsg && Array.isArray(msg.tool_calls) && msg.tool_calls.some((tc: any) => tc.id === toolCallId)) {
            msg.tool_calls = msg.tool_calls.filter((tc: any) => tc.id !== toolCallId);
            if (Array.isArray(msg.tool_results)) {
              msg.tool_results = msg.tool_results.filter((r: any) => r.id !== toolCallId && r.toolCallId !== toolCallId);
            }
            if (Array.isArray(msg.tool_errors)) {
              msg.tool_errors = msg.tool_errors.filter((e: any) => e.id !== toolCallId);
            }
            modified = true;

            // If the message has no tool calls left and no meaningful text or content, remove it
            const hasContent = typeof msg.content === 'string'
              ? msg.content.trim().length > 0 && !msg.content.startsWith('Calling tool:') && msg.content !== 'Processing...'
              : !!msg.content;
            const hasOtherCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
            const hasThinking = typeof msg.thinking === 'string' && msg.thinking.trim().length > 0;
            const hasImages = Array.isArray(msg.images) && msg.images.length > 0;

            if (!hasContent && !hasOtherCalls && !hasThinking && !hasImages) {
              const removedId = this.historyItemId(msg);
              if (removedId) removedMessageIds.push(removedId);
              // The removal is expressed in the store by the mirrors below.
            } else {
              updatedMessages.push(msg);
            }
          } else if (msg.role === 'tool' && (msg.tool_call_id === toolCallId || msg.id === toolCallId)) {
            // Remove standalone tool message for this tool call
            const removedId = this.historyItemId(msg);
            if (removedId) removedMessageIds.push(removedId);
            // The removal is expressed in the store by the mirrors below.
            modified = true;
          }
        }
      }

      if (modified) {
        // Nothing on the document is written: the message store is authoritative and the mirrors
        // below are the write.

        // Mirror the mutation so the deleted tool call disappears under both
        // read sources, not just Mongo.
        for (const removedId of removedMessageIds) {
          await this.mirrorDeletedMessage(chatSessionId, removedId);
        }
        for (const updated of updatedMessages) {
          await this.mirrorUpdatedMessage(chatSessionId, updated);
        }

        this.sessionLog("info", `Tool call ${toolCallId} deleted successfully`, { chatSessionId, toolCallId }, chatSessionId);
        return true;
      }

      return false;
    } catch (error) {
      this.sessionLog("error", `Error deleting tool call ${toolCallId}: ${(error as Error).message}`, {
        error: (error as Error).message,
        chatSessionId,
        toolCallId,
      }, chatSessionId);
      throw error;
    }
  }

  async loadChatSession(
    chatSessionId: string
  ): Promise<TReactorConversationDocument | null> {
    this.sessionLog("debug", "Loading chat session", {
      chatSessionId,
      userId: this.context.user?._id,
      timestamp: new Date().toISOString(),
    }, chatSessionId);

    if (!chatSessionId) {
      const errorResponse = this.createErrorResponse(
        ReactorErrorCode.MISSING_REQUIRED_FIELD,
        "Chat session ID is required for loadChatSession",
        {
          operation: "loadChatSession",
          recoverable: false,
        }
      );
      throw new Error(errorResponse.message);
    }

    // Load the chat session by ID
    const chatSession = await ReactorConversationModel.findOne({
      _id: chatSessionId,
      user: this.context.user,
    })
      .populate("user", "firstName lastName email avatar")
      .exec();

    if (!chatSession) {
      this.sessionLog("error", "Chat session not found during loadChatSession", {
        chatSessionId,
        userId: this.context.user?._id,
      }, chatSessionId);
      throw new Error(
        `Chat session with ID ${chatSessionId} not found or you do not have permission to access it.`
      );
    }

    // Validate the loaded conversation
    this.validateConversationDocument(
      chatSession,
      "loadChatSession",
      "loaded_session"
    );

    // Hydrate persisted MCP connections from session mcp.yaml
    const sessionFolder = (chatSession as any).sessionFolder;
    if (sessionFolder) {
      try {
        const mcpConfig = loadSessionMcpConfig(sessionFolder);
        if (mcpConfig.connections.length > 0) {
          const hydratedSessions = mcpConfig.connections.map((conn) => ({
            ...conn,
            status: 'inactive' as const,
          }));
          chatSession.mcpSessions = hydratedSessions;
          this.sessionLog("info", "Hydrated MCP sessions from mcp.yaml", {
            sessionFolder,
            connectionCount: hydratedSessions.length,
          }, chatSession._id?.toString(), chatSession.personaId);
        }
      } catch (err) {
        this.sessionLog("warn", "Failed to hydrate MCP sessions from mcp.yaml", {
          sessionFolder,
          error: err?.message || err,
        }, chatSession._id?.toString(), chatSession.personaId);
      }
    }

    this.sessionLog("info", "Successfully loaded chat session", {
      chatSessionId: chatSession._id?.toString(),
      personaId: chatSession.personaId,
      userId: chatSession.user?.toString(),
      historyLength: chatSession.history?.length || 0,
      tokenCount: chatSession.tokenCount,
      maxTokens: chatSession.maxTokens,
    }, chatSession._id?.toString(), chatSession.personaId);

    return chatSession;
  }

  private collectMacrosAndTools(args: {
    macros: Partial<MacroComponentDefinition<unknown>>[];
    tools: Partial<MacroToolDefinition>[];
    persona: IAIPersona;
  }): {
    macros: MacroComponentDefinition<unknown>[];
    tools: MacroToolDefinition[];    
  } {

    const macroMap = new Map<string, MacroComponentDefinition<unknown>>();
    const toolMap = new Map<string, MacroToolDefinition>();

    // 1. Add client-side macros reported from the client
    if (args.macros) {
      args.macros.forEach((macro) => {
        const key = macro.alias || macro.name;
        if (key && !macroMap.has(key)) {
          macroMap.set(key, {
            name: macro.name,
            nameSpace: macro.nameSpace,
            description: macro.description,
            version: macro.version,
            component: macro.component,
            runat: "client", // these are client side macros
            roles: macro?.roles ?? [],
            alias: macro.alias,
            // The macro's own tool declarations are part of its capability.
            // Dropping them was silently lossy: a macro that advertises its
            // function schema only through `tools` then had no server-side
            // definition, so the model's call could not be classified as
            // client-only and failed the turn.
            tools: (macro as any).tools ?? [],
          });
        }
      });
    }

    // 2. Add server-side macros defined on the persona (if not already added)
    args.persona.macros?.forEach((macro) => {
      const key = macro.alias || macro.name;
      if (key && !macroMap.has(key)) {
        macroMap.set(key, {
          name: macro.name,
          nameSpace: macro.nameSpace,
          description: macro.description,
          version: macro.version,
          // Preserve the macro's own scope. This previously hardcoded "server", which
          // silently relabelled a persona's client-only macros (e.g. `image`) as
          // server-side — and a mislabelled client tool is exactly what wedges a
          // headless sub-agent. Anything that does not declare `runat: 'client'`
          // resolves to 'server' via getToolScope, preserving the old default.
          runat: getToolScope(macro),
          roles: macro.roles ?? [],
          alias: macro.alias || macro.name,
          enabled: macro.enabled ?? true,
        });
      }
    });

    // 3. Add client-side tools reported from the client
    if (args.tools) {
      args.tools.forEach((tool) => {
        const toolName = tool.function?.name || (tool as any).name;
        if (toolName && !toolMap.has(toolName)) {
          toolMap.set(toolName, {
            type: tool.type ?? "function",
            runat: tool.runat ?? "client",
            enabled: tool.enabled ?? true,
            roles: tool.roles ?? [],
            function: tool.function,
          });
        }
      });
    }

    // 4. Add persona tools (if not already added).
    //
    // Scope is inherited from the owning macro. Persona tools are flattened from
    // `persona.macros[].tools` in most persona definitions, which drops the macro's
    // `runat`; without re-applying it a tool advertised by a client macro (e.g. the
    // `image` macro's `image` tool) looks server-side and is handed to a headless
    // agent that has no browser to run it. `inheritToolScopes` only *adds* a scope
    // where one is missing, so an explicit `runat` on the tool still wins.
    inheritToolScopes(args.persona?.macros, args.persona?.tools).forEach((tool) => {
      const toolName = tool.function?.name || (tool as any).name;
      if (toolName && !toolMap.has(toolName)) {
        toolMap.set(toolName, {
          type: tool.type ?? "function",
          runat: (tool as any).runat ?? "server",
          enabled: tool.enabled ?? true,
          roles: tool.roles ?? [],
          function: tool.function,
        });
      }
    });

    // Apply the configuration overrides (tools.yaml → database), then the
    // environment and role gates. A tool the caller cannot use must never reach
    // the model — this is the collection-time enforcement point for a session.
    const toolConfig = this.resolveToolConfigService();
    const rawTools = Array.from(toolMap.values());
    const rawMacros = Array.from(macroMap.values());
    const configuredTools = toolConfig ? rawTools.map((tool) => toolConfig.getEffectiveTool(tool)) : rawTools;
    const configuredMacros = toolConfig ? rawMacros.map((macro) => toolConfig.getEffectiveMacro(macro)) : rawMacros;

    const dropped: { name?: string; reason?: string }[] = [];
    const policy = toolPolicyFromContext(this.context, { macros: configuredMacros });
    const tools = filterToolsForPolicy(configuredTools, policy, dropped);
    const macros = filterMacrosForPolicy(configuredMacros, policy, dropped);

    if (dropped.length > 0) {
      this.context.log?.(
        `collectMacrosAndTools: ${dropped.length} tool/macro(s) withheld from session (environment/role policy)`,
        { dropped },
        'debug',
        'ReactorConversationService.collectMacrosAndTools',
      );
    }

    return { macros, tools };
  }

  /** Resolve the tool configuration service, guarded for tests without DI. */
  private resolveToolConfigService(): any {
    try {
      const service = this.context?.getService?.('reactor.ToolConfigService@1.0.0');
      return service && typeof (service as any).getEffectiveTool === 'function' ? service : undefined;
    } catch {
      return undefined;
    }
  }

  /** Resolve the persona loader, guarded for tests without DI. */
  private resolvePersonaLoader(): any {
    try {
      return this.context?.getService?.('reactor.PersonaLoaderService@1.0.0');
    } catch {
      return undefined;
    }
  }

  /**
   * Reconcile the client-side capabilities recorded against a session.
   *
   * WHY THIS EXISTS
   *
   * A client's macro set is advertised once, when a session is *created*. Every
   * other way a session becomes active — a page reload, a new tab, a reconnect, a
   * navigation back into the conversation — loads the transcript and never
   * re-advertises. The session keeps whatever set it was born with, so if the
   * client's tools have since changed (a macro added, renamed, or shipped in a new
   * build) the stored set is stale and a tool the browser is perfectly able to run
   * is not recognised server-side.
   *
   * The failure is nastier than a missing feature: the model calls the tool, the
   * server cannot classify it as client-only, and the turn dies on a macro error.
   *
   * Calling this on **every** session establish makes the recorded set converge on
   * the client's real capabilities, whichever path opened the session.
   *
   * IDEMPOTENT AND ADDITIVE-BY-REPLACEMENT:
   *   - Client-reported entries are replaced wholesale, so a removed macro really
   *     does disappear rather than lingering forever.
   *   - Server-side (runat: 'server') macros and tools are left untouched — the
   *     client has no authority over what the persona may run server-side.
   *   - An empty advertisement is treated as "the client reports nothing" only when
   *     it is explicitly an empty array; `undefined` means "no change", so a caller
   *     that omits the field cannot accidentally wipe the session's tool set.
   */
  async syncClientCapabilities(args: {
    chatSessionId: string;
    macros?: Partial<MacroComponentDefinition<unknown>>[] | null;
    tools?: Partial<MacroToolDefinition>[] | null;
  }): Promise<{
    synced: boolean;
    clientMacros: string[];
    clientTools: string[];
    macrosTotal: number;
    toolsTotal: number;
  }> {
    const { chatSessionId } = args;
    this.validateChatSessionId(chatSessionId, "syncClientCapabilities");

    const conversation = await ReactorConversationModel.findOne({
      _id: chatSessionId,
      user: this.context.user,
    }).exec();

    if (!conversation) {
      throw new Error(
        "Conversation not found or you do not have permission to access it"
      );
    }

    const existingMacros = (conversation.macros || []) as any[];
    const existingTools = (conversation.tools || []) as any[];

    // Server-side entries are never the client's to change.
    const serverMacros = existingMacros.filter((m) => m?.runat !== "client");
    const serverTools = existingTools.filter((t) => t?.runat !== "client");

    // The client-reported entries as they stand now, split out so an *omitted*
    // `macros`/`tools` argument can preserve them.
    //
    // This distinction matters and was got wrong first time round: seeding the
    // next set from the server entries alone meant that calling this with, say,
    // only `macros` supplied silently emptied `tools`. A caller omitting a field
    // is saying "no change", not "remove everything" — and the cost of guessing
    // wrong is a session that can no longer run tools the browser supports, which
    // is precisely the failure this method exists to prevent.
    //
    //   undefined  -> preserve the existing client entries
    //   []         -> clear them
    //   [ ... ]    -> replace them
    const existingClientMacros = existingMacros.filter((m) => m?.runat === "client");
    const existingClientTools = existingTools.filter((t) => t?.runat === "client");
    const nextMacros = [...serverMacros];
    const nextTools = [...serverTools];

    if (Array.isArray(args.macros)) {
      for (const macro of args.macros) {
        const key = (macro as any)?.alias || (macro as any)?.name;
        if (!key) continue;
        nextMacros.push({
          name: (macro as any).name,
          nameSpace: (macro as any).nameSpace,
          description: (macro as any).description,
          version: (macro as any).version,
          component: (macro as any).component,
          runat: "client",
          roles: (macro as any)?.roles ?? [],
          alias: (macro as any).alias,
          // The macro's own tool declarations are part of its capability. Dropping
          // them here would leave a macro that advertises itself only through
          // `tools` with no server-side definition at all.
          tools: (macro as any).tools ?? [],
        } as any);
      }
    } else {
      // Omitted means "no change", not "remove every client macro". Seeding the
      // next set from the server entries alone made an omitted field silently
      // destructive — the session would lose macros the browser still runs.
      nextMacros.push(...existingClientMacros);
    }

    if (Array.isArray(args.tools)) {
      for (const tool of args.tools) {
        const toolName =
          (tool as any)?.function?.name || (tool as any)?.name;
        if (!toolName) continue;
        nextTools.push({
          type: (tool as any).type ?? "function",
          // Client-reported tools are client-run unless they say otherwise; a
          // browser cannot execute a server tool.
          runat: (tool as any).runat ?? "client",
          enabled: (tool as any).enabled ?? true,
          roles: (tool as any).roles ?? [],
          function: (tool as any).function,
        } as any);
      }
    } else {
      // Same contract as `macros` above: omitted preserves, `[]` clears.
      nextTools.push(...existingClientTools);
    }

    // Same policy as session creation: apply configuration overrides, then drop
    // anything this session may not use (environment / role). A client cannot
    // re-advertise a tool the caller is not allowed to have.
    const toolConfig = this.resolveToolConfigService();
    const policy = toolPolicyFromContext(this.context, {
      macros: toolConfig ? nextMacros.map((m: any) => toolConfig.getEffectiveMacro(m)) : nextMacros,
    });
    const droppedClient: { name?: string; reason?: string }[] = [];
    const filteredMacros = filterMacrosForPolicy(
      toolConfig ? nextMacros.map((m: any) => toolConfig.getEffectiveMacro(m)) : nextMacros,
      policy,
      droppedClient,
    );
    const filteredTools = filterToolsForPolicy(
      toolConfig ? nextTools.map((t: any) => toolConfig.getEffectiveTool(t)) : nextTools,
      policy,
      droppedClient,
    );
    if (droppedClient.length > 0) {
      this.sessionLog(
        "debug",
        `syncClientCapabilities: ${droppedClient.length} reported capability(ies) withheld (environment/role policy)`,
        { dropped: droppedClient },
        chatSessionId,
        conversation.personaId,
      );
    }

    conversation.macros = filteredMacros;
    conversation.tools = filteredTools;
    await conversation.save();

    const clientMacros = filteredMacros
      .filter((m: any) => m?.runat === "client")
      .map((m: any) => m?.alias || m?.name)
      .filter(Boolean);
    const clientTools = filteredTools
      .filter((t: any) => t?.runat === "client")
      .map((t: any) => t?.function?.name || t?.name)
      .filter(Boolean);

    this.sessionLog(
      "info",
      "Synchronised client capabilities onto session",
      {
        chatSessionId,
        clientMacros,
        clientTools,
        macrosTotal: nextMacros.length,
        toolsTotal: nextTools.length,
      },
      chatSessionId,
      conversation.personaId
    );

    return {
      synced: true,
      clientMacros,
      clientTools,
      macrosTotal: nextMacros.length,
      toolsTotal: nextTools.length,
    };
  }

  /**
   * Client-routed tool calls still awaiting a result.
   *
   * This is the *replay* surface. When a client executes a client-side tool and
   * the completion call then fails — a dropped connection, a closed tab, a browser
   * that slept mid-request — the assistant message keeps a `tool_call` that nothing
   * ever answers. The transcript is permanently malformed: the next provider
   * request carries a tool call with no tool result, which providers reject or, at
   * best, mis-handle.
   *
   * Today nothing recovers from that. A client that reconnects can instead ask
   * this question, re-run or re-report whatever is still outstanding, and the
   * session heals.
   *
   * A call is outstanding when:
   *   - it belongs to an assistant message in the active transcript,
   *   - it is client-routed (declared `runat: 'client'` on the session, or known
   *     to the macro registry as a client tool), and
   *   - no `tool` message exists for its `tool_call_id` yet.
   *
   * A placeholder `tool` row — the forwarding record `persistClientToolForwarding`
   * writes — does NOT count as an answer (see `isClientToolPlaceholderEntry`): the
   * call was handed to the browser and is still owed a result. Counting it would
   * make every forwarded call invisible to this query, which is the opposite of
   * what a replay surface is for.
   *
   * Each entry also carries `ageMs` and `expired`, derived from the owning
   * assistant message's timestamp. They are reported so a caller can act on the
   * deadline itself; the server also enforces it, but only lazily — see
   * `reconcileExpiredClientToolCalls` for why there is no sweeper and what that
   * costs.
   */
  async getPendingClientToolCalls(args: {
    chatSessionId: string;
  }): Promise<IPendingClientToolCall[]> {
    const { chatSessionId } = args;
    this.validateChatSessionId(chatSessionId, "getPendingClientToolCalls");

    const conversation = await ReactorConversationModel.findOne({
      _id: chatSessionId,
      user: this.context.user,
    }).lean().exec();

    if (!conversation) {
      throw new Error(
        "Conversation not found or you do not have permission to access it"
      );
    }

    // Heal before reporting.
    //
    // A reconnecting client asks this question precisely because something went
    // wrong, and the most likely thing is that the answer never arrived. Closing the
    // expired calls *first* means the list a client is handed contains only calls it
    // can still usefully run: one that timed out was already failed in the
    // transcript, and re-running it would ask the browser to answer a call the model
    // has since been told failed. Failure here is warned and swallowed — a
    // reconciler hiccup must not take out the replay surface that repairs the
    // session.
    //
    // Except a call the turn is still paused on (`keepParked`). Nothing has moved
    // the conversation past it and the model has been told nothing, so the browser
    // asking now is the answer the pause was waiting for, however late. Observed
    // live 2026-12-18: a page reloaded mid-turn reopened the chat six minutes after
    // a `component` call was forwarded; failing it here left the side panel empty
    // and the turn stopped, with nothing to resume it. Handed over instead, the
    // browser runs it, reports it and continues the turn.
    try {
      // `personaId` is taken from the conversation, not from the caller. This method
      // (the replay surface a reconnecting browser asks) has no personaId in its
      // arguments, and `sessionLog` only writes to the per-conversation file when it
      // can resolve a logger — either from its warm cache or from a personaId. Observed
      // live 2026-11-04: the reconciler rewrote the timed-out `side_panel_state`
      // placeholder at 13:41:26 and the WARN reached the global context only, so the
      // session log showed nothing at all. The conversation is the authoritative source
      // for its own persona, so passing it here means a failed call can never be
      // invisible in the log an operator actually reads.
      const reconcilePersonaId = (conversation as any)?.personaId;
      const expired = await this.reconcileExpiredClientToolCallsWithin(
        conversation as any,
        chatSessionId,
        reconcilePersonaId,
        { keepParked: true }
      );
      if (expired.length > 0) {
        this.sessionLog(
          "warn",
          `[getPendingClientToolCalls] failed ${expired.length} expired client tool call(s) before reporting pending calls`,
          {
            conversationId: chatSessionId,
            toolCalls: expired.map((c) => ({ toolName: c.toolName, toolCallId: c.toolCallId, ageMs: c.ageMs })),
          },
          chatSessionId,
          reconcilePersonaId
        );
      }
    } catch (reconcileError: any) {
      this.sessionLog(
        "warn",
        `[getPendingClientToolCalls] deadline reconciliation failed, reporting what is visible: ${reconcileError?.message}`,
        { conversationId: chatSessionId },
        chatSessionId
      );
    }

    // Re-read rather than filter: the reconciler has just written results, and the
    // second read is what sees them. One extra transcript read on a recovery path is
    // cheaper than a pending list that contradicts the transcript.
    const { pending } = await this.readClientToolState(conversation as any, chatSessionId);
    const overdue = pending.filter((call) => call.expired && call.parked);
    if (overdue.length > 0) {
      this.sessionLog(
        "info",
        `[getPendingClientToolCalls] handing ${overdue.length} overdue client tool call(s) to the reconnecting client: the turn is still paused on them`,
        {
          conversationId: chatSessionId,
          toolCalls: overdue.map((c) => ({ toolName: c.toolName, toolCallId: c.toolCallId, ageMs: c.ageMs })),
        },
        chatSessionId,
        (conversation as any)?.personaId
      );
    }
    return pending;
  }

  /**
   * Read the transcript once and derive everything the client-tool lifecycle needs.
   *
   * Three consumers disagree about nothing except what they look at, so they share
   * this read instead of each growing its own predicate — the predicates have to
   * agree, and the way to guarantee that is to have exactly one:
   *
   *   - `getPendingClientToolCalls` reports `pending` to a reconnecting client;
   *   - `reconcileExpiredClientToolCalls` fails the `expired` subset;
   *   - `completeClientToolCalls` uses `answered` to refuse a duplicate submission
   *     and `pending` to refuse a submission that contains nothing at all.
   *
   * AGE IS DERIVED, NEVER STORED. `ageMs` is `now - owningMessage.timestamp`, so the
   * deadline needs no timer, no per-call record and no sweeper state to survive a
   * restart. A message with no readable timestamp yields `ageMs: null` and
   * `expired: false` — an absent timestamp cannot prove a call is old, and failing a
   * live call because its age is unknown would be worse than waiting.
   */
  private async readClientToolState(
    conversation: any,
    conversationId: string,
    now: number = Date.now(),
    strict = false,
  ): Promise<{ pending: IPendingClientToolCall[]; answered: Set<string> }> {
    const clientRouted = this.collectClientRoutedToolNames(conversation);
    const messages = await this.resolveClientToolTranscript(conversation, conversationId, strict);

    // Everything already answered, regardless of role ordering. A placeholder row is
    // deliberately not an answer — see `isClientToolPlaceholderEntry`.
    const answered = new Set<string>();
    for (const message of messages as any[]) {
      if (
        message?.role === "tool" &&
        message?.tool_call_id &&
        !isClientToolPlaceholderEntry(message)
      ) {
        answered.add(String(message.tool_call_id));
      }
    }

    const timeoutMs = clientToolTimeoutMs();
    const pending: IPendingClientToolCall[] = [];

    // The latest message that is not a tool row. A call on that message is one the turn
    // is still paused on: no user message, and no later assistant turn, has moved the
    // conversation past it.
    let latestTurnIndex = -1;
    (messages as any[]).forEach((message, index) => {
      if (message?.role !== "tool") latestTurnIndex = index;
    });

    for (let index = 0; index < messages.length; index++) {
      const message = (messages as any[])[index];
      if (message?.role !== "assistant" || !Array.isArray(message?.tool_calls)) {
        continue;
      }

      const rawTimestamp = message?.timestamp ? new Date(message.timestamp) : null;
      const createdAtMs =
        rawTimestamp && Number.isFinite(rawTimestamp.getTime()) ? rawTimestamp.getTime() : null;
      const ageMs = createdAtMs === null ? null : Math.max(0, now - createdAtMs);

      for (const call of message.tool_calls) {
        const callId = call?.id ? String(call.id) : null;
        const name = call?.function?.name || call?.name;
        if (!callId || !name) continue;
        if (answered.has(callId)) continue;
        if (!clientRouted.has(name)) continue;

        pending.push({
          toolCallId: callId,
          toolName: name,
          args: call?.function?.arguments ?? call?.arguments ?? null,
          status: call?.status || "pending",
          createdAt: createdAtMs === null ? null : new Date(createdAtMs).toISOString(),
          ageMs,
          expired: ageMs !== null && ageMs > timeoutMs,
          parked: index === latestTurnIndex,
        });
      }
    }

    return { pending, answered };
  }

  /**
   * The transcript the client-tool predicates read.
   *
   * Store-backed when the mirror can answer — that is where writes land now — and the
   * conversation's own `history` otherwise. The store was already preferred; the only
   * change is that a store which throws falls through to the embedded array instead of
   * taking the whole pending query down with it, because every caller here is a
   * recovery path and a recovery path that throws is not a recovery path.
   */
  private async resolveClientToolTranscript(
    conversation: any,
    conversationId: string,
    strict = false,
  ): Promise<any[]> {
    const store = this.getMessageStore();
    if (
      store &&
      typeof (store as any).getActiveMessages === "function" &&
      typeof (store as any).toMessages === "function"
    ) {
      try {
        return store.toMessages(await store.getActiveMessages(conversationId));
      } catch (err: any) {
        if (strict) throw err;
        this.sessionLog(
          "warn",
          `[clientTool] store transcript read failed, falling back to embedded history: ${err?.message}`,
          { conversationId },
          conversationId
        );
      }
    }
    if (strict) {
      const fresh = await ReactorConversationModel.findOne(thinkingExecutionScope(this.context, conversationId)).lean().exec();
      if (!fresh) throw new Error('Conversation unavailable while reading tool results');
      return fresh.history || [];
    }
    return ((conversation as any)?.history || []) as any[];
  }

  /**
   * Fail client-routed tool calls whose answer never arrived.
   *
   * WHY THIS EXISTS
   *
   * A client-side tool is answered by the browser, and nothing on the server can
   * observe whether that answer is still coming. Before this method the roundtrip had
   * no deadline at all: if the tab was closed, reloaded or navigated away after the
   * call was forwarded, the assistant's `tool_call` kept its placeholder row forever
   * and the turn never resumed. The conversation looked merely slow rather than
   * broken, and the transcript stayed permanently malformed — a `tool_call` with no
   * result is exactly the shape providers reject.
   *
   * WHY THERE IS NO TIMER, `setInterval` OR WAIT-EVENT SWEEPER
   *
   * That was the ticket owner's explicit constraint, and it is the right one. A timer
   * would need state that outlives the request that created it, cancellation on every
   * completion path, and an iteration over every live conversation; get any of those
   * wrong and the process either leaks or fails live calls. So the deadline is
   * *derived from state that already exists*: the placeholder row and the owning
   * assistant message are already persisted and already carry a `timestamp`, so "is
   * this call expired?" is a pure function of those rows and the clock, evaluated
   * whenever something is already looking at the conversation.
   *
   * WHAT THAT COSTS — THE LIMITATION, STATED PLAINLY
   *
   * Without a background worker, an abandoned turn is only healed when something
   * observes it: a reconnecting client calling `getPendingClientToolCalls`, or a late
   * result arriving through `completeClientToolCalls`. Until then the call sits in the
   * transcript unanswered, so:
   *
   *   - a conversation nobody ever reopens stays wedged (the row is there, the turn is
   *     not running, and no request arrives to notice), and
   *   - any *other* code path that builds a provider request from that transcript — a
   *     later user message in the same conversation, for instance — can still hit the
   *     unanswered `tool_call` before reconciliation runs.
   *
   * Both are acceptable for this fix because they are bounded and observable, whereas
   * the sweeper is not: it needs a scheduler, a distributed lock (several node
   * processes share these conversations), and a policy for a call that expires while a
   * result is in flight. RECOMMENDED FOLLOW-UP, deliberately not built here: run this
   * method on a schedule instead of on demand — a Reactory workflow with a cron trigger
   * that walks conversations with a non-terminal client call, or a low-frequency
   * service interval — which would need the lock and the in-flight policy above. That
   * is a scheduling feature with its own failure modes, not a defect fix, so it does
   * not belong in this change.
   *
   * WHAT IT WRITES
   *
   * A genuine **failure** result, not the `[Client-side tool ...]` placeholder: the
   * content names the tool and says it timed out, the row replaces its placeholder, the
   * call's status becomes `error`, and a WARN records tool name, call id and elapsed
   * ms. The model therefore reads an honest failure it can act on, and the transcript
   * becomes valid again.
   */
  async reconcileExpiredClientToolCalls(
    conversationId: string,
    personaId?: string,
  ): Promise<Array<{ toolCallId: string; toolName: string; ageMs: number }>> {
    this.validateChatSessionId(conversationId, "reconcileExpiredClientToolCalls");

    const conversation = await ReactorConversationModel.findOne({
      _id: conversationId,
      user: this.context.user,
    })
      .lean()
      .exec();

    if (!conversation) {
      this.sessionLog(
        "warn",
        "[reconcileExpiredClientToolCalls] conversation not found; nothing to reconcile",
        { conversationId },
        conversationId,
        personaId
      );
      return [];
    }

    // Fall back to the conversation's own persona when the caller did not supply one,
    // so `sessionLog` can always resolve the per-conversation logger. Without this the
    // reconcile WARN silently lands only in the global context (observed live
    // 2026-11-04) and the whole point of the WARN — a failed tool call always leaving a
    // trace where an operator looks — is lost.
    return this.reconcileExpiredClientToolCallsWithin(
      conversation as any,
      conversationId,
      personaId ?? (conversation as any)?.personaId
    );
  }

  /**
   * The reconciler itself, against a conversation the caller already holds.
   *
   * Split out so the two hot callers (`getPendingClientToolCalls` and
   * `completeClientToolCalls`) do not pay a second conversation read to use it, and so
   * the public entry point stays a thin wrapper that only adds the fetch and the
   * permission filter.
   */
  /**
   * Reconcile abandoned client-tool calls at the start of a turn, before dispatch.
   *
   * WHY THIS OBSERVATION POINT EXISTS AT ALL
   *
   * The client-tool deadline is *derived* from state, not scheduled — there is
   * deliberately no sweeper (see `reconcileExpiredClientToolCalls`). But a deadline
   * that nothing evaluates is not a deadline, and the first live test of this fix
   * proved it in this very conversation:
   *
   *   13:18:42.858  `side_panel_state` forwarded; `awaiting_client_tool` emitted
   *   13:23:56.846  the user's next message — 5 min 14 s later, no event between
   *
   * The reconciler was reachable only from `getPendingClientToolCalls` and
   * `completeClientToolCalls`. The browser called neither, so the abandoned call was
   * never examined: its `[Client-side tool …]` placeholder was carried into the next
   * turn and the provider reported "tool call(s) had no result anywhere in the
   * transcript". The deadline existed on paper and never ran.
   *
   * A new user message is the one event guaranteed to follow an abandoned pause, so the
   * turn boundary is the reliable observation point. Running it here converts "silently
   * carried a placeholder forward" into "recorded a named timeout failure, plus a WARN
   * naming the tool and how long it waited" — the outcome the ticket asked for.
   *
   * NEVER BLOCKS THE TURN. A reconciler failure is warned and swallowed: the user's
   * message must still be sent, and the worst case degrades to the previous behaviour,
   * where the deadline simply is not applied on this request.
   */
  private async reconcileAbandonedClientToolsBeforeDispatch(
    conversation: any,
    conversationId: string,
    personaId?: string,
    fence?: { token: string; turnId?: string },
  ): Promise<Array<{ toolCallId: string; toolName: string; ageMs: number }>> {
    // The conversation is authoritative for its own persona; see the note in
    // `reconcileExpiredClientToolCalls`. A turn-boundary reconcile that cannot resolve a
    // session logger would report only to the global context, which is the invisibility
    // this programme exists to remove.
    const logPersonaId = personaId ?? (conversation as any)?.personaId;
    try {
      const expired = await this.reconcileExpiredClientToolCallsWithin(
        conversation,
        conversationId,
        logPersonaId,
        { fence }
      );

      if (expired.length > 0) {
        this.sessionLog(
          "warn",
          `[sendMessage] ${expired.length} abandoned client tool call(s) had timed out before this turn was dispatched`,
          {
            conversationId,
            toolCalls: expired.map((call) => ({
              toolName: call.toolName,
              toolCallId: call.toolCallId,
              ageMs: call.ageMs,
            })),
          },
          conversationId,
          logPersonaId
        );
      }

      return expired;
    } catch (reconcileErr: any) {
      this.sessionLog(
        "warn",
        `[sendMessage] failed to reconcile expired client tool calls: ${reconcileErr.message}`,
        { conversationId },
        conversationId,
        logPersonaId
      );
      return [];
    }
  }

  /**
   * `keepParked` spares calls the turn is still paused on (see `IPendingClientToolCall.parked`).
   * The browser's own paths set it: a browser asking for its pending calls, or reporting a
   * result, is the one party that can still answer such a call, and the model has not been
   * told anything about it yet. Failing the call there leaves the turn stopped with nobody to
   * resume it. The turn boundary does not set it: a new user message moves the conversation
   * past the call, so it is failed there as before.
   */
  private async reconcileExpiredClientToolCallsWithin(
    conversation: any,
    conversationId: string,
    personaId?: string,
    options?: { keepParked?: boolean; fence?: { token: string; turnId?: string } },
  ): Promise<Array<{ toolCallId: string; toolName: string; ageMs: number }>> {
    const timeoutMs = clientToolTimeoutMs();
    const { pending } = await this.readClientToolState(conversation, conversationId);
    const expired = pending.filter((call) => call.expired && !(options?.keepParked && call.parked));

    const closed: Array<{ toolCallId: string; toolName: string; ageMs: number }> = [];

    for (const call of expired) {
      const ageMs = call.ageMs ?? 0;
      const content =
        `Error executing client tool ${call.toolName}: the client never reported a result for ` +
        `this call within ${timeoutMs} ms, so it timed out. The tool runs in the user's browser; ` +
        `its result never reached the server. Treat this call as failed — do not assume it ` +
        `produced any output, and do not retry it in this turn.`;

      await this.persistClientToolResultRow({
        conversationId,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        content,
        toolErrors: [{ code: "CLIENT_TOOL_TIMEOUT", message: content }],
        status: "error",
        fence: options?.fence,
      });

      // Tool name, call id and elapsed ms in one line: the three facts needed to tell
      // "the browser was slow" from "the browser never heard about the call".
      this.sessionLog(
        "warn",
        `[reconcileExpiredClientToolCalls] client tool "${call.toolName}" (callId: ${call.toolCallId}) timed out after ${ageMs} ms — recorded a failure result`,
        {
          conversationId,
          toolName: call.toolName,
          toolCallId: call.toolCallId,
          ageMs,
          timeoutMs,
        },
        conversationId,
        personaId
      );

      closed.push({ toolCallId: call.toolCallId, toolName: call.toolName, ageMs });
    }

    return closed;
  }

  /**
   * Write one client-tool result row and settle the call.
   *
   * Extracted from the `completeClientToolCalls` loop because the reconciler needs the
   * identical sequence for a timed-out call, and two copies of "replace the
   * placeholder, else append, then backfill the owning message, then set the status"
   * would drift — the append-fallback and the mirror are both load-bearing (see the
   * comments inside), and a drifted copy fails silently.
   *
   * Returns whether a placeholder row existed and was replaced. That flag is
   * **good news**: it means the browser-facing path wrote its row and this result took
   * its place. It is not evidence that a placeholder is still stored.
   */
  private async persistClientToolResultRow(args: {
    conversationId: string;
    toolCallId: string;
    toolName: string;
    content: string;
    /** Entry mirrored into the owning assistant message's `tool_results`; omitted for a failure. */
    toolResultsEntry?: any;
    toolErrors?: Array<{ code: string; message: string }>;
    status: "success" | "error";
    fence?: { token: string; turnId?: string };
  }): Promise<boolean> {
    const { conversationId, toolCallId, toolName, content, toolResultsEntry, status } = args;
    // Deadline/replay entrypoints also use this writer. Acquire exclusion there,
    // but reuse the caller's fence during send/completion to avoid reentrancy.
    if (!args.fence) {
      const release = await this.acquireConversationTurn(conversationId);
      if (!release) throw new Error('Conversation is busy; tool result was not written');
      let durable: Awaited<ReturnType<typeof acquireThinkingTurn>> | undefined;
      try {
        durable = await acquireThinkingTurn(this.context, conversationId);
        return await this.persistClientToolResultRow({ ...args, fence: { token: durable.token } });
      } finally {
        try { await durable?.release(); } finally { release(); }
      }
    }
    const writeScope = {
      ...thinkingExecutionScope(this.context, conversationId),
      'thinkingTurnLock.token': args.fence.token,
      ...(args.fence.turnId ? { 'activeThinking.turnId': args.fence.turnId } : {}),
    };
    const assertFence = async () => {
      const current = await ReactorConversationModel.findOne(writeScope).lean().exec();
      if (!current) throw new Error('Tool result turn or lock changed; persistence refused');
      return current;
    };
    const current = await assertFence();
    const placeholderStore = this.getMessageStore();
    // An authoritative store failure must fail closed, not dedupe against stale
    // embedded history. The entire read/check/write runs under durable exclusion.
    const transcript = placeholderStore
      ? placeholderStore.toMessages(await placeholderStore.getActiveMessages(conversationId))
      : current.history || [];
    if (transcript.some((row: any) => row.role === 'tool' &&
        String(row.tool_call_id) === toolCallId && !isClientToolPlaceholderEntry(row))) return false;
    const timestamp = new Date();

    // 1. Replace the placeholder tool message in history, when one exists.
    let hadPlaceholder = false;
    if (placeholderStore) {
      // The lookup is by `tool_call_id` inside the frozen array; the row is found instead. A
      // non-zero result means a placeholder existed, preserving the append-fallback decision below.
      await assertFence();
      const replaced = await placeholderStore.replaceToolMessageByToolCallId(
        conversationId,
        toolCallId,
        {
          content,
          toolResults: toolResultsEntry ? [toolResultsEntry] : undefined,
          timestamp,
        }
      );
      hadPlaceholder = replaced > 0;
    } else {
      const updateResult: any = await ReactorConversationModel.findOneAndUpdate(
        {
          ...writeScope,
          history: { $elemMatch: { tool_call_id: toolCallId, role: 'tool',
            content: { $regex: CLIENT_TOOL_PLACEHOLDER_PATTERN } } },
        },
        {
          $set: {
            "history.$.content": content,
            ...(toolResultsEntry
              ? { "history.$.tool_results": [toolResultsEntry] }
              : {}),
            "history.$.timestamp": timestamp,
            updated: timestamp,
          },
        }
      ).exec();
      hadPlaceholder = !!updateResult;
    }

    // 2. If no placeholder was found (e.g. client tool executed via PROMPT mode
    // where the server never created a placeholder), insert a new tool message.
    if (!hadPlaceholder) {
      // No placeholder row existed to replace, so the result is inserted fresh. The inserted
      // item is hoisted and handed to the mirror: this is the *ordinary* path for a client tool
      // reported for a batch the browser never received a placeholder for, and leaving the
      // fallback undefined dropped the result — leaving the tool_call unanswered and the
      // transcript permanently invalid.
      const fallbackEntry = {
        id: new ObjectId(),
        role: "tool",
        content,
        tool_call_id: toolCallId,
        tool_name: toolName,
        timestamp,
        tool_results: toolResultsEntry ? [toolResultsEntry] : ([] as any[]),
        ...(args.toolErrors ? { tool_errors: args.toolErrors } : {}),
      };

      const fallbackUpdated = await ReactorConversationModel.findOneAndUpdate(
        { ...writeScope, ...(placeholderStore ? {} : {
          history: { $not: { $elemMatch: { role: 'tool', tool_call_id: toolCallId } } },
        }) },
        {
          $push: { history: fallbackEntry },
          $set: { updated: new Date() },
        },
        { new: true }
      ).exec();

      if (!fallbackUpdated) throw new Error('Tool result append fence changed; persistence refused');
      await assertFence();
      if (placeholderStore) {
        // Here the store is authoritative, not a best-effort mirror. Do not
        // swallow append failures and then tell the caller its result was saved.
        const appended = await placeholderStore.appendMessage(conversationId, { ...fallbackEntry, _id: fallbackEntry.id });
        if (!appended) throw new Error('Authoritative tool result store unavailable; result was not saved');
      } else {
        await this.mirrorPersistedAppend(conversationId, fallbackUpdated, fallbackEntry);
      }
    }

    // 3. Backfill tool_results in the original assistant message that had tool_calls.
    // Only when there is a result to backfill: a timeout has none, and pushing an empty
    // entry would claim the tool produced something.
    //
    // The filter below is against the frozen array, so under the store source it matches nothing.
    // The tool call id is not a row key, so the owning row is found by JSONB containment.
    if (toolResultsEntry) {
      if (placeholderStore) {
        await assertFence();
        await placeholderStore.appendToolResultToOwningMessage(
          conversationId,
          toolCallId,
          toolResultsEntry
        );
      } else {
        await ReactorConversationModel.findOneAndUpdate(
          {
            ...writeScope,
            history: { $elemMatch: { 'tool_calls.id': toolCallId, 'tool_results.id': { $ne: toolCallId } } },
          },
          {
            $push: {
              "history.$.tool_results": toolResultsEntry,
            },
          }
        ).exec();
      }
    }

    // 4. Settle the call's own status. `error` for a timeout, so the transcript and any
    // UI reading it agree with the result row.
    await assertFence();
    await this.updateToolCallStatus(conversationId, toolCallId, status);

    return hadPlaceholder;
  }

  /**
   * Decide how to handle a tool call the conversation does not declare.
   *
   * Extracted from the AUTO loop because this is the branch that decides whether a
   * client-side tool is forwarded to the browser or the turn is refused — and both
   * ways of getting it wrong are silent:
   *
   *   - refusing a tool the browser can run turns a working capability into a
   *     macro error, which is the `chart` failure this whole path exists to fix;
   *   - forwarding a tool the browser cannot run leaves a `tool_call` that nothing
   *     will ever answer, and the transcript stays malformed.
   *
   * As a pure function of (name, conversation, registry) the policy can be asserted
   * without standing up a provider, a transport or a database.
   *
   * PRECEDENCE
   *
   *   1. Registry says `runat: 'client'`  -> forward. The registry is
   *      authoritative about what the server can run, so a client macro the server
   *      knows about is forwarded even if this session never recorded it — the
   *      stale-session case `syncClientCapabilities` repairs.
   *   2. Session says client (including a tool declared only inside a client
   *      macro's own `tools` list) -> refuse, but with the *actionable* message:
   *      the browser could run this, it just was not advertised for this session.
   *   3. Neither -> refuse as unknown. The model is told not to retry.
   */
  /**
   * Persist the placeholder for a client-routed tool call and forward it to the browser.
   *
   * Extracted from the AUTO loop so the plumbing can be exercised directly. Inline, it
   * was reachable only by standing up a provider, an SSE transport and Mongo — which
   * left the two things most likely to be silently wrong with no test at all: the
   * **shape of the placeholder row** and the **event the client receives**.
   *
   * WHY THE PLACEHOLDER EXISTS
   *
   * Providers require every `tool_call` in an assistant message to have a matching
   * `tool` result. The browser may take a while — or never answer — so a placeholder
   * is written immediately to keep the transcript structurally valid in the meantime.
   * `completeClientToolCalls` later replaces it with the real result, which is why the
   * placeholder carries the `tool_call_id` it does.
   *
   * FAILURE HANDLING, deliberately asymmetric:
   *
   *  - A failure to persist or mirror propagates. Without the placeholder the turn
   *    must not proceed as if the call had been forwarded, and the caller's own error
   *    handling is better placed to decide than a swallow here.
   *  - A failure to emit the SSE event is caught and warned. The placeholder is
   *    already durable, so the transcript is intact; the client simply was not told
   *    yet and will discover the call from the pending-tool query on reconnect. Losing
   *    the notification is recoverable, losing the placeholder is not.
   *
   * Non-SSE modes deliberately emit nothing: there is no stream to carry the event,
   * and the client learns of the call from the transcript instead.
   */
  private async persistClientToolForwarding(args: {
    conversationId: string;
    toolCall: any;
    toolName: string;
    streamingMode?: StreamingMode;
    personaId?: string;
  }): Promise<void> {
    const { conversationId, toolCall, toolName, streamingMode, personaId } = args;

    const placeholderEntry = {
      id: new ObjectId(),
      role: 'tool',
      // Built from the shared marker so the reader (`isClientToolPlaceholderEntry`)
      // cannot disagree with this writer about what a placeholder looks like.
      content: `${CLIENT_TOOL_PLACEHOLDER_PREFIX}${toolName}" will be executed in the user's browser. The result is not available server-side.]`,
      tool_call_id: toolCall.id,
      tool_name: toolName,
      timestamp: new Date(),
      tool_results: [] as any[],
    };

    const placeholderUpdated = await ReactorConversationModel.findOneAndUpdate(
      { _id: conversationId },
      {
        $push: { history: placeholderEntry },
        $set: { updated: new Date() },
      },
      { new: true }
    ).exec();

    await this.mirrorPersistedAppend(conversationId, placeholderUpdated, placeholderEntry);

    if (streamingMode !== StreamingMode.SSE) return;

    try {
      const forwardedEvent = StreamingEventFactory.createToolCallEvent(
        toolCall.id,
        toolName,
        typeof toolCall.function?.arguments === 'string'
          ? toolCall.function.arguments
          : JSON.stringify(toolCall.function?.arguments || {}),
        false,
        undefined,
        {
          sessionId: conversationId,
          conversationId,
          messageId: new ObjectId().toString(),
        }
      );
      await this.streamingTransportManager.sendEventToSession(conversationId, forwardedEvent);
    } catch (sseError: any) {
      this.sessionLog(
        'warn',
        `[sendMessage] AUTO mode: failed to forward registry-known client tool via SSE: ${sseError.message}`,
        { toolName, conversationId },
        conversationId,
        personaId
      );
    }
  }

  /**
   * Close a client-routed tool call that a headless turn can never execute.
   *
   * A delegated sub-agent (or any non-SSE turn) has no browser. The interactive path
   * — persist a placeholder, forward over SSE, pause for `ReactorCompleteClientToolCalls`
   * — would wedge the loop forever, because nothing can ever answer. Instead the call is
   * answered immediately with a `tool` result that explains why, so the provider receives
   * a structurally valid transcript and the loop continues to the next iteration.
   *
   * The message is written for the model: it names the tool, states that it is
   * browser-only, tells the agent not to retry it in this session, and points at the
   * server-side alternative. A silent refusal would just invite a retry.
   */
  private async persistHeadlessClientToolRefusal(args: {
    conversationId: string;
    toolCall: any;
    toolName: string;
    personaId?: string;
  }): Promise<void> {
    const { conversationId, toolCall, toolName, personaId } = args;

    const message =
      `The tool "${toolName}" runs in the user's browser and cannot execute in this ` +
      `session: this agent is running headless (it was delegated to, so no browser is ` +
      `attached and client-side tools are unavailable). Do not call "${toolName}" again ` +
      `here. Continue using the server-side tools available to you, or tell the caller ` +
      `that this capability requires an interactive client session.`;

    this.sessionLog(
      "info",
      `[sendMessage] AUTO mode: refusing client-side tool "${toolName}" — headless session has no browser`,
      { toolName, conversationId },
      conversationId,
      personaId
    );

    const refusalEntry = {
      id: new ObjectId(),
      role: 'tool' as const,
      content: message,
      tool_call_id: toolCall.id,
      tool_name: toolName,
      timestamp: new Date(),
      tool_results: [] as any[],
      tool_errors: [{ code: 'CLIENT_TOOL_UNAVAILABLE_HEADLESS', message }],
    };

    const refusalUpdated = await ReactorConversationModel.findOneAndUpdate(
      { _id: conversationId },
      { $push: { history: refusalEntry }, $set: { updated: new Date() } },
      { new: true }
    ).exec();

    await this.mirrorPersistedAppend(conversationId, refusalUpdated, refusalEntry);
  }

  private classifyUndeclaredToolCall(
    toolName: string,
    conversation: any
  ):
    | { forwardToClient: true; reason: null; message: null }
    | {
        forwardToClient: false;
        reason: "client-unavailable" | "unknown";
        message: string;
      } {
    // A registry lookup failure must not be read as "not a client tool" *or* as
    // "definitely a client tool". Failing closed to a refusal is the safe
    // direction: the model gets actionable feedback and the turn survives, whereas
    // forwarding a guess leaves a dangling tool call if the browser cannot run it.
    let registered: any = null;
    try {
      registered = this.macroService?.getMacro?.(toolName) as any;
    } catch {
      registered = null;
    }

    // `runat` defaults to server, matching every other read of it in this codebase
    // (`getToolRunAt` returns `tool.runat || "server"`). An entry that omits it is
    // therefore server-owned and must NOT be forwarded to a browser, which could
    // never produce a result and would hang the turn.
    if (registered?.runat === "client") {
      return { forwardToClient: true, reason: null, message: null };
    }

    if (this.collectClientRoutedToolNames(conversation).has(toolName)) {
      return {
        forwardToClient: false,
        reason: "client-unavailable",
        message:
          `The client-side tool "${toolName}" is not available in this session: it runs in the browser and was not ` +
          `registered when the conversation was created. Re-open the conversation, or ask the user to re-send so the ` +
          `client can advertise its tools, then retry.`,
      };
    }

    return {
      forwardToClient: false,
      reason: "unknown",
      message:
        `The tool "${toolName}" is not available in this conversation. Do not retry it; continue using the tools ` +
        `listed in your persona, or tell the user it is unavailable.`,
    };
  }

  private collectClientRoutedToolNames(conversation: any): Set<string> {
    const names = new Set<string>();

    for (const tool of (conversation?.tools || []) as any[]) {
      if (tool?.runat === "client") {
        const name = tool?.function?.name || tool?.name;
        if (name) names.add(String(name));
      }
    }

    for (const macro of (conversation?.macros || []) as any[]) {
      // A macro's scope decides the scope of the tools it declares.
      const macroIsClient = getToolScope(macro) === "client";

      if (macroIsClient) {
        const name = macro?.alias || macro?.name;
        if (name) names.add(String(name));
      }

      // A *client* macro's tools are client-run by virtue of belonging to it. A
      // *server* macro's tools run on the server and must NOT be swept in here.
      //
      // This loop previously ran for EVERY macro, unconditionally, so every tool
      // declared by any macro — server workflow/fs/graph macros included — was
      // classified as client-routed. For an interactive session that mostly went
      // unnoticed (the browser is a valid executor for the handful of genuinely
      // client tools), but a delegated sub-agent has no browser: its first macro
      // tool call was forwarded-and-paused and the turn stalled. A tool may still
      // opt into the client explicitly via its own `runat`.
      for (const tool of (macro?.tools || []) as any[]) {
        const name = toolNameOf(tool);
        if (!name) continue;
        if (macroIsClient || getToolScope(tool) === "client") names.add(name);
      }
    }

    return names;
  }

  private async createInitiateSSEResponse(chatSessionId: string, conversation: ReactorConversationDocument): Promise<ReactorInitiateSSEResponse> {
    console.log(`🔌 [ReactorConversationService] createInitiateSSEResponse called:`, {
      chatSessionId,
      conversationId: conversation._id?.toString(),
      hasStreamingSessionManager: !!this.streamingSessionManager,
      hasStreamingTransportManager: !!this.streamingTransportManager
    });

    const session = await this.streamingSessionManager.createSession({
      conversationId: chatSessionId,
      userId: this.context.user._id.toString(),          
      transport: "sse",
      capabilities: {
        supportsTokenStreaming: true,
        supportsToolStreaming: true,
        bufferSize: 1024,
        timeoutMs: 10000,
      }
    });
    
    console.log(`🔌 [ReactorConversationService] Streaming session created:`, {
      sessionId: session.sessionId,
      conversationId: session.conversationId,
      status: session.status,
      userId: session.userId,
      transport: session.transport,
      capabilities: session.capabilities
    });
    
    const sseUrl = new URL(safeUrl([sseUriRoot(), `reactor-chat/streaming/sse/${session.sessionId}`]));
    sseUrl.searchParams.set('transport', 'sse');
    sseUrl.searchParams.set('no-upgrade', 'true');
    sseUrl.searchParams.set('jwt', Helpers.getJwtTokenForUser(this.context.user));
    sseUrl.searchParams.set('expiry', new Date(Date.now() + 1000 * 60 * 60 * 24).toISOString());
    // This URL is returned to the browser: carry the tenant public key (bound
    // to the request Origin by the tenant middleware), never the secret.
    sseUrl.searchParams.set('x-client-key', this.context.partner.key);
    sseUrl.searchParams.set('x-client-public-key', (this.context.partner as any).publicKey || "");
    
    console.log(`🔌 [ReactorConversationService] SSE URL constructed:`, {
      baseUrl: sseUrl.toString(),
      sessionId: session.sessionId,
      conversationId: chatSessionId,
      hasJWT: !!sseUrl.searchParams.get('jwt'),
      hasClientKey: !!sseUrl.searchParams.get('x-client-key')
    });
    
    const response = {
      __typename: "ReactorInitiateSSE",
      sessionId: chatSessionId,
      endpoint: sseUrl.toString(),
      token: Helpers.getJwtTokenForUser(this.context.user),
      status: "active",
      expiry: new Date(Date.now() + 1000 * 60 * 60 * 24), // 24 hours          
      chatState: {
        __typename: "ReactorChatState",
        ...conversation,
      } as unknown as ReactorChatState,
    } as unknown as ReactorInitiateSSEResponse;
    
    console.log(`✅ [ReactorConversationService] SSE response created successfully:`, {
      sessionId: chatSessionId,
      endpoint: sseUrl.toString(),
      hasToken: !!response.token
    });
    
    return response;
  }

  async startChatSession(args: {
    language?: string;
    languagePreference?: LanguagePreference;
    personaId: string;
    macros: Partial<MacroComponentDefinition<unknown>>[];
    tools: Partial<MacroToolDefinition>[];
    systemPrompt: string;
    streamingMode: StreamingMode;
    promptMergeStrategy: PromptMergeStrategy;
    toolApprovalMode: ToolApprovalMode;
    contextFromSessionId?: string;
    modelId?: string;
    providerId?: string;
  }): Promise<ReactorInitChatResponse> {
    this.sessionLog("debug", "Starting chat session", {
      personaId: args.personaId,
      userId: this.context.user?._id,
      macrosCount: args.macros?.length || 0,
      toolsCount: args.tools?.length || 0,
      timestamp: new Date().toISOString(),
    });

    try {
      //
      const persona = await this.personaProvider.getPersona(args.personaId);
      if (!persona) {
        this.sessionLog("error", "Persona not found during startChatSession", {
          personaId: args.personaId,
          userId: this.context.user?._id,
        });
        throw new Error(`Persona with id ${args.personaId} not found`);
      }

      const conversation = await this.getNewConversation(persona, {
        use_case: (args as any).use_case,
        edges: (args as any).edges,
      });
      if (!conversation || !conversation._id) {
        this.sessionLog("error",
          "Failed to create new conversation in startChatSession",
          {
            personaId: args.personaId,
            userId: this.context.user?._id,
          }
        );
        throw new Error("Failed to create new conversation");
      }

      const responseLanguageState = nextResponseLanguage(
        (conversation as any).responseLanguageState?.uiLanguage ? (conversation as any).responseLanguageState : undefined, {
        language: args.language, languagePreference: args.languagePreference, role: 'user',
      }, (this.context.user as any)?.il8n?.locale || 'en');
      await persistResponseLanguage(ReactorConversationModel, conversation._id, this.context.user._id, responseLanguageState);
      (conversation as any).responseLanguageState = responseLanguageState;

      // Apply model/provider overrides if specified
      let modelOrProviderChanged = false;
      if (args.modelId && conversation.modelId !== args.modelId) {
        conversation.modelId = args.modelId;
        modelOrProviderChanged = true;
      }
      if (args.providerId && conversation.providerId !== args.providerId) {
        conversation.providerId = args.providerId;
        modelOrProviderChanged = true;
      }

      // Re-resolve maxTokens whenever starting a session or when model/provider changed.
      // A non-authoritative resolution is a failed lookup, not a real 200 000 — never let it
      // shrink the budget, but still persist a genuine model/provider change. The limit comes
      // from the provider registry, never from the persona.
      const previousMaxTokens = conversation.maxTokens;
      const resolution = await this.resolveModelContextLength(
        conversation.modelId,
        conversation.providerId
      );
      const nextMaxTokens = this.resolvePersistedMaxTokens(previousMaxTokens, resolution);
      if (nextMaxTokens !== undefined) {
        conversation.maxTokens = nextMaxTokens;
      }
      const maxTokensChanged =
        nextMaxTokens !== undefined && nextMaxTokens !== previousMaxTokens;
      if (maxTokensChanged || modelOrProviderChanged) {
        await conversation.save();
      }

      const { macros, tools } = this.collectMacrosAndTools({
        macros: args.macros,
        tools: args.tools,
        persona,
      });

      conversation.macros = macros;
      conversation.tools = tools;

      // Get the system prompt from the persona.
      const systemPromptTemplate = persona?.prompts?.["system"];

      // Only add the system prompt if the conversation doesn't already have one.
      // getNewConversation() may return a reused conversation that already carries one. The embedded
      // array no longer records messages, so asking it would answer "no" every time and every reuse
      // would append a second persona prompt — the store answers instead.
      const hasSystemMessage = await this.conversationHasSystemPrompt(
        conversation._id?.toString()
      );

      // Phase 3 step 3b: capture the history length *before* the system message(s)
      // are pushed below. This creation path persists with `conversation.save()`
      // rather than an inline `$push`, so it bypassed every `$push` mirror site;
      // the delta from this index is mirrored after the save, once Mongoose has
      // assigned each pushed subdocument its persisted `_id` (which the mirror
      // requires as the row key).
      const historyLengthBeforeSystemPush = conversation.history.length;

      if (systemPromptTemplate && !hasSystemMessage) {
        // The prompt content may already be fully compiled (e.g. from buildSystemPrompt()).
        // Interpolate for user/persona context using ONLY the classic <%= ... %> delimiter.
        // lodash enables the ES ${...} delimiter by default, which would try to compile the
        // literal ${...} workflow-syntax examples the prompt documents — `${...}` throws
        // "Unexpected token ')'" at compile time and `${env.VAR}` throws a ReferenceError at
        // runtime. Overriding `interpolate` with a fresh regex disables the ES delimiter and
        // leaves those literals intact. The try/catch below remains as a defensive fallback.
        // Personas loaded from YAML have their ${buildSystemPrompt()} directive
        // materialised by the PersonaLoaderService. Should a persona reach us from a
        // path that skipped the loader, resolve the directive here rather than
        // sending the literal token to the model.
        const systemPromptContent = resolvePromptDirectives(systemPromptTemplate.content || "", {
          persona: persona.persona,
          features: persona.features,
          tools: persona.tools || [],
          resources: persona.resources || [],
          userRoles: (this.context.user?.roles as string[]) || ["USER"],
          onWarning: (message: string) =>
            this.sessionLog("warn", `System prompt directive: ${message}`, {
              personaId: args.personaId,
            }, conversation._id?.toString(), args.personaId),
        });

        let promptText: string;
        try {
          promptText = this.context.utils.lodash.template(
            systemPromptContent,
            { interpolate: /<%=([\s\S]+?)%>/g }
          )({
            user: {
              _id: this.context?.user?._id?.toString() || "unknown_user",
              name:
                (this.context?.user?.firstName || "") + " " + (this.context?.user?.lastName || ""),
              email: this.context?.user?.email || "unknown_email",
              avatar: this.context?.user?.avatar || "unknown_avatar",
              createdAt: this.context?.user?.createdAt || new Date(0),
            },
            session_id: conversation._id?.toString() || "unknown_session",
            user_id: this.context?.user?._id?.toString() || "unknown_user",
            persona_id: persona?.id || "unknown_persona",
            partner_key: this.context?.partner?.key || "unknown_partner",
            partner_name: this.context?.partner?.name || "unknown_partner",
            persona: persona,
            macros: macros,
            tools: tools,
          });
        } catch {
          // Template compilation failed — content likely contains literal
          // template syntax from code examples. Use as-is.
          this.sessionLog("warn", "System prompt template interpolation failed, using raw content", {
            personaId: args.personaId,
            userId: this.context?.user?._id?.toString() || "unknown_user",
            systemPromptContent,
          }, conversation._id?.toString(), args.personaId);
          promptText = systemPromptContent;
        }

        conversation.history.push({
          id: new ObjectId(),
          role: "system",
          content: promptText,
          timestamp: new Date(),
          tool_results: [],
        });
      }

      // Load context from a previous session if requested (cross-agent context sharing)
      if (args.contextFromSessionId) {
        try {
          const contextSummary = await this.generateContextSummary(args.contextFromSessionId);
          if (contextSummary) {
            conversation.parentSessionId = args.contextFromSessionId;
            conversation.history.push({
              id: new ObjectId(),
              role: "system",
              content: contextSummary,
              timestamp: new Date(),
              tool_results: [],
            });
            this.sessionLog("info", "Loaded context from previous session", {
              parentSessionId: args.contextFromSessionId,
              newSessionId: conversation._id?.toString(),
            }, conversation._id?.toString(), args.personaId);
          }
        } catch (contextError) {
          this.sessionLog("warn", "Failed to load context from previous session, continuing without it", {
            contextFromSessionId: args.contextFromSessionId,
            error: contextError?.message || contextError,
          }, conversation._id?.toString(), args.personaId);
        }
      }

      // @ts-ignore
      await conversation.save();

      // Mirror the system message(s) pushed above (persona prompt, and optionally a
      // `contextFromSessionId` summary). Must run after the save: the mirror is
      // keyed on Mongo's persisted `_id`, which only exists once the document has
      // been written. Fail-open — `mirrorAppendedMessage` logs and swallows any
      // Postgres error so a chat session is never failed by the message store.
      if (conversation.history.length > historyLengthBeforeSystemPush) {
        const mirrorConversationId = conversation._id?.toString();
        for (
          let mirrorIndex = historyLengthBeforeSystemPush;
          mirrorIndex < conversation.history.length;
          mirrorIndex += 1
        ) {
          await this.mirrorAppendedMessage(
            mirrorConversationId,
            conversation.history[mirrorIndex]
          );
        }
      }

      // Validate the final conversation after all modifications
      this.validateConversationDocument(
        conversation,
        "startChatSession",
        "final_conversation"
      );

      this.sessionLog("info", "Successfully started chat session", {
        conversationId: conversation._id?.toString(),
        personaId: conversation.personaId,
        userId: conversation.user?.toString(),
        macrosCount: conversation.macros?.length || 0,
        toolsCount: conversation.tools?.length || 0,
        historyLength: conversation.history?.length || 0,
        tokenCount: conversation.tokenCount,
        maxTokens: conversation.maxTokens,
      }, conversation._id?.toString(), conversation.personaId);

      if (this.context?.telemetry) {
        this.context.telemetry.increment("reactor_chat_sessions_created_total", 1, {
          personaId: args.personaId,
        });
      }

      // Fix: StreamingMode is a type, not a value. Use the string literal instead.
      if (args.streamingMode === StreamingMode.SSE) {
        return this.createInitiateSSEResponse(conversation._id.toString(), conversation as unknown as ReactorConversationDocument);
      }

      (conversation as unknown as ReactorChatState).__typename = "ReactorChatState";

      return conversation as unknown as ReactorInitChatResponse;
    } catch (error) {
      this.sessionLog("error", "Error starting chat session", {
        error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
        personaId: args.personaId,
        userId: this.context.user?._id,
      }, undefined, args.personaId);
      
      return {
        __typename: "ReactorErrorResponse",
        code: ReactorErrorCode.INTERNAL_ERROR,
        message: "Error starting chat session",
        details: error,
        timestamp: new Date(),
        recoverable: false,
        suggestion: "Please try again later.",
      } as unknown as ReactorInitChatResponse;
    }
  }

  /**
   * Process multiple tool calls with proper orchestration
   * This method handles the execution of multiple tools in sequence or parallel
   */
  async processToolCalls(args: {
    toolCalls: any[];
    personaId: string;
    chatSessionId: string;
    executionMode?: "sequential" | "parallel";
    maxRetries?: number;
  }): Promise<any> {
    const {
      toolCalls,
      personaId,
      chatSessionId,
      executionMode = "sequential",
      maxRetries = 3,
    } = args;

    // Validate chatSessionId
    this.validateChatSessionId(chatSessionId, "processToolCalls");

    if (!toolCalls || toolCalls.length === 0) {
      return { results: [], errors: [] };
    }

    const results = [];
    const errors = [];

    // Get conversation once to validate it exists
    const conversation = await ReactorConversationModel.findOne({
      _id: chatSessionId,
      user: this.context.user,
    })
      .populate("user", "firstName lastName email avatar")
      .exec();

    if (!conversation) {
      throw new Error(
        `Chat session with id ${chatSessionId} not found or you do not have permission to access it.`
      );
    }

    try {
      if (executionMode === "parallel") {
        // Execute tools in parallel for better performance
        const toolPromises = toolCalls.map(async (toolCall, index) => {
          return this.executeSingleToolCall(
            toolCall,
            conversation,
            index,
            maxRetries
          );
        });

        const toolResults = await Promise.allSettled(toolPromises);

        toolResults.forEach((result, index) => {
          if (result.status === "fulfilled") {
            results.push(result.value);
          } else {
            errors.push({
              toolCall: toolCalls[index],
              error: result.reason,
              index,
            });
          }
        });
      } else {
        // Execute tools sequentially for dependency management
        for (let i = 0; i < toolCalls.length; i++) {
          try {
            const result = await this.executeSingleToolCall(
              toolCalls[i],
              conversation,
              i,
              maxRetries
            );
            results.push(result);
            // Note: executeSingleToolCall → executeMacro already pushes
            // the tool result to conversation history, so no additional
            // history push is needed here.
          } catch (error) {
            errors.push({
              toolCall: toolCalls[i],
              error: error.message,
              index: i,
            });

            // Add error entry to history — executeMacro only pushes on success,
            // so we need to record failures here. The error result closes the tool call: dropping
            // it left the assistant's `tool_calls` unanswered, which no later turn can recover
            // from. Mirrored from the pushed item for that reason.
            const toolFailedEntry = {
              id: new ObjectId(),
              role: "tool",
              content: `Tool ${toolCalls[i].function?.name} failed: ${error.message}`,
              timestamp: new Date(),
              tool_errors: [
                {
                  name: toolCalls[i].function?.name,
                  error: error.message,
                },
              ],
              tool_call_id: toolCalls[i].id,
            };

            const toolFailedUpdated = await ReactorConversationModel.findOneAndUpdate(
              { _id: chatSessionId },
              {
                $push: { history: toolFailedEntry },
                $set: { updated: new Date() },
              },
              { new: true }
            ).exec();

            await this.mirrorPersistedAppend(
              chatSessionId,
              toolFailedUpdated,
              toolFailedEntry
            );

            // Continue with next tool even if one fails
            this.sessionLog("warn",
              `Tool execution failed: ${toolCalls[i].function?.name}`,
              { error: error?.message },
              chatSessionId, personaId
            );
          }
        }
      }

      // Send consolidated results back to AI provider
      if (results.length > 0) {
        const consolidatedResults = this.consolidateToolResults(results);
        const response = await this.sendMessage({
          personaId,
          chatSessionId,
          message: consolidatedResults,
          role: "tool",
          tool_name: "consolidated_results",
          tool_args: { results, errors },
          tool_call_id: `consolidated_${Date.now()}`,
        });

        return {
          results,
          errors,
          consolidatedResponse: response,
        };
      }

      return { results, errors };
    } catch (error) {
      this.sessionLog("error", `Error processing tool calls: ${error.message}`, {
        error: error?.message,
      }, chatSessionId, personaId);
      throw error;
    }
  }

  /**
   * Execute a single tool call with retry logic
   */
  private async executeSingleToolCall(
    toolCall: any,
    conversation: any,
    index: number,
    maxRetries: number
  ): Promise<any> {
    let lastError;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const { function: func } = toolCall;
        if (!func || !func.name) {
          throw new Error("Invalid tool call: missing function name");
        }

        // Check if tool exists in conversation
        const toolDef = conversation.tools.find(
          (t: any) => t.function?.name === func.name
        );
        if (!toolDef) {
          throw new Error(`Tool ${func.name} not found in conversation`);
        }

        // Execute the tool
        const result = await this.executeMacro({
          macro: func.name,
          personaId: conversation.personaId,
          chatSessionId: conversation._id.toString(),
          args: func.arguments || {},
          calledBy: "assistant",
          callId: toolCall.id,
        });

        return {
          id: toolCall.id,
          name: func.name,
          result,
          index,
          attempt,
          timestamp: new Date(),
        };
      } catch (error) {
        lastError = error;
        this.sessionLog("warn",
          `Tool execution attempt ${attempt} failed: ${toolCall.function?.name}`,
          { error: error?.message },
          conversation._id?.toString(), conversation.personaId
        );

        if (attempt < maxRetries) {
          // Wait before retry with exponential backoff
          await new Promise((resolve) =>
            setTimeout(resolve, Math.pow(2, attempt) * 1000)
          );
        }
      }
    }

    throw new Error(
      `Tool ${toolCall.function?.name} failed after ${maxRetries} attempts: ${lastError?.message}`
    );
  }

  /**
   * Check if an AI response is actually an error response
   */
  private isErrorResponse(response: any): boolean {
    if (!response) return true;

    // Check if it's a ReactorErrorResponse
    if (response.__typename === "ReactorErrorResponse") {
      return true;
    }

    // Check if it's an error response from AI providers
    if (response.choices && response.choices.length > 0) {
      const choice = response.choices[0];
      const content = choice.message?.content || "";

      // Check for error indicators in content
      const errorIndicators = [
        "i'm experiencing some technical difficulties",
        "i'm unable to provide",
        "error occurred",
        "something went wrong",
        "please try again",
        "technical difficulties",
      ];

      return errorIndicators.some((indicator) =>
        content.toLowerCase().includes(indicator)
      );
    }

    return false;
  }

  /**
   * Determine if an error is retryable
   */
  /**
   * Classify a provider failure into a stable code.
   *
   * Exists because the error *message* is free text and varies by provider SDK —
   * it cannot be grouped or alerted on. The code is a small closed set, so failures
   * can be counted by kind rather than skimmed by eye.
   *
   * Deliberately conservative: an unrecognised error is `UNKNOWN` rather than being
   * forced into a category. A wrong classification is worse than an absent one,
   * because it makes the breakdown "confidently" mislead.
   */
  private classifyProviderError(error: any): string {
    if (!error) return "UNKNOWN";
    if (isProviderAccessError(error)) return "ACCESS_DENIED";

    const message = String(error.message ?? "").toLowerCase();
    const code = String(error.code ?? error.status ?? "").toLowerCase();
    const haystack = `${code} ${message}`;

    if (/rate.?limit|429|quota|resource.?exhausted/.test(haystack)) return "RATE_LIMIT";
    if (/timeout|etimedout|deadline/.test(haystack)) return "TIMEOUT";
    if (/unauthor|401|403|api.?key|permission|forbidden/.test(haystack)) return "AUTH";
    if (/not.?found|404|model.*(unavailable|not)/.test(haystack)) return "MODEL_UNAVAILABLE";
    if (/context.?(length|window)|too many tokens|max.?tokens/.test(haystack)) return "CONTEXT_EXCEEDED";
    if (/unavailable|503|502|504|overloaded|internal server error/.test(haystack)) return "PROVIDER_UNAVAILABLE";
    if (/content.?filter|safety|blocked|refus/.test(haystack)) return "CONTENT_BLOCKED";
    if (/network|econnrefused|econnreset|socket|enotfound|dns/.test(haystack)) return "NETWORK";
    if (/invalid.?request|400|malformed|schema/.test(haystack)) return "INVALID_REQUEST";

    return "UNKNOWN";
  }

  private isRetryableError(error: any): boolean {
    if (!error || isProviderReplayUnsafe(error)) return false;
    // Who may use a model does not change between attempts, and a provider's name in the
    // message could match one of the patterns below.
    if (isProviderAccessError(error)) return false;

    // Gather the FULL error surface: message + top-level code/errno, plus every
    // nested `cause`. Node/undici and the OpenAI SDK frequently wrap transport
    // failures so that the socket code (e.g. `ECONNRESET`) lives on
    // `error.cause.code`, NOT `error.code` — inspecting only the top level missed
    // exactly the transient network errors we want to retry.
    const messages: string[] = [];
    const codes: string[] = [];
    const seen = new Set<any>();
    let current: any = error;
    let depth = 0;
    while (current && depth < 5 && !seen.has(current)) {
      seen.add(current);
      if (current.message) messages.push(String(current.message));
      if (current.code !== undefined && current.code !== null) codes.push(String(current.code));
      if (current.errno !== undefined && current.errno !== null) codes.push(String(current.errno));
      current = current.cause;
      depth += 1;
    }

    const errorMessage = messages.join(" | ").toLowerCase();
    const errorCode = codes.join(" | ").toLowerCase();
    const haystack = `${errorMessage} | ${errorCode}`;

    // Retryable errors — provider/transport conditions worth another attempt.
    const retryablePatterns = [
      // --- transport / socket (transient network failures) ---
      "econnreset",
      "econnrefused",
      "econnaborted",
      "econnnotconnected",
      "epipe",
      "etimedout",
      "eai_again",
      "enotfound",
      "err_socket",
      "socket hang up",
      "stream interrupted",
      "connection reset",
      "network",
      "connection",
      "timeout",
      "temporary",
      // --- provider / service conditions ---
      "rate limit",
      "service unavailable",
      "internal server error",
      "bad gateway",
      "gateway timeout",
      "ai provider error",
      "retryable",
      "overloaded",
      "throttled",
      "throttling",
      // --- model-output anomalies a fresh turn often resolves ---
      "unexpected_tool_call",
      "malformed_function_call",
      "missing_content_field",
      "malformed_content",
      "empty_response",
      "other_finish_reason",
    ];

    return retryablePatterns.some((pattern) => haystack.includes(pattern));
  }

  /**
   * Consolidate multiple tool results into a single response
   */
  private consolidateToolResults(results: any[]): string {
    if (results.length === 1) {
      return results[0].result?.content || JSON.stringify(results[0].result);
    }

    const consolidated = results
      .map((result, index) => {
        const content = result.result?.content || JSON.stringify(result.result);
        return `Tool ${index + 1} (${result.name}): ${content}`;
      })
      .join("\n\n");

    return `Multiple tools executed successfully:\n\n${consolidated}`;
  }

  /**
   * Process large documents with chunking and summarization
   */
  async processLargeDocument(args: {
    content: string;
    personaId: string;
    chatSessionId: string;
    options?: {
      maxChunkSize?: number;
      overlapSize?: number;
      chunkBy?: "tokens" | "sentences";
      preserveStructure?: boolean;
      includeSummary?: boolean;
      summaryStrategy?: "individual" | "hierarchical" | "final";
    };
  }): Promise<{
    results: any[];
    summary: {
      totalChunks: number;
      processedChunks: number;
      failedChunks: number;
      totalTokens: number;
      originalSize: number;
      processingTime: number;
      finalSummary?: string;
    };
  }> {
    const { content, personaId, chatSessionId, options = {} } = args;

    // Validate chatSessionId
    this.validateChatSessionId(chatSessionId, "processLargeDocument");

    if (!this.chunkingService) {
      throw new Error("DocumentChunkingService not available");
    }

    // Monitor document size first
    const sizeInfo = this.chunkingService.monitorDocumentSize(content);
    if (sizeInfo.warnings.length > 0) {
      this.sessionLog("warn",
        "Large document detected",
        {
          warnings: sizeInfo.warnings,
          recommendations: sizeInfo.recommendations,
        }, chatSessionId, personaId
      );
    }

    // Process the document using the chunking service
    return await this.chunkingService.processLargeDocumentWithAI(
      content,
      this.sendMessage.bind(this),
      { personaId, _id: chatSessionId },
      options
    );
  }

  toString?(includeVersion?: boolean): string {
    return `ReactorConversationService${includeVersion ? "@1.0.0" : ""}`;
  }

  description?: string = "Service for managing reactor chat conversations";
  tags?: string[] = ["ai", "chat", "conversations"];
  nameSpace: string = "reactor";
  name: string = "Reactor Conversation Service";
  version: string = "1.0.0";

  /**
   * Validate chatSessionId parameter
   *
   * @param chatSessionId - The chat session ID to validate
   * @param operation - The operation name for error context
   * @throws {Error} When chatSessionId is invalid
   */
  private validateChatSessionId(
    chatSessionId: string | undefined,
    operation: string
  ): void {
    if (!chatSessionId || chatSessionId.trim() === "") {
      const errorResponse = this.createErrorResponse(
        ReactorErrorCode.MISSING_REQUIRED_FIELD,
        "Chat session ID is required",
        {
          operation,
          recoverable: false,
        }
      );
      throw new Error(errorResponse.message);
    }

    // Validate ObjectId format if it's not a new conversation
    if (chatSessionId !== "new" && !ObjectId.isValid(chatSessionId)) {
      const errorResponse = this.createErrorResponse(
        ReactorErrorCode.INVALID_FORMAT,
        "Invalid chat session ID format",
        {
          operation,
          conversationId: chatSessionId,
          recoverable: false,
          details: { providedValue: chatSessionId },
        }
      );
      throw new Error(errorResponse.message);
    }
  }
}
