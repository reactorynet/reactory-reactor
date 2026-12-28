import { createHash } from 'crypto';
import { MAX_CACHE_MARKERS, type PromptCachingTtl, type ResolvedPromptCaching } from './promptCache';

/**
 * Where the cache markers of a conversation go, and how they are remembered.
 *
 * Claude accepts four markers. One ends the shared system prompt. The others go on messages:
 *
 * - The tail, on the last message, moves with every request, so each request reads what the
 *   previous one wrote. Most of the saving comes from it.
 * - Anchors, at 300k and 600k tokens of a long conversation, stay where they are. When something
 *   near the end changes, the provider falls back to the last anchor instead of the start.
 * - The previous tail takes a slot no anchor needs. The provider looks back only 20 positions
 *   from a marker for an earlier entry, which a turn with many blocks can exceed.
 *
 * A pointer is a hash of everything up to a block. Finding that hash in the next request proves
 * that nothing before it changed, so a stale pointer is dropped rather than trusted.
 */

export interface CachePointer {
  /** Hash of the conversation up to and including the marked block. */
  hash: string;
  /** Where the block was when it was marked. For reading logs; the hash decides. */
  message: number;
  block: number;
}

export interface CacheAnchor extends CachePointer {
  /** The prompt size, in tokens, this anchor stands for. */
  threshold: number;
}

/** Stored on the conversation as `promptCache`. */
export interface PromptCacheState {
  /** Raised by every reset, so that a response still in flight cannot restore old pointers. */
  epoch: number;
  /** Provider and model the pointers belong to. */
  key?: string;
  anchors?: CacheAnchor[];
  tail?: CachePointer & { promptTokens: number };
  /** Measured tokens per estimated token. Kept through a reset. */
  ratio?: number;
  lastUsage?: { read: number; written: number; prompt: number; at: Date };
  lastReset?: { reason: string; at: Date };
}

export interface WireMessage { role?: string; content?: any }

export interface MarkerRules {
  /** Blocks that may not carry a marker: thinking, and text with nothing in it. */
  cacheable: (block: any) => boolean;
}

export interface PlannedMarker { message: number; block: number; ttl: PromptCachingTtl; kind: 'anchor' | 'previous' | 'tail' }

export interface MarkerPlan {
  markers: PlannedMarker[];
  anchors: CacheAnchor[];
  tail?: CachePointer;
  /** Estimated tokens of the whole prompt, before `ratio` is applied. */
  estimate: number;
  ratio: number;
}

/** An anchor taken from the previous tail may be this far past its threshold. */
const ANCHOR_SLACK = 1.25;
/** A picture or document is billed by its pages or pixels, not by the length of its data. */
const BINARY_TOKENS = 2_000;

export const blocksOf = (content: any): any[] =>
  Array.isArray(content) ? content : content ? [{ type: 'text', text: String(content) }] : [];

const digests = new WeakMap<object, { digest: string; tokens: number }>();

/** Digest and rough token count of a block. Remembered, because a tool loop resends its blocks. */
function measure(block: any): { digest: string; tokens: number } {
  const known = block && typeof block === 'object' ? digests.get(block) : undefined;
  if (known) return known;
  const hash = createHash('sha1');
  let characters = 0;
  let binaries = 0;
  const feed = (value: any, key?: string): void => {
    if (typeof value === 'string') {
      hash.update(`s${value.length}:`).update(value);
      if (key === 'data' && value.length > 1_000) binaries++;
      else characters += value.length;
    } else if (value instanceof Uint8Array) {
      hash.update(`b${value.length}:`).update(value);
      binaries++;
    } else if (Array.isArray(value)) {
      hash.update(`a${value.length}`);
      value.forEach((entry) => feed(entry));
    } else if (value && typeof value === 'object') {
      const keys = Object.keys(value).filter((name) => value[name] !== undefined);
      hash.update(`o${keys.length}`);
      for (const name of keys) {
        hash.update(`${name}=`);
        feed(value[name], name);
      }
    } else {
      hash.update(`${typeof value}${String(value)};`);
      characters += 4;
    }
  };
  feed(block);
  const measured = { digest: hash.digest('hex'), tokens: Math.ceil(characters / 4) + binaries * BINARY_TOKENS };
  if (block && typeof block === 'object') digests.set(block, measured);
  return measured;
}

interface Entry extends CachePointer { tokens: number; cacheable: boolean }

function entriesOf(messages: WireMessage[], headTokens: number, rules: MarkerRules): Entry[] {
  const entries: Entry[] = [];
  let hash = '';
  let tokens = headTokens;
  messages.forEach((message, m) => {
    blocksOf(message.content).forEach((block, b) => {
      const measured = measure(block);
      hash = createHash('sha1').update(`${hash}|${message.role}|${measured.digest}`).digest('hex');
      tokens += measured.tokens;
      entries.push({ hash, message: m, block: b, tokens, cacheable: rules.cacheable(block) });
    });
  });
  return entries;
}

/** Rough size of the tools and system prompt, which come before the messages. */
export const estimateTokens = (value: any): number => Math.ceil((JSON.stringify(value ?? '')?.length ?? 0) / 4);

const pointer = ({ hash, message, block }: Entry): CachePointer => ({ hash, message, block });

/**
 * Chooses the markers for one request.
 *
 * `headMarkers` is how many the request already carries, on its tools and system prompt or set by
 * the caller. The total never exceeds what the provider accepts.
 */
export function planMarkers(args: {
  messages: WireMessage[];
  headTokens: number;
  headMarkers: number;
  caching: Pick<ResolvedPromptCaching, 'ttl' | 'anchors' | 'key'>;
  state?: PromptCacheState | null;
  rules: MarkerRules;
}): MarkerPlan {
  const { messages, headTokens, headMarkers, caching, rules } = args;
  // Pointers for another provider or model say nothing about this one's cache or token counts.
  const state = args.state?.key === caching.key ? args.state : undefined;
  const entries = entriesOf(messages, headTokens, rules);
  const byHash = new Map(entries.map((entry) => [entry.hash, entry]));
  const estimate = entries.length ? entries[entries.length - 1].tokens : headTokens;

  let tail: Entry | undefined;
  for (let i = entries.length - 1; i >= 0 && !tail; i--) if (entries[i].cacheable) tail = entries[i];

  const previous = state?.tail ? byHash.get(state.tail.hash) : undefined;
  const measured = state?.tail?.promptTokens ?? 0;
  const ratio = previous && measured > 0 && previous.tokens > 0
    ? Math.min(4, Math.max(0.25, measured / previous.tokens))
    : state?.ratio ?? 1;

  const anchors: CacheAnchor[] = [];
  for (const threshold of caching.anchors) {
    const stored = state?.anchors?.find((anchor) => anchor.threshold === threshold);
    const kept = stored && byHash.get(stored.hash);
    if (kept) {
      anchors.push({ ...pointer(kept), threshold });
      continue;
    }
    if (estimate * ratio < threshold) continue;
    // The provider measured the previous request, and has an entry exactly where it ended.
    if (previous?.cacheable && measured >= threshold && measured <= threshold * ANCHOR_SLACK) {
      anchors.push({ ...pointer(previous), threshold });
      continue;
    }
    // Only just past it: the next request will know where, from the measured size of this one.
    if (previous && measured < threshold && estimate * ratio <= threshold * ANCHOR_SLACK) continue;
    // Far past it, as after a compaction: the last block that ends before the threshold.
    let chosen: Entry | undefined;
    for (const entry of entries) {
      if (entry.tokens * ratio > threshold) break;
      if (entry.cacheable) chosen = entry;
    }
    if (chosen) anchors.push({ ...pointer(chosen), threshold });
  }

  const order = new Map(entries.map((entry, i) => [entry.hash, i]));
  const at = (hash: string) => order.get(hash) ?? -1;
  let free = MAX_CACHE_MARKERS - headMarkers;
  const chosen = new Map<string, PlannedMarker>();
  const take = (entry: CachePointer | undefined, kind: PlannedMarker['kind'], ttl: PromptCachingTtl) => {
    if (!entry || free <= 0 || chosen.has(entry.hash)) return;
    chosen.set(entry.hash, { message: entry.message, block: entry.block, kind, ttl });
    free--;
  };
  take(tail, 'tail', '5m');
  // The furthest anchor saves the most, so it is the first to get a slot.
  for (const anchor of [...anchors].reverse()) take(anchor, 'anchor', caching.ttl);
  // Markers must go from long-lived to short-lived, and one before an anchor adds nothing.
  const lastAnchor = Math.max(-1, ...anchors.map((anchor) => at(anchor.hash)));
  if (previous?.cacheable && at(previous.hash) > lastAnchor) take(previous, 'previous', '5m');

  const markers = [...chosen.entries()].sort(([a], [b]) => at(a) - at(b)).map(([, marker]) => marker);
  return { markers, anchors, tail: tail && pointer(tail), estimate, ratio };
}

/** The state to keep once a request was answered. */
export function stateAfter(
  state: PromptCacheState | null | undefined,
  key: string,
  plan: MarkerPlan,
  usage: { promptTokens: number; read: number; written: number },
  now: Date = new Date(),
): PromptCacheState {
  return {
    epoch: state?.epoch ?? 0,
    key,
    anchors: plan.anchors,
    ...(plan.tail && usage.promptTokens > 0 ? { tail: { ...plan.tail, promptTokens: usage.promptTokens } } : {}),
    ratio: usage.promptTokens > 0 && plan.estimate > 0 ? usage.promptTokens / plan.estimate : plan.ratio,
    lastUsage: { read: usage.read, written: usage.written, prompt: usage.promptTokens, at: now },
    ...(state?.lastReset ? { lastReset: state.lastReset } : {}),
  };
}

/**
 * The write that stores `state`, unless a reset happened since it was loaded: the epoch in the
 * filter no longer matches then, and nothing is written. The caller adds the conversation and
 * its owner to the filter.
 */
export function savePromptCacheUpdate(state: PromptCacheState): { filter: any; update: any } {
  const { epoch, tail, ...rest } = state;
  return {
    // A conversation that never stored any state has no epoch, which null matches.
    filter: { 'promptCache.epoch': epoch > 0 ? epoch : { $in: [0, null] } },
    update: {
      $set: {
        'promptCache.epoch': epoch,
        ...Object.fromEntries(Object.entries(rest).map(([name, value]) => [`promptCache.${name}`, value])),
        ...(tail ? { 'promptCache.tail': tail } : {}),
      },
      ...(tail ? {} : { $unset: { 'promptCache.tail': 1 } }),
    },
  };
}

/**
 * Forgets the anchors and the tail, for when the transcript itself was cut. The marker on the
 * system prompt is not stored, so it is unaffected.
 */
export function resetPromptCacheUpdate(reason: string, now: Date = new Date()): any {
  return {
    $inc: { 'promptCache.epoch': 1 },
    $unset: { 'promptCache.anchors': 1, 'promptCache.tail': 1 },
    $set: { 'promptCache.lastReset': { reason, at: now } },
  };
}
