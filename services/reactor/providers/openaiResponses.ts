/**
 * OpenAI's Responses API behind the chat completions shapes `OpenAIService` works with.
 *
 * The service builds a chat completions payload for every provider. For the models in
 * `usesResponsesApi` the payload is converted here just before it is sent, and the answer is
 * converted back, so transcript repair, retries, events and storage are shared by both APIs.
 * Pure functions: no client, database or logging.
 */

/** The `thinking_blocks` entry that holds what the next request needs of an earlier response. */
export const RESPONSE_ITEMS_BLOCK = 'openai_response_items';

/** Text of separate output messages is stored, and shown, as one text with this between them. */
const MESSAGE_SEPARATOR = '\n\n';
/** The API refuses a smaller `max_output_tokens`. */
const MIN_OUTPUT_TOKENS = 16;

type ReplayItem =
  | { type: 'reasoning'; id: string; encrypted_content: string; summary: any[] }
  /** `length` finds the message's part of the stored text. */
  | { type: 'message'; id: string; length: number; phase?: string }
  | { type: 'function_call'; id?: string; call_id: string };

/**
 * The output items of one response, in order. Text and arguments are not repeated: they are in
 * the stored message. The reasoning is encrypted by OpenAI and only usable with the same model.
 */
export interface ResponseItemsBlock {
  type: typeof RESPONSE_ITEMS_BLOCK;
  model: string;
  items: ReplayItem[];
}

export function responseItemsOf(thinkingBlocks: unknown): ResponseItemsBlock | undefined {
  if (!Array.isArray(thinkingBlocks)) return undefined;
  return thinkingBlocks.find((block) => block?.type === RESPONSE_ITEMS_BLOCK && Array.isArray(block.items));
}

// ── Request ────────────────────────────────────────────────────────────────

/** Chat completions fields without an equivalent in the Responses API. */
const UNSUPPORTED = [
  'stop', 'n', 'seed', 'logit_bias', 'logprobs', 'top_logprobs', 'presence_penalty', 'frequency_penalty',
  'functions', 'function_call', 'modalities', 'audio', 'prediction', 'web_search_options',
];

export interface ResponsesRequestOptions {
  /** Send back the reasoning of earlier turns. */
  replayReasoning: boolean;
  /** Ask for a summary of the reasoning. */
  summary: boolean;
}

function contentPart(part: any): any {
  if (typeof part === 'string') return { type: 'input_text', text: part };
  if (part?.type === 'text') return { ...part, type: 'input_text' };
  if (part?.type === 'image_url') {
    const { image_url, ...rest } = part;
    return { ...rest, type: 'input_image', image_url: image_url?.url, detail: image_url?.detail || 'auto' };
  }
  return part;
}

const inputContent = (content: any): any => (Array.isArray(content) ? content.map(contentPart) : content ?? '');

const plainText = (content: any): string =>
  Array.isArray(content) ? content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('') : `${content ?? ''}`;

const functionCall = (call: any) => ({
  type: 'function_call', call_id: call.id, name: call.function?.name, arguments: call.function?.arguments || '{}',
});

/**
 * An assistant turn as the items the model produced, or undefined when they no longer match the
 * stored message (it was edited, or another model wrote it). Reasoning is only accepted together
 * with the items that followed it, so it is all or nothing.
 */
function replayItems(block: ResponseItemsBlock, model: string, text: string, calls: any[]): any[] | undefined {
  if (block.model !== model) return undefined;
  const messages = block.items.filter((item) => item.type === 'message') as Array<Extract<ReplayItem, { type: 'message' }>>;
  const expected = messages.reduce((sum, item) => sum + item.length, 0) + Math.max(0, messages.length - 1) * MESSAGE_SEPARATOR.length;
  if (expected !== text.length) return undefined;
  const callIds = block.items.flatMap((item) => (item.type === 'function_call' ? [item.call_id] : []));
  if (callIds.length !== calls.length || callIds.some((id, i) => id !== calls[i].id)) return undefined;

  let offset = 0;
  let nextCall = 0;
  return block.items.map((item) => {
    if (item.type === 'reasoning') return { ...item };
    if (item.type === 'function_call') return { ...functionCall(calls[nextCall++]), ...(item.id ? { id: item.id } : {}) };
    const part = text.slice(offset, offset + item.length);
    offset += item.length + MESSAGE_SEPARATOR.length;
    return {
      type: 'message', role: 'assistant', id: item.id, status: 'completed',
      content: [{ type: 'output_text', text: part, annotations: [] as any[] }],
      ...(item.phase ? { phase: item.phase } : {}),
    };
  });
}

function assistantItems(message: any, model: string, replay: boolean): any[] {
  const text = plainText(message.content);
  const calls: any[] = message.tool_calls || [];
  const block: ResponseItemsBlock | undefined = message.response_items;
  const items = block && replay ? replayItems(block, model, text, calls) : undefined;
  if (items) return items;
  // Later models do worse when the phase of an earlier message is missing.
  const phase = block?.items.reduce<string | undefined>((last, item) => (item.type === 'message' ? item.phase : last), undefined);
  return [
    ...(text ? [{ role: 'assistant', content: text, ...(phase ? { phase } : {}) }] : []),
    ...calls.map(functionCall),
  ];
}

function toInput(messages: any[], model: string, replay: boolean): any[] {
  return messages.flatMap((message): any[] => {
    if (message.role === 'assistant') return assistantItems(message, model, replay);
    if (message.role === 'tool') {
      return [{ type: 'function_call_output', call_id: message.tool_call_id, output: inputContent(message.content) }];
    }
    return [{ role: message.role, content: inputContent(message.content) }];
  });
}

function toTextFormat(format: any): any {
  return format?.type === 'json_schema' ? { type: 'json_schema', ...format.json_schema } : format;
}

/** The effort a chat payload asks for, in either spelling. */
export function requestedEffort(chat: any): string | undefined {
  return chat?.reasoning?.effort ?? chat?.reasoning_effort ?? undefined;
}

/**
 * A chat completions payload as a Responses request. `dropped` names the settings of the payload
 * that the API or the model does not take.
 */
export function toResponsesRequest(
  chat: Record<string, any>,
  options: ResponsesRequestOptions,
): { request: Record<string, any>; dropped: string[] } {
  const {
    model, messages, tools, tool_choice, parallel_tool_calls, response_format, max_tokens, max_completion_tokens,
    reasoning, reasoning_effort, verbosity, temperature, top_p, stream, stream_options, text, ...other
  } = chat;
  const dropped: string[] = [];
  for (const key of UNSUPPORTED) {
    if (other[key] !== undefined) dropped.push(key);
    delete other[key];
  }

  const effort = requestedEffort(chat);
  // A reasoning model takes sampling settings only while it does not reason.
  const sampling = Object.entries({ temperature, top_p }).filter(([, value]) => value !== undefined);
  if (effort !== 'none') dropped.push(...sampling.map(([key]) => key));

  const { summary: askedSummary, ...reasoningRest } = reasoning ?? {};
  const summary = effort !== 'none' && options.summary ? askedSummary ?? 'auto' : undefined;
  const reasoningParam = { ...reasoningRest, ...(effort ? { effort } : {}), ...(summary ? { summary } : {}) };
  const maxTokens = max_completion_tokens ?? max_tokens;
  const textParam = {
    ...text,
    ...(response_format ? { format: toTextFormat(response_format) } : {}),
    ...(verbosity ? { verbosity } : {}),
  };

  return {
    dropped,
    request: {
      ...other,
      model,
      input: toInput(messages, model, options.replayReasoning),
      // Nothing is kept at OpenAI, so the reasoning comes back encrypted for the next request.
      store: false,
      include: ['reasoning.encrypted_content'],
      ...(tools?.length
        ? {
            // Left out, `strict` would be tried, and most of our schemas do not qualify.
            tools: tools.map((tool: any) => (tool.type === 'function' && tool.function
              ? { type: 'function', ...tool.function, parameters: tool.function.parameters ?? null, strict: tool.function.strict ?? false }
              : tool)),
            ...(parallel_tool_calls !== undefined ? { parallel_tool_calls } : {}),
            ...(tool_choice !== undefined
              ? { tool_choice: tool_choice?.function ? { type: 'function', name: tool_choice.function.name } : tool_choice }
              : {}),
          }
        : {}),
      ...(Object.keys(reasoningParam).length ? { reasoning: reasoningParam } : {}),
      ...(Object.keys(textParam).length ? { text: textParam } : {}),
      ...(maxTokens != null ? { max_output_tokens: Math.max(MIN_OUTPUT_TOKENS, maxTokens) } : {}),
      ...(effort === 'none' ? Object.fromEntries(sampling) : {}),
      ...(stream ? { stream: true } : {}),
    },
  };
}

// ── Refusals ───────────────────────────────────────────────────────────────

/** Replayed reasoning was refused: written with another key, or no longer with the items around it. */
export function isReasoningReplayRefusal(error: any): boolean {
  return Number(error?.status) === 400
    && (error?.code === 'invalid_encrypted_content' || /encrypted[ _]content|'reasoning'/i.test(`${error?.message ?? ''}`));
}

/** OpenAI gives reasoning summaries only to verified organizations. */
export function isSummaryRefusal(error: any): boolean {
  return [400, 403].includes(Number(error?.status))
    && (error?.param === 'reasoning.summary' || /reasoning summar/i.test(`${error?.message ?? ''}`));
}

// ── Response ───────────────────────────────────────────────────────────────

const messageText = (item: any): string =>
  (item?.content || []).map((part: any) => part?.text ?? part?.refusal ?? '').join('');

/** What to store of a response so that the next request can send its items back. */
function toResponseItems(output: any[], model: string): ResponseItemsBlock | undefined {
  const items: ReplayItem[] = [];
  for (const item of output) {
    if (item?.status === 'incomplete') return undefined;
    if (item?.type === 'reasoning') {
      if (!item.encrypted_content) return undefined;
      items.push({ type: 'reasoning', id: item.id, encrypted_content: item.encrypted_content, summary: item.summary || [] });
    } else if (item?.type === 'message') {
      if (item.content?.some((part: any) => part?.type === 'refusal')) return undefined;
      const { length } = messageText(item);
      if (length) items.push({ type: 'message', id: item.id, length, ...(item.phase ? { phase: item.phase } : {}) });
    } else if (item?.type === 'function_call') {
      items.push({ type: 'function_call', call_id: item.call_id, ...(item.id ? { id: item.id } : {}) });
    } else {
      return undefined;
    }
  }
  // Reasoning is refused without the item that followed it.
  if (items[items.length - 1]?.type === 'reasoning') return undefined;
  return items.some((item) => item.type === 'reasoning' || (item.type === 'message' && item.phase))
    ? { type: RESPONSE_ITEMS_BLOCK, model, items }
    : undefined;
}

/** A call that was cut off has broken arguments, so it must not be run. */
const isCall = (item: any): boolean => item?.type === 'function_call' && item.status !== 'incomplete';

const toToolCall = (item: any) => ({
  id: item.call_id, type: 'function' as const, function: { name: item.name, arguments: item.arguments || '' },
});

function toUsage(usage: any): any {
  if (!usage) return undefined;
  return {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
    prompt_tokens_details: usage.input_tokens_details,
    completion_tokens_details: usage.output_tokens_details,
  };
}

function finishReason(response: any, hasCalls: boolean): string {
  if (response?.status === 'incomplete') {
    return response.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length';
  }
  return hasCalls ? 'tool_calls' : 'stop';
}

function responseError(error: any, status?: string): Error {
  return Object.assign(new Error(error?.message || `The response ended with status ${status || 'failed'}`), {
    code: error?.code || 'RESPONSE_FAILED',
  });
}

const storedBlocks = (response: any, output: any[], model: string) => {
  const block = response?.status === 'incomplete' ? undefined : toResponseItems(output, model);
  return block ? [block] : undefined;
};

/** A finished response as a chat completion. `model` is the id that was asked for. */
export function toChatCompletion(response: any, model: string): any {
  if (response?.error || ['failed', 'cancelled'].includes(response?.status)) throw responseError(response.error, response.status);
  const output: any[] = response.output || [];
  const calls = output.filter(isCall).map(toToolCall);
  const content = output.filter((item) => item?.type === 'message').map(messageText).filter(Boolean).join(MESSAGE_SEPARATOR);
  const reasoning = output
    .flatMap((item) => (item?.type === 'reasoning' ? item.summary || [] : []))
    .map((part: any) => part?.text).filter(Boolean).join(MESSAGE_SEPARATOR);
  return {
    id: response.id,
    object: 'chat.completion',
    created: response.created_at,
    model: response.model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant', content: content || null, ...(calls.length ? { tool_calls: calls } : {}),
        thinking_blocks: storedBlocks(response, output, model),
      },
      finish_reason: finishReason(response, calls.length > 0),
    }],
    usage: toUsage(response.usage),
    reasoning: reasoning || undefined,
  };
}

async function* toChunks(stream: any, model: string): AsyncGenerator<any> {
  const output: any[] = [];
  let id: string | undefined;
  let answeredBy: string | undefined;
  let textItem: string | undefined;
  let hasReasoning = false;
  let calls = 0;
  const chunk = (delta: any, finish_reason: string | null = null) => ({
    id, model: answeredBy, choices: [{ index: 0, delta, finish_reason }],
  });

  for await (const event of stream) {
    switch (event?.type) {
      case 'response.created':
        id = event.response?.id;
        answeredBy = event.response?.model;
        yield { id, model: answeredBy, choices: [] };
        break;
      case 'response.output_text.delta':
      case 'response.refusal.delta': {
        if (!event.delta) break;
        const separate = textItem !== undefined && textItem !== event.item_id;
        textItem = event.item_id;
        yield chunk({ content: `${separate ? MESSAGE_SEPARATOR : ''}${event.delta}` });
        break;
      }
      case 'response.reasoning_summary_part.added':
        yield hasReasoning ? chunk({ reasoning: MESSAGE_SEPARATOR }) : { choices: [] };
        break;
      case 'response.reasoning_summary_text.delta':
        hasReasoning = true;
        yield chunk({ reasoning: event.delta });
        break;
      case 'response.output_item.done':
        // Only this event has the complete item: `added` can have partial encrypted content.
        output[event.output_index ?? output.length] = event.item;
        yield isCall(event.item) ? chunk({ tool_calls: [{ index: calls++, ...toToolCall(event.item) }] }) : { choices: [] };
        break;
      case 'response.completed':
      case 'response.incomplete': {
        const { response } = event;
        yield {
          ...chunk({}, finishReason(response, calls > 0)),
          usage: toUsage(response?.usage),
          thinking_blocks: storedBlocks(response, output.filter(Boolean), model),
        };
        return;
      }
      case 'response.failed':
        throw responseError(event.response?.error, event.response?.status);
      case 'error':
        throw responseError(event);
      default:
        // Nothing to show, but it proves that the provider is still working.
        yield { choices: [] };
    }
  }
  // An aborted request ends quietly, and whoever aborted it reports why.
  if (!stream?.controller?.signal?.aborted) throw new Error('The connection closed before the response was complete');
}

/**
 * The events of a streamed response as chat completion chunks. Every event gives a chunk, also
 * those with nothing to show, so that a watchdog on the chunks sees the provider working.
 */
export function toChatStream(stream: any, model: string): AsyncIterable<any> & { controller?: AbortController } {
  return { controller: stream?.controller, [Symbol.asyncIterator]: () => toChunks(stream, model) };
}
