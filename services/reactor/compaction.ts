/**
 * Compaction rules that need neither the database nor a provider.
 *
 * `ReactorConversationService` decides when to compact and does the writes; this module decides
 * what a compacted transcript keeps, what the summary request contains, and how a summary
 * reaches the model. Each of those used to be inline, and each was wrong in a way a unit test
 * would have caught:
 *
 * - The keep set was "a contiguous suffix that fits, then drop leading non-user messages". In a
 *   long tool-using turn the suffix that fits holds no user message, so the second step dropped
 *   everything: one session lost its request, its in-flight tool calls and 441 messages, keeping
 *   1,071 tokens of a 650,000-token target, and every later request was rejected because the
 *   tool results that arrived afterwards had no call.
 * - The summary transcript was capped per message but not in total, and copied tool results
 *   verbatim, including image bytes read as text.
 * - Summaries are stored as `system` turns, which the Bedrock, Anthropic and Google services
 *   drop from the history because they send the system prompt as a request field. Those models
 *   never saw a summary.
 */

/** Every compaction summary starts with this, which is how a summary row is recognised. */
export const COMPACTION_SUMMARY_MARKER = "[Conversation Compaction Summary";

export function isCompactionSummary(message: any): boolean {
  return (
    message?.role === "system" &&
    typeof message.content === "string" &&
    message.content.startsWith(COMPACTION_SUMMARY_MARKER)
  );
}

/**
 * Appends the transcript's compaction summaries to a system prompt.
 *
 * For providers that send the system prompt as a request field and drop `system` turns from
 * the history (Bedrock Converse, Anthropic, Gemini). Providers that send system turns inline
 * already see the summary and must not call this, or they would see it twice.
 */
export function withCompactionSummaries(systemText: string | undefined | null, history: any[] | undefined | null): string {
  const summaries = (Array.isArray(history) ? history : [])
    .filter(isCompactionSummary)
    .map((message) => String(message.content).trim())
    .filter(Boolean);
  const base = `${systemText ?? ""}`.trimEnd();
  if (summaries.length === 0) return base;
  return [base, ...summaries].filter(Boolean).join("\n\n");
}

export interface HistoryReductionPlan<T> {
  /** Messages to keep, in transcript order. */
  keep: T[];
  /** Messages to archive, in transcript order. */
  archive: T[];
  /** Estimated tokens of `keep`. */
  keptTokens: number;
  /**
   * The messages that are always kept (the latest request and the newest step) do not fit
   * the budget on their own. The plan still keeps them: archiving the request or an
   * unanswered tool call leaves a transcript no provider accepts.
   */
  overBudget: boolean;
}

/**
 * Chooses which non-system messages a reduced transcript keeps within `budget` tokens.
 *
 * - The latest user message is always kept. It is the request the model is working on.
 * - The newest step is always kept. A step is an assistant message and the tool results after
 *   it, so a turn whose tool calls are still running is never archived under them.
 * - The current turn is kept in whole steps, newest first, while they fit. The first step that
 *   does not fit is archived with every older step of the turn, so a long tool-using turn
 *   keeps its request and its most recent work: `[request, step k, …, newest step]`.
 * - Only when the whole current turn fits are earlier turns kept, newest first, whole turns
 *   only, while they fit.
 *
 * So the kept transcript starts with a user message (when there is one), and a tool result is
 * never kept without the assistant message that called it.
 *
 * `messages` must hold no `system` turns and be in transcript order.
 */
export function planHistoryReduction<T extends { role?: string }>(
  messages: T[],
  budget: number,
  estimate: (message: T) => number,
): HistoryReductionPlan<T> {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) return { keep: [], archive: [], keptTokens: 0, overBudget: false };

  const cost = list.map((message) => Math.max(0, Number(estimate(message)) || 0));
  const span = (from: number, to: number) => {
    let total = 0;
    for (let i = from; i < to; i++) total += cost[i];
    return total;
  };

  let lastUser = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role === "user") {
      lastUser = i;
      break;
    }
  }

  // The current turn: the request, anything before its first assistant reply, then steps.
  let firstStep = lastUser + 1;
  while (firstStep < list.length && list[firstStep]?.role !== "assistant") firstStep++;
  const headFrom = lastUser >= 0 ? lastUser : firstStep;
  const steps: Array<[number, number]> = [];
  for (let i = firstStep; i < list.length; ) {
    let end = i + 1;
    while (end < list.length && list[end]?.role !== "assistant") end++;
    steps.push([i, end]);
    i = end;
  }

  const kept = new Array<boolean>(list.length).fill(false);
  for (let i = headFrom; i < firstStep; i++) kept[i] = true;
  let used = span(headFrom, firstStep);

  let turnCut = false;
  for (let s = steps.length - 1; s >= 0; s--) {
    const [from, to] = steps[s];
    const stepCost = span(from, to);
    if (s === steps.length - 1 || used + stepCost <= budget) {
      for (let i = from; i < to; i++) kept[i] = true;
      used += stepCost;
    } else {
      turnCut = true;
      break;
    }
  }

  if (!turnCut) {
    // Earlier turns, whole turns only. A turn starts at a user message; whatever precedes the
    // first user message counts as one turn of its own.
    const turns: Array<[number, number]> = [];
    let end = headFrom;
    for (let i = headFrom - 1; i >= 0; i--) {
      if (list[i]?.role === "user" || i === 0) {
        turns.push([i, end]);
        end = i;
      }
    }
    for (const [from, to] of turns) {
      const turnCost = span(from, to);
      if (used + turnCost > budget) break;
      for (let i = from; i < to; i++) kept[i] = true;
      used += turnCost;
    }
  }

  const keep: T[] = [];
  const archive: T[] = [];
  list.forEach((message, i) => (kept[i] ? keep : archive).push(message));
  return { keep, archive, keptTokens: used, overBudget: used > budget };
}

const DATA_URL = /data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/g;
const BASE64_RUN = /[A-Za-z0-9+/]{400,}={0,2}/g;
const CONTROL_ESCAPE = /\\u00(?:0[0-8bcef]|1[0-9a-f])/gi;

/**
 * Does this text look like binary data decoded as text?
 *
 * A PNG read as UTF-8 is mostly U+FFFD replacement characters and control characters, which a
 * JSON-serialised result carries as `\u00XX` escapes. Ordinary text has almost none of either.
 */
export function looksBinaryText(text: string): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  const sample = text.length > 20_000 ? text.slice(0, 20_000) : text;
  let suspicious = (sample.match(CONTROL_ESCAPE) || []).length;
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i);
    if (code === 0xfffd || (code < 32 && code !== 9 && code !== 10 && code !== 13)) suspicious++;
  }
  return suspicious >= 8 && suspicious / sample.length > 0.01;
}

/** Replaces binary, data URLs and long base64 runs in a string with a short note. */
export function scrubBinaryText(text: string): string {
  if (typeof text !== "string" || text.length === 0) return text;
  if (looksBinaryText(text)) return `[binary data omitted, ${text.length} characters]`;
  return text
    .replace(DATA_URL, (match) => `[embedded data omitted, ${match.length} characters]`)
    .replace(BASE64_RUN, (match) => `[encoded data omitted, ${match.length} characters]`);
}

/** `scrubBinaryText` applied to every string in a JSON-like value. */
export function scrubBinaryValue(value: any, depth = 0): any {
  if (typeof value === "string") return scrubBinaryText(value);
  if (value === null || typeof value !== "object" || depth > 20) return value;
  if (Array.isArray(value)) return value.map((entry) => scrubBinaryValue(entry, depth + 1));
  const out: Record<string, any> = {};
  for (const [key, entry] of Object.entries(value)) out[key] = scrubBinaryValue(entry, depth + 1);
  return out;
}

/**
 * Characters of transcript a summary request may carry for a model with `maxTokens` of
 * context: half the window at four characters a token, and never more than 100,000 tokens'
 * worth. The rest of the window holds the instructions and the summary itself.
 */
export function compactionTranscriptCharBudget(maxTokens: number | null | undefined): number {
  const window = Number(maxTokens) > 0 ? Number(maxTokens) : 128_000;
  return Math.max(20_000, Math.min(400_000, Math.floor(window * 0.5 * 4)));
}

type TranscriptCaps = { user: number; assistant: number; tool: number };
const DEFAULT_CAPS: TranscriptCaps = { user: 4_000, assistant: 3_000, tool: 1_500 };
const MIN_CAPS: TranscriptCaps = { user: 400, assistant: 200, tool: 120 };

function clip(text: string, cap: number): string {
  return text.length > cap ? `${text.slice(0, cap)}… [${text.length - cap} more characters]` : text;
}

/** Text of a message's content with images and binary data replaced by notes. */
function contentText(content: any): string {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") {
    const trimmed = content.trimStart();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.stringify(scrubBinaryValue(JSON.parse(content)));
      } catch {
        // Not JSON: scrub it as text.
      }
    }
    return scrubBinaryText(content);
  }
  if (Array.isArray(content)) {
    return content
      .map((part: any) => {
        if (typeof part === "string") return scrubBinaryText(part);
        if (part?.type === "text" || typeof part?.text === "string") return scrubBinaryText(String(part.text ?? ""));
        if (part?.type === "image_url" || part?.type === "image" || part?.image_url || part?.image) return "[image]";
        return `[${part?.type || "attachment"}]`;
      })
      .filter(Boolean)
      .join("\n");
  }
  return JSON.stringify(scrubBinaryValue(content));
}

function renderMessage(message: any, index: number, caps: TranscriptCaps): string {
  const role = String(message?.role || "unknown");
  if (role === "tool") {
    const name = message?.tool_name || message?.tool_results?.[0]?.name || "tool";
    const raw = message?.content ?? message?.tool_results?.[0]?.result ?? "";
    return `[${index}] TOOL RESULT (${name}): ${clip(contentText(raw), caps.tool)}`;
  }
  if (role === "assistant") {
    const calls = (message?.tool_calls || [])
      .map((call: any) => {
        const name = call?.function?.name || call?.name || "tool";
        const args = call?.function?.arguments ?? call?.arguments;
        const text = args === undefined ? "" : typeof args === "string" ? args : JSON.stringify(args);
        return text ? `${name}(${clip(scrubBinaryText(text), 200)})` : name;
      })
      .join(", ");
    const text = clip(contentText(message?.content), caps.assistant);
    return `[${index}] ASSISTANT${calls ? ` [called: ${calls}]` : ""}: ${text}`;
  }
  const cap = role === "user" ? caps.user : caps.assistant;
  return `[${index}] ${role.toUpperCase()}: ${clip(contentText(message?.content), cap)}`;
}

/**
 * The transcript a summary request carries: earlier summaries first, then the archived
 * messages, never longer than `maxChars`.
 *
 * Images and binary data become short notes. Tool results are capped hardest, user messages
 * least. If the messages still do not fit, every cap shrinks; past the minimum caps the middle
 * of the transcript is cut, because its start (the request) and end (the latest work) matter
 * most.
 */
export function buildCompactionTranscript(
  messages: any[],
  previousSummaries: string[],
  maxChars: number,
): string {
  const earlier = (previousSummaries || [])
    .map((summary) => String(summary || "").trim())
    .filter(Boolean)
    .map((summary) => `EARLIER SUMMARY:\n${summary}`);
  const render = (caps: TranscriptCaps) =>
    [...earlier, ...(messages || []).map((message, i) => renderMessage(message, i + 1, caps))].join("\n\n");

  let caps = { ...DEFAULT_CAPS };
  let text = render(caps);
  for (let attempt = 0; attempt < 4 && text.length > maxChars; attempt++) {
    const factor = (maxChars / text.length) * 0.9;
    caps = {
      user: Math.max(MIN_CAPS.user, Math.floor(caps.user * factor)),
      assistant: Math.max(MIN_CAPS.assistant, Math.floor(caps.assistant * factor)),
      tool: Math.max(MIN_CAPS.tool, Math.floor(caps.tool * factor)),
    };
    text = render(caps);
  }
  if (text.length <= maxChars) return text;

  const half = Math.floor((maxChars - 80) / 2);
  return `${text.slice(0, half)}\n\n[… ${text.length - 2 * half} characters of the middle of the transcript omitted …]\n\n${text.slice(-half)}`;
}
