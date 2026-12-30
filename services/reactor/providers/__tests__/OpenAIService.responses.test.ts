import { ObjectId } from 'mongodb';
import OpenAIService from '../OpenAIService';
import { RESPONSE_ITEMS_BLOCK } from '../openaiResponses';
import { extractUsage } from '../../usagePricing';
import { StreamingMode } from '../../types/streaming.types';
import { ToolApprovalMode } from '../../../../ai/openai/types/chat';

/**
 * The Responses API path, through the real SDK client: only `fetch` is replaced, so the
 * assertions are about the request that would leave the server. No network, no credentials.
 */

const requests: Array<{ url: string; body: any }> = [];
let answers: Array<() => Response> = [];
const events: any[] = [];
const warnings: any[] = [];
const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

beforeEach(() => {
  requests.length = events.length = warnings.length = 0;
  answers = [];
  process.env = { ...originalEnv };
  delete process.env.OPENAI_API_BASE_URL;
  delete process.env.REACTOR_PROVIDER_TIMEOUT_MS;
  globalThis.fetch = (async (url: any, init: any) => {
    requests.push({ url: String(url?.url ?? url), body: JSON.parse(init.body) });
    return (answers.length > 1 ? answers.shift()! : answers[0])();
  }) as any;
});
afterEach(() => { globalThis.fetch = originalFetch; process.env = { ...originalEnv }; });

const json = (body: any, status = 200) => () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const sse = (list: any[]) => () => new Response(
  list.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
);
const refusal = (message: string, extra: any = {}) => json({ error: { message, type: 'invalid_request_error', ...extra } }, 400);

const MODEL = 'gpt-5.6-sol';
const usage = {
  input_tokens: 1000, output_tokens: 50, total_tokens: 1050,
  input_tokens_details: { cached_tokens: 600, cache_write_tokens: 300 }, output_tokens_details: { reasoning_tokens: 40 },
};
const reasoningItem = { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Need a search.' }], encrypted_content: 'ENC1' };
const commentary = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text: 'Let me look.', annotations: [] as any[] }] };
const callItem = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search', arguments: '{"q":"a"}', status: 'completed' };
const answer = { ...commentary, id: 'msg_2', phase: 'final_answer', content: [{ type: 'output_text', text: 'Found it.', annotations: [] as any[] }] };
const response = (output: any[], extra: any = {}) => ({ id: 'resp_1', object: 'response', created_at: 1, model: `${MODEL}-2026-07-01`, status: 'completed', output, usage, ...extra });

const TOOL = { type: 'function', function: { name: 'search', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } } };

function createService(options: { modelId?: string; providerId?: string; history?: any[]; tools?: any[]; stream?: boolean; config?: any; approval?: ToolApprovalMode } = {}) {
  const persona: any = {
    id: 'p', name: 'p', providerId: options.providerId ?? 'openai', modelId: options.modelId ?? MODEL,
    config: { streamingPace: { targetIntervalMs: 1, minChunkSize: 1, flushTimeoutMs: 5 }, ...options.config },
  };
  const context: any = {
    log() {}, debug() {}, info() {}, error() {}, getService() {}, user: { _id: new ObjectId() },
    warn: (message: string, meta: any) => warnings.push({ message, meta }),
  };
  const service: any = new OpenAIService({ apiKey: 'test-key' } as any, context);
  service.macroService = { listMacrosForPersona: async (): Promise<any[]> => [] };
  service.streamingTransportManager = { sendEventToSession: async (_id: string, event: any) => { events.push(event); } };
  service.streamingMode = options.stream ? StreamingMode.SSE : StreamingMode.NONE;
  service.chatState = {
    id: 'session', personaId: 'p', modelId: persona.modelId, persona, tools: options.tools ?? [TOOL],
    history: options.history ?? [{ role: 'system', content: 'Be brief.' }],
    toolApprovalMode: options.approval ?? ToolApprovalMode.PROMPT,
  };
  return service;
}

/** What `chat()` does after `initialize()`. */
async function send(service: any, message: any = 'hello', providerConfig?: any) {
  await service.initializeClient(service.chatState.persona);
  const prompt = await service.createPrompt(message, providerConfig);
  return service.normalizeCompletion(await service.getAIResponse(prompt, 'm1'));
}
const level = (effort: string) => ({ resolvedThinking: { reasoning: effort === 'none' ? { effort } : { effort, summary: 'auto' } } });

describe('request', () => {
  beforeEach(() => { answers = [json(response([answer]))]; });

  test('level and tools go to /responses together, and nothing is stored at OpenAI', async () => {
    await send(createService(), 'hello', { ...level('high'), maxTokens: 900 });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://api.openai.com/v1/responses');
    expect(requests[0].body).toEqual({
      model: MODEL,
      input: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'hello' }],
      store: false,
      include: ['reasoning.encrypted_content'],
      tools: [{ type: 'function', name: 'search', description: 'Search', parameters: TOOL.function.parameters, strict: false }],
      parallel_tool_calls: true,
      tool_choice: 'auto',
      reasoning: { effort: 'high', summary: 'auto' },
      max_output_tokens: 900,
    });
  });

  test('without a level the model uses its own', async () => {
    await send(createService({ tools: [] }));
    expect(requests[0].body.reasoning).toEqual({ summary: 'auto' });
    expect(requests[0].body).not.toHaveProperty('tools');
  });

  test('a turn frozen before this change still holds reasoning_effort', async () => {
    await send(createService(), 'hello', { resolvedThinking: { reasoning_effort: 'low' } });
    expect(requests[0].body.reasoning).toEqual({ effort: 'low', summary: 'auto' });
    expect(requests[0].body).not.toHaveProperty('reasoning_effort');
  });

  test('sampling is sent only while the model does not reason; stop never is, and both are reported', async () => {
    const config = { temperature: 0.2, topP: 0.5, stopSequences: ['END'] };
    await send(createService(), 'hello', { ...config, ...level('none') });
    await send(createService(), 'hello', { ...config, ...level('low') });
    expect(requests[0].body).toMatchObject({ reasoning: { effort: 'none' }, temperature: 0.2, top_p: 0.5 });
    expect(requests[0].body.reasoning).not.toHaveProperty('summary');
    for (const field of ['temperature', 'top_p', 'stop']) expect(requests[1].body).not.toHaveProperty(field);
    expect(requests[0].body).not.toHaveProperty('stop');
    expect(warnings.map((w) => w.meta.dropped)).toEqual([['stop'], ['stop', 'temperature', 'top_p']]);
  });

  test('structured output, a named tool, images and a tiny limit', async () => {
    const schema = { type: 'object', properties: {}, additionalProperties: false };
    await send(createService(), 'hello', { structuredOutput: { schema, name: 'result' }, maxTokens: 5 });
    expect(requests[0].body.text).toEqual({ format: { type: 'json_schema', name: 'result', strict: true, schema } });
    expect(requests[0].body).not.toHaveProperty('tools');
    expect(requests[0].body.max_output_tokens).toBe(16);

    await send(createService(), [{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }], { toolChoice: { name: 'search' } });
    expect(requests[1].body.tool_choice).toEqual({ type: 'function', name: 'search' });
    expect(requests[1].body.input[1].content).toEqual([
      { type: 'input_text', text: 'see' }, { type: 'input_image', image_url: 'data:image/png;base64,AA', detail: 'auto' },
    ]);
  });

  test('cache key and breakpoints survive, but never on assistant text', async () => {
    const service = createService({ history: [
      { role: 'system', content: 'Be brief.' }, { role: 'user', content: 'u'.repeat(4000) }, { role: 'assistant', content: 'a'.repeat(4000) },
    ] });
    service.promptCaching = { dialect: 'openai-breakpoints', ttl: '5m', anchors: [1500], key: 'openai/x' };
    await send(service);
    const { body } = requests[0];
    expect(body.prompt_cache_key).toMatch(/^reactor-/);
    expect(body.input[0].content[0]).toEqual({ type: 'input_text', text: 'Be brief.', prompt_cache_breakpoint: { mode: 'explicit' } });
    expect(body.input[2]).toEqual({ role: 'assistant', content: 'a'.repeat(4000) });
  });
});

describe('which endpoint', () => {
  const chat = json({ id: 'c', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
  beforeEach(() => { answers = [chat]; });

  test.each([
    ['an older model', { modelId: 'gpt-4o' }],
    ['a gateway', { providerId: 'gateway', config: { apiBaseURL: 'https://gateway.example.com/v1' } }],
    ['Azure without version 1', { providerId: 'azure-openai', config: { apiBaseURL: 'https://res.openai.azure.com/openai' } }],
    ['copilot', { providerId: 'copilot' }],
  ])('%s stays on chat completions', async (_name, options) => {
    const service = createService({ ...options, history: [{ role: 'assistant', content: 'x', thinking_blocks: [{ type: RESPONSE_ITEMS_BLOCK, model: MODEL, items: [] }] }] });
    await send(service);
    expect(new URL(requests[0].url).pathname).toMatch(/\/chat\/completions$/);
    expect(requests[0].body.messages[0]).toEqual({ role: 'assistant', content: 'x' });
  });

  test('a level chosen for another endpoint is left out with a warning, not sent to be refused', async () => {
    await send(createService({ providerId: 'azure-openai', config: { apiBaseURL: 'https://res.openai.azure.com/openai' } }), 'hello', level('high'));
    expect(requests[0].body).not.toHaveProperty('reasoning');
    expect(requests[0].body).not.toHaveProperty('reasoning_effort');
    expect(warnings[0].message).toContain('thinking level was not sent');
  });

  test.each([['credentials'], ['environment']])('Azure version 1 from the %s: /responses, without api-version', async (from) => {
    answers = [json(response([answer]))];
    const url = 'https://res.openai.azure.com/openai/v1';
    if (from === 'environment') process.env.AZURE_OPENAI_ENDPOINT = url;
    await send(createService({ providerId: 'azure-openai', config: from === 'credentials' ? { apiBaseURL: url } : {} }));
    expect(requests[0].url).toBe(`${url}/responses`);
  });
});

describe('answer', () => {
  const output = [reasoningItem, commentary, callItem];
  const streamed = [
    { type: 'response.created', response: response([], { status: 'in_progress' }) },
    { type: 'response.output_item.added', output_index: 0, item: { ...reasoningItem, encrypted_content: 'PARTIAL' } },
    { type: 'response.reasoning_summary_part.added', output_index: 0, item_id: 'rs_1', summary_index: 0 },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, item_id: 'rs_1', summary_index: 0, delta: 'Need a ' },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, item_id: 'rs_1', summary_index: 0, delta: 'search.' },
    { type: 'response.output_item.done', output_index: 0, item: reasoningItem },
    { type: 'response.output_text.delta', output_index: 1, item_id: 'msg_1', delta: 'Let me ' },
    { type: 'response.output_text.delta', output_index: 1, item_id: 'msg_1', delta: 'look.' },
    { type: 'response.output_item.done', output_index: 1, item: commentary },
    { type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'fc_1', delta: '{"q":' },
    { type: 'response.output_item.done', output_index: 2, item: callItem },
    { type: 'response.completed', response: response(output) },
  ];
  const block = { type: RESPONSE_ITEMS_BLOCK, model: MODEL, items: [
    reasoningItem, { type: 'message', id: 'msg_1', length: 12, phase: 'commentary' }, { type: 'function_call', id: 'fc_1', call_id: 'call_1' },
  ] };

  test.each([[false], [true]])('text, reasoning, call, usage and items to store (streamed: %s)', async (stream) => {
    answers = [stream ? sse(streamed) : json(response(output))];
    const completion = await send(createService({ stream }));
    const { message, finish_reason } = completion.choices[0];
    expect(message).toMatchObject({ role: 'assistant', content: 'Let me look.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search', arguments: '{"q":"a"}' } }] });
    expect(finish_reason).toBe('tool_calls');
    expect(completion.reasoning).toBe('Need a search.');
    expect(message.thinking_blocks).toEqual([block]);
    expect(extractUsage(completion)).toMatchObject({ promptTokens: 1000, completionTokens: 50, totalTokens: 1050, cacheHitTokens: 600, cacheWriteTokens: 300 });
  });

  test('the client gets the same events as for chat completions', async () => {
    answers = [sse(streamed)];
    await send(createService({ stream: true }));
    expect(requests[0].body.stream).toBe(true);
    expect(requests[0].body).not.toHaveProperty('stream_options');
    const types = events.map((event) => event.type);
    for (const type of ['token', 'reasoning', 'tool_call', 'complete']) expect(types).toContain(type);
    expect(events.find((event) => event.type === 'complete').data).toMatchObject({ finishReason: 'tool_calls' });
  });

  test('parallel calls each arrive whole', async () => {
    const second = { ...callItem, id: 'fc_2', call_id: 'call_2', arguments: '{"q":"b"}' };
    answers = [sse([
      { type: 'response.output_item.done', output_index: 0, item: callItem }, { type: 'response.output_item.done', output_index: 1, item: second },
      { type: 'response.completed', response: response([callItem, second]) },
    ])];
    const completion = await send(createService({ stream: true }));
    expect(completion.choices[0].message.tool_calls.map((c: any) => [c.id, c.function.arguments])).toEqual([['call_1', '{"q":"a"}'], ['call_2', '{"q":"b"}']]);
    // Without reasoning or a phase there is nothing to send back.
    expect(completion.choices[0].message).not.toHaveProperty('thinking_blocks');
  });

  test.each([[false], [true]])('a cut-off answer ends with length, runs no broken call and stores no items (streamed: %s)', async (stream) => {
    const broken = { ...callItem, status: 'incomplete', arguments: '{"q":' };
    const cut = response([reasoningItem, broken], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } });
    answers = [stream
      ? sse([{ type: 'response.output_item.done', output_index: 0, item: reasoningItem }, { type: 'response.output_item.done', output_index: 1, item: broken }, { type: 'response.incomplete', response: cut }])
      : json(cut)];
    const { message, finish_reason } = (await send(createService({ stream }))).choices[0];
    expect(finish_reason).toBe('length');
    expect(message.tool_calls).toEqual([]);
    expect(message).not.toHaveProperty('thinking_blocks');
  });

  test('a failed response is an error, in both modes', async () => {
    const failed = response([], { status: 'failed', error: { code: 'server_error', message: 'The model broke' } });
    answers = [json(failed)];
    await expect(send(createService())).rejects.toThrow('The model broke');
    answers = [sse([{ type: 'response.failed', response: failed }])];
    await expect(send(createService({ stream: true }))).rejects.toThrow('The model broke');
    expect(events.map((event) => event.type)).toContain('error');
  });

  test('a stream that stops without a final event is not taken for a finished answer', async () => {
    answers = [sse(streamed.slice(0, 8))];
    await expect(send(createService({ stream: true }))).rejects.toThrow('closed before the response was complete');
  });

  describe('the next round', () => {
    const round = (assistant: any = {}) => [
      { role: 'user', content: 'find a' },
      { role: 'assistant', content: 'Let me look.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search', arguments: '{"q":"a"}' } }], thinking_blocks: [block], ...assistant },
      { role: 'tool', tool_call_id: 'call_1', content: 'result a' },
    ];
    const result = { type: 'function_call_output', call_id: 'call_1', output: 'result a' };
    const plain = [
      { role: 'user', content: 'find a' },
      { role: 'assistant', content: 'Let me look.', phase: 'commentary' },
      { type: 'function_call', call_id: 'call_1', name: 'search', arguments: '{"q":"a"}' },
      result,
    ];
    beforeEach(() => { answers = [json(response([answer]))]; });

    test('sends the items back in the order they came, with the reasoning', async () => {
      await send(createService({ history: round() }), '');
      expect(requests[0].body.input).toEqual([
        { role: 'user', content: 'find a' },
        reasoningItem,
        { type: 'message', role: 'assistant', id: 'msg_1', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text: 'Let me look.', annotations: [] }] },
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search', arguments: '{"q":"a"}' },
        result,
      ]);
    });

    test('two messages in one answer are stored as one text and sent back as two', async () => {
      answers = [json(response([commentary, reasoningItem, answer]))];
      const first = await send(createService());
      expect(first.choices[0].message.content).toBe('Let me look.\n\nFound it.');
      await send(createService({ history: [{ role: 'user', content: 'q' }, first.choices[0].message] }), 'more');
      const items = requests[1].body.input.slice(1, 4);
      expect(items.map((item: any) => item.type)).toEqual(['message', 'reasoning', 'message']);
      expect([items[0].content[0].text, items[2].content[0].text]).toEqual(['Let me look.', 'Found it.']);
    });

    test.each([
      ['the text was edited', { history: round({ content: 'Let me look again.' }) }, 'Let me look again.'],
      ['another model answers', { history: round(), modelId: 'gpt-6-luna' }, 'Let me look.'],
    ])('leaves the reasoning out when %s', async (_name, options, content) => {
      await send(createService(options), '');
      expect(requests[0].body.input).toEqual(plain.map((item: any) => (item.role === 'assistant' ? { ...item, content } : item)));
    });

    test('is sent once more without the reasoning when that is refused', async () => {
      answers = [refusal('The encrypted content could not be verified.', { code: 'invalid_encrypted_content' }), json(response([answer]))];
      const completion = await send(createService({ history: round() }), '');
      expect(requests).toHaveLength(2);
      expect(requests[1].body.input).toEqual(plain);
      expect(completion.choices[0].message.content).toBe('Found it.');
    });
  });

  test('an organization without access to summaries still gets its answer', async () => {
    answers = [refusal('Your organization must be verified to generate reasoning summaries.', { param: 'reasoning.summary' }), json(response([answer]))];
    const service = createService();
    await send(service, 'hello', level('low'));
    await service.getAIResponse(await service.createPrompt('again', level('low')));
    expect(requests.map((request) => request.body.reasoning)).toEqual([{ effort: 'low', summary: 'auto' }, { effort: 'low' }, { effort: 'low' }]);
  });

  test('any other refusal is not retried', async () => {
    answers = [refusal("Unsupported value: 'reasoning.effort' does not support 'max' with this model.")];
    await expect(send(createService(), 'hello', level('max'))).rejects.toThrow('does not support');
    expect(requests).toHaveLength(1);
  });
});

test('high levels get longer to think before the watchdog ends the turn', async () => {
  const service = createService();
  await service.initializeClient(service.chatState.persona);
  const timeout = (effort: string) => service.providerTimeoutMs({ reasoning: { effort } });
  expect(['low', 'medium', 'high', 'max'].map(timeout)).toEqual([180_000, 180_000, 600_000, 600_000]);
  process.env.REACTOR_PROVIDER_TIMEOUT_MS = '5000';
  expect(timeout('max')).toBe(5000);
});
