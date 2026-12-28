import { createHash } from 'crypto';

/**
 * Prompt caching: whether a request is cached, and with which provider's syntax.
 *
 * A cache matches an identical prefix, in the order tools, system, messages. This module holds
 * the decisions and has no database or SDK imports; each provider service applies the result at
 * the end of its request builder, so every request path is covered once.
 */

export type PromptCachingMode = 'auto' | 'explicit' | 'implicit' | 'off';
export type PromptCachingTtl = '5m' | '1h';

/** The `promptCaching` block of a provider or model in the registry. Every field is optional. */
export interface PromptCachingSettings {
  /**
   * - `auto` (default): decided from the provider type and the model.
   * - `explicit`: send cache markers even where `auto` would not, for an endpoint or model id
   *   this module does not recognise but which is known to accept them.
   * - `implicit`: send no markers; the provider may still cache on its own.
   * - `off`: send nothing cache related.
   */
  mode?: PromptCachingMode;
  /**
   * Lifetime of the long-lived markers on Claude, where the default is `5m`. On Ollama, how long
   * the model stays loaded; left out, the Ollama server decides.
   */
  ttl?: PromptCachingTtl;
  /** Prompt sizes, in tokens, at which a long conversation gets a fixed marker. */
  anchors?: number[];
}

/**
 * How cache markers are written for one model.
 *
 * - `anthropic`: `cache_control` on content blocks.
 * - `bedrock-claude`: `cachePoint` blocks in system, messages and tools; TTL accepted.
 * - `bedrock-nova`: `cachePoint` in system. Tools are not allowed, a TTL is refused, and at most
 *   20K tokens are cached, so messages get no marker.
 * - `bedrock-system-tools`: `cachePoint` in system and tools only (Amazon Ergo).
 * - `openai-breakpoints`: `prompt_cache_key`, and `prompt_cache_breakpoint` on content parts
 *   (gpt-5.6 and later). The provider places the tail marker itself, and keeps an entry for at
 *   least 30 minutes; a shorter lifetime cannot be asked for.
 * - `openai-key`: `prompt_cache_key` only. Earlier OpenAI models cache on their own.
 * - `xai`: the `x-grok-conv-id` header, which keeps a conversation on the server that cached it.
 * - `ollama`: `keep_alive`. Ollama reuses the prompt of the loaded model while it stays loaded.
 * - `none`: nothing is sent. Gemini, DeepSeek and others still cache on their own.
 */
export type PromptCacheDialect =
  | 'anthropic'
  | 'bedrock-claude'
  | 'bedrock-nova'
  | 'bedrock-system-tools'
  | 'openai-breakpoints'
  | 'openai-key'
  | 'xai'
  | 'ollama'
  | 'none';

export interface ResolvedPromptCaching {
  dialect: PromptCacheDialect;
  ttl: PromptCachingTtl;
  /** Prompt sizes, in tokens, that get a fixed marker, smallest first. */
  anchors: number[];
  /** The lifetime was configured, rather than being the default. */
  ttlConfigured?: boolean;
  /** Identifies the endpoint and model when it refuses cache markers. */
  key: string;
}

/** Claude and Bedrock both refuse a request with more cache markers than this. */
export const MAX_CACHE_MARKERS = 4;

/** Models with at least this much context get fixed markers in a long conversation. */
export const LONG_CONTEXT_TOKENS = 500_000;
export const DEFAULT_ANCHORS: readonly number[] = [300_000, 600_000];
/** Compaction starts at 95% of the context, so a marker beyond that is never reached. */
const COMPACTION_POINT = 0.95;

/** The anchors for a model: the configured ones, or the defaults when its context is long. */
export function anchorsFor(contextLength?: number | null, configured?: number[]): number[] {
  const context = Number(contextLength) || 0;
  const wanted = configured?.length ? configured : context >= LONG_CONTEXT_TOKENS ? DEFAULT_ANCHORS : [];
  return wanted.filter((anchor) => !context || anchor < context * COMPACTION_POINT);
}

const MODES: readonly PromptCachingMode[] = ['auto', 'explicit', 'implicit', 'off'];
const TTLS: readonly PromptCachingTtl[] = ['5m', '1h'];

/**
 * Settings from YAML, the database or an API input, with anything invalid left out.
 * Returns undefined when nothing usable remains.
 */
export function normalizePromptCaching(value: unknown): PromptCachingSettings | undefined {
  // YAML 1.1 reads a bare `off` as false, so `promptCaching: off` and `mode: off` arrive as booleans.
  if (value === false || value === 'off') return { mode: 'off' };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const mode = raw.mode === false ? 'off' : raw.mode;
  const settings: PromptCachingSettings = {
    ...(MODES.includes(mode as PromptCachingMode) ? { mode: mode as PromptCachingMode } : {}),
    ...(TTLS.includes(raw.ttl as PromptCachingTtl) ? { ttl: raw.ttl as PromptCachingTtl } : {}),
  };
  if (Array.isArray(raw.anchors)) {
    const anchors = raw.anchors.map(Number).filter((n) => Number.isFinite(n) && n > 0).map(Math.floor);
    // An empty list is what a form sends for a field nobody filled in, so it means "not set".
    if (anchors.length > 0) settings.anchors = [...new Set(anchors)].sort((a, b) => a - b);
  }
  return Object.keys(settings).length > 0 ? settings : undefined;
}

/** `REACTOR_PROMPT_CACHING=off` turns caching off for the whole server. */
export function promptCachingDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return /^(off|false|0|no)$/i.test(`${env.REACTOR_PROMPT_CACHING ?? ''}`.trim());
}

/** gpt-5.6 and later take explicit breakpoints; earlier models refuse the field. */
function takesBreakpoints(modelId: string): boolean {
  const version = /(?:^|[^a-z])gpt-(\d+)(?:\.(\d+))?(?![\da-z])/i.exec(modelId);
  if (!version) return false;
  const major = Number(version[1]);
  return major > 5 || (major === 5 && Number(version[2] ?? 0) >= 6);
}

function dialectFor(type: string, declaredType: string, modelId: string, mode: PromptCachingMode): PromptCacheDialect {
  if (mode === 'off' || mode === 'implicit') return 'none';
  if (type === 'anthropic') return 'anthropic';
  if (type === 'bedrock') {
    if (/(^|\.)anthropic\./.test(modelId)) return 'bedrock-claude';
    if (/(^|\.)amazon\.nova-/.test(modelId)) return 'bedrock-nova';
    if (/(^|\.)amazon\.ergo-/.test(modelId)) return 'bedrock-system-tools';
    // Any other Bedrock model refuses a cachePoint. `explicit` covers a Claude model behind an
    // inference profile ARN, whose id does not name the model.
    return mode === 'explicit' ? 'bedrock-claude' : 'none';
  }
  if (type === 'ollama') return 'ollama';
  // xAI is served by the OpenAI-compatible service, where `type` is the provider's id. It is
  // recognised by either of its usual ids, or by the type its registry entry declares.
  if ([type, declaredType].some((name) => name === 'xai' || name === 'x-ai')) return 'xai';
  if (type === 'google') return 'none';
  // Everything else is served through the OpenAI-compatible service. Only OpenAI itself is known
  // to accept these fields; another endpoint may answer an unknown field with an error.
  if (type === 'openai' || mode === 'explicit') return takesBreakpoints(modelId) ? 'openai-breakpoints' : 'openai-key';
  return 'none';
}

export interface ResolvePromptCachingArgs {
  /**
   * The service that serves the provider: `anthropic`, `bedrock`, `google` or `ollama`. For the
   * OpenAI-compatible service, which serves every other provider, this is the provider's id.
   */
  type: string;
  /** The `providerType` of the registry entry. */
  providerType?: string | null;
  providerId: string;
  modelId?: string;
  provider?: PromptCachingSettings | null;
  model?: PromptCachingSettings | null;
  /** The model's context window, in tokens. */
  contextLength?: number | null;
  /** A call whose prompt is never sent again, so a cache write would never be read. */
  oneShot?: boolean;
  env?: Record<string, string | undefined>;
}

/** What to do for one request. A model's setting wins over its provider's, field by field. */
export function resolvePromptCaching(args: ResolvePromptCachingArgs): ResolvedPromptCaching {
  const settings = { ...normalizePromptCaching(args.provider), ...normalizePromptCaching(args.model) };
  const modelId = `${args.modelId ?? ''}`;
  const key = `${args.providerId}/${modelId}`.toLowerCase();
  const disabled = args.oneShot || promptCachingDisabled(args.env) || markersRefused(key);
  return {
    dialect: disabled ? 'none' : dialectFor(
      `${args.type}`.toLowerCase(), `${args.providerType ?? ''}`.toLowerCase(), modelId, settings.mode ?? 'auto',
    ),
    ttl: settings.ttl ?? '5m',
    ttlConfigured: settings.ttl !== undefined,
    anchors: anchorsFor(args.contextLength, settings.anchors),
    key,
  };
}

// ── Endpoints that refuse cache markers ────────────────────────────────────

const REFUSAL_MEMORY_MS = 60 * 60 * 1000;
const refusals = new Map<string, number>();

/** Remember that an endpoint refused cache markers, so the next requests are sent without them. */
export function rememberMarkerRefusal(key: string, now: number = Date.now()): void {
  refusals.set(key, now + REFUSAL_MEMORY_MS);
}

export function markersRefused(key: string, now: number = Date.now()): boolean {
  const until = refusals.get(key);
  if (until === undefined) return false;
  if (until > now) return true;
  refusals.delete(key);
  return false;
}

/** For tests. */
export function forgetMarkerRefusals(): void {
  refusals.clear();
}

/**
 * True when a request was refused because of its cache markers: a gateway that does not know the
 * field, or a model that does not support caching. Only client errors that name the feature.
 */
export function isMarkerRefusal(error: any): boolean {
  const status = Number(error?.status ?? error?.statusCode ?? error?.$metadata?.httpStatusCode);
  const refused =
    status === 400 || status === 403 || status === 422 ||
    /^(ValidationException|AccessDeniedException)$/.test(`${error?.name ?? ''}`);
  return refused && /cache_control|cache_?point|prompt[ _-]?cach/i.test(`${error?.message ?? ''}`);
}

// ── OpenAI-compatible requests ─────────────────────────────────────────────

/** The same opaque value for every request of a conversation. A hash, so that no id leaves. */
export function conversationCacheKey(conversationId: string): string {
  return `reactor-${createHash('sha256').update(conversationId).digest('hex').slice(0, 32)}`;
}

const BREAKPOINT = { mode: 'explicit' } as const;

/**
 * Marks one text part of a message, turning plain text into parts. A message whose part is not
 * text is returned unchanged.
 */
export function withBreakpoint(message: any, part: number): any {
  const content = typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : message?.content;
  if (!Array.isArray(content) || content[part]?.type !== 'text') return message;
  return {
    ...message,
    content: content.map((entry, i) => (i === part ? { ...entry, prompt_cache_breakpoint: BREAKPOINT } : entry)),
  };
}

/** A copy of an OpenAI request without any cache field. */
export function withoutCacheFields<T extends Record<string, any>>(request: T): T {
  const { prompt_cache_key, prompt_cache_options, ...rest } = request as any;
  if (Array.isArray(rest.messages)) {
    rest.messages = rest.messages.map((message: any) =>
      Array.isArray(message?.content) && message.content.some((part: any) => part?.prompt_cache_breakpoint)
        ? { ...message, content: message.content.map(({ prompt_cache_breakpoint, ...part }: any) => part) }
        : message);
  }
  return rest;
}

// ── Request parts ──────────────────────────────────────────────────────────

/**
 * Tools in a fixed order. They are the start of the prompt, and a browser that reconnects can
 * report the same tools in another order, which would invalidate the whole cache.
 */
export function sortByName<T>(items: T[], nameOf: (item: T) => string): T[] {
  return [...items].sort((a, b) => {
    const left = nameOf(a);
    const right = nameOf(b);
    // Not localeCompare: the order must not depend on the server's locale.
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

/** The `cache_control` value for Anthropic. The default TTL is left out. */
export function anthropicMarker(ttl: PromptCachingTtl): { type: 'ephemeral'; ttl?: '1h' } {
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
}

/** A Converse cache point. A TTL is only sent when it is not the default: some models refuse it. */
export function bedrockMarker(ttl: PromptCachingTtl): { cachePoint: { type: 'default'; ttl?: '1h' } } {
  return { cachePoint: ttl === '1h' ? { type: 'default', ttl: '1h' } : { type: 'default' } };
}
