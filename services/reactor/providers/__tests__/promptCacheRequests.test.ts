import { ObjectId } from 'mongodb';
import AnthropicService from '../AnthropicService';
import AWSBedrockService from '../AWSBedrockService';
import OllamaAIService from '../OllamaAIService';
import OpenAIService from '../OpenAIService';
import { StreamingMode } from '../../types/streaming.types';
import { forgetMarkerRefusals, markersRefused, resolvePromptCaching } from '../../promptCache';
import { nextResponseLanguage } from '../../language/responseLanguage';

/** What reaches the wire: which part of a request is marked, and what a refusal does. */

const SUMMARY = '[Conversation Compaction Summary - 2026-12-14T15:14:46Z]\n\nThe user is debugging.';
const STARTED = new Date('2026-12-20T23:30:00Z');
const tool = (name: string) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } });
const persona: any = {
  id: 'p', modelId: 'm', tools: [tool('write'), tool('exec')], modelConfig: { maxTokens: 1000, enableThinking: false },
  prompts: { system: { role: 'system', content: 'You are helpful.' } },
};

const context = (): any => ({
  user: { _id: new ObjectId(), id: 'u', roles: ['USER'], fullName: () => 'A B', firstName: 'A', lastName: 'B' },
  utils: { lodash: require('lodash') },
  log: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(),
});

function prepare(svc: any, modelId: string, caching?: any): any {
  svc.modelId = modelId;
  svc.streamingMode = StreamingMode.NONE;
  svc.streamingTransportManager = { sendEventToSession: jest.fn(async () => undefined) };
  svc.macroService = { executeTool: jest.fn(async () => 'ok') };
  svc.chatState = { id: 'c1', persona, started: STARTED, history: [{ id: 's', role: 'system', content: SUMMARY }], tools: persona.tools };
  svc.responseLanguageState = nextResponseLanguage(undefined, {}, 'en');
  if (caching) svc.configurePromptCaching(resolvePromptCaching({ env: {}, providerId: 'test', modelId, ...caching }));
  return svc;
}
const anthropic = (caching: any = { type: 'anthropic' }) =>
  prepare(new AnthropicService({ apiKey: 'x' } as any, context()), 'claude-opus-4-8', caching);
const bedrock = (modelId = 'eu.anthropic.claude-opus-5', caching: any = { type: 'bedrock' }) =>
  prepare(new AWSBedrockService({} as any, context()), modelId, caching);

const userTurn = [{ role: 'user', content: 'hi' }];
const markerCount = (value: any) => (JSON.stringify(value).match(/"cache_control"|"cachePoint"/g) || []).length;

describe('prompt cache markers: Anthropic', () => {
  beforeEach(() => forgetMarkerRefusals());

  it('marks the shared part of the system prompt and keeps session text after it', () => {
    const { system, tools } = anthropic().buildRequestParams(userTurn, persona);
    expect(system).toHaveLength(2);
    expect(system[0]).toEqual({ type: 'text', text: 'You are helpful.', cache_control: { type: 'ephemeral' } });
    expect(system[1].cache_control).toBeUndefined();
    expect(system[1].text).toContain('This conversation started on 2026-12-20 (UTC).');
    expect(system[1].text).toContain('Respond in en.');
    expect(system[1].text).toContain('The user is debugging.');
    // Tools precede the system prompt, so its marker covers them.
    expect(markerCount(tools)).toBe(0);
  });

  it('does not change the marked prefix when a compaction or a language change happens', () => {
    const svc = anthropic();
    const before = svc.buildRequestParams(userTurn, persona);
    svc.chatState.history = [];
    svc.responseLanguageState = nextResponseLanguage(svc.responseLanguageState, { language: 'fr' });
    const after = svc.buildRequestParams(userTurn, persona);
    expect(after.system[0]).toEqual(before.system[0]);
    expect(after.tools).toEqual(before.tools);
    expect(after.system[1]).not.toEqual(before.system[1]);
  });

  it('sends tools in the same order whatever order the session lists them in', () => {
    const svc = anthropic();
    const names = () => svc.buildRequestParams(userTurn, persona).tools.map((t: any) => t.name);
    expect(names()).toEqual(['exec', 'write']);
    svc.chatState.tools = [...persona.tools].reverse();
    expect(names()).toEqual(['exec', 'write']);
  });

  it('uses the one-hour lifetime when configured', () => {
    const { system } = anthropic({ type: 'anthropic', model: { ttl: '1h' } }).buildRequestParams(userTurn, persona);
    expect(system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  });

  it('sends the same text without markers when caching is off', () => {
    const off = anthropic({ type: 'anthropic', model: { mode: 'off' } }).buildRequestParams(userTurn, persona);
    expect(typeof off.system).toBe('string');
    expect(markerCount(off)).toBe(0);
    const on = anthropic().buildRequestParams(userTurn, persona);
    const squash = (text: string) => text.replace(/\s+/g, ' ').trim();
    expect(squash(on.system.map((block: any) => block.text).join('\n'))).toBe(squash(off.system));
  });

  it('leaves a system prompt set through raw config alone', () => {
    const params = anthropic().buildRequestParams(userTurn, persona, { providerConfig: { raw: { system: 'mine' } } });
    expect(params.system).toBe('mine');
  });

  it('answers the turn without markers when the endpoint refuses them, and remembers', async () => {
    const svc = anthropic();
    const sent: any[] = [];
    svc.anthropic = { messages: { create: jest.fn(async (params: any) => {
      sent.push(params);
      if (markerCount(params) > 0) throw Object.assign(new Error('system.0.cache_control: Extra inputs are not permitted'), { status: 400 });
      return { content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 1 } };
    }) } };
    const completion = await svc.getAIResponse('hi', 'user');
    expect(completion.choices[0].message.content).toBe('hello');
    expect(sent.map(markerCount)).toEqual([2, 0]);
    expect(markersRefused('test/claude-opus-4-8')).toBe(true);
    expect(resolvePromptCaching({ type: 'anthropic', providerId: 'test', modelId: 'claude-opus-4-8', env: {} }).dialect).toBe('none');
  });

  it('does not retry an unrelated error', async () => {
    const svc = anthropic();
    svc.anthropic = { messages: { create: jest.fn(async () => { throw Object.assign(new Error('prompt is too long'), { status: 400 }); }) } };
    await expect(svc.getAIResponse('hi', 'user')).rejects.toThrow(/prompt is too long/);
    expect(svc.anthropic.messages.create).toHaveBeenCalledTimes(1);
  });

  it('recovers a conversation whose thinking was signed under an earlier system prompt', async () => {
    const svc = anthropic();
    const thinkingPersona = { ...persona, modelConfig: { maxTokens: 4000 } };
    svc.chatState.persona = thinkingPersona;
    svc.getThinkingSupport = () => ({ mode: 'adaptive' });
    svc.chatState.history = [
      { id: 'u1', role: 'user', content: 'What is your purpose?' },
      { id: 'a1', role: 'assistant', content: 'To help.', thinking_blocks: [{ type: 'thinking', thinking: 't', signature: 's' }] },
    ];
    const thinkingSent: number[] = [];
    svc.anthropic = { messages: { create: jest.fn(async (params: any) => {
      const count = (JSON.stringify(params.messages).match(/"signature"/g) || []).length;
      thinkingSent.push(count);
      if (count > 0) throw Object.assign(new Error('messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.'), { status: 400 });
      return { content: [{ type: 'text', text: 'Sure.' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 1 } };
    }) } };
    const completion = await svc.getAIResponse('Go on', 'user');
    expect(thinkingSent).toEqual([1, 0]);
    expect(completion.choices[0].message.content).toBe('Sure.');
  });

  it('reports one-hour writes separately', async () => {
    const svc = anthropic();
    svc.anthropic = { messages: { create: jest.fn(async () => ({
      content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn',
      usage: { input_tokens: 5, output_tokens: 1, cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 60, ephemeral_5m_input_tokens: 40 } },
    })) } };
    const { usage } = await svc.getAIResponse('hi', 'user');
    expect(usage).toMatchObject({ cacheWriteTokens: 100, cacheLongWriteTokens: 60 });
  });
});

describe('prompt cache markers on messages', () => {
  beforeEach(() => forgetMarkerRefusals());
  const long = { type: 'anthropic', contextLength: 1_000_000 };
  const answer = (usage: any, toolCall = false) => ({
    content: toolCall ? [{ type: 'tool_use', id: `t${Math.random()}`, name: 'exec', input: {} }] : [{ type: 'text', text: 'done' }],
    stop_reason: toolCall ? 'tool_use' : 'end_turn', usage: { output_tokens: 1, input_tokens: 0, ...usage },
  });
  const markedBlocks = (messages: any[], field: string) =>
    messages.flatMap((message: any, m: number) => (Array.isArray(message.content) ? message.content : [])
      .map((block: any, b: number) => (block[field] ? `${m}.${b}` : '')).filter(Boolean));

  it('Anthropic: the marker moves with each round of a tool loop, and earlier rounds stay as they were sent', async () => {
    const svc = anthropic(long);
    const sent: any[] = [];
    let round = 0;
    svc.anthropic = { messages: { create: jest.fn(async (params: any) => {
      sent.push(JSON.parse(JSON.stringify(params)));
      round++;
      return answer({ cache_read_input_tokens: round > 1 ? 1_000 * (round - 1) : 0, cache_creation_input_tokens: 1_000 }, round < 4);
    }) } };
    svc.chatState.history = [];
    await svc.getAIResponse('hi', 'user');

    expect(sent.map((params) => markedBlocks(params.messages, 'cache_control')))
      .toEqual([['0.0'], ['0.0', '2.0'], ['2.0', '4.0'], ['4.0', '6.0']]);
    for (const params of sent) expect(markerCount(params)).toBeLessThanOrEqual(4);
    const unmarked = (messages: any[]) => JSON.stringify(messages, (key, value) => (key === 'cache_control' ? undefined : value));
    for (let i = 1; i < sent.length; i++) {
      const same = sent[i].messages.slice(0, sent[i - 1].messages.length);
      const blocksOnly = (messages: any[]) => messages.map((m: any) => (typeof m.content === 'string' ? { ...m, content: [{ type: 'text', text: m.content }] } : m));
      expect(unmarked(blocksOnly(same))).toBe(unmarked(blocksOnly(sent[i - 1].messages)));
    }

    const state = svc.takePromptCacheState();
    expect(state).toMatchObject({ epoch: 0, key: 'test/claude-opus-4-8', lastUsage: { read: 3_000, written: 1_000, prompt: 4_000 } });
    expect(state.tail).toMatchObject({ message: 6, block: 0, promptTokens: 4_000 });
    // Once per turn.
    expect(svc.takePromptCacheState()).toBeUndefined();
  });

  it('Anthropic: a caller that sets its own markers still gets no more than four', () => {
    const svc = anthropic(long);
    const params = svc.buildRequestParams([{ role: 'user', content: 'hi' }], persona, { providerConfig: { raw: {
      cache_control: { type: 'ephemeral' },
      system: [1, 2, 3].map((n) => ({ type: 'text', text: `part ${n}`, cache_control: { type: 'ephemeral' } })),
    } } });
    expect(params.system).toHaveLength(3);
    expect(markerCount(params)).toBe(4);
    expect(markedBlocks(params.messages, 'cache_control')).toEqual([]);
  });

  it('Anthropic: streaming records its request too', async () => {
    const svc = anthropic(long);
    svc.streamingMode = StreamingMode.SSE;
    svc.chatState.history = [];
    async function* events() {
      yield { type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 500, output_tokens: 1 } } };
      yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
      yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } };
      yield { type: 'content_block_stop', index: 0 };
      yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } };
    }
    svc.anthropic = { messages: { create: jest.fn(async () => events()) } };
    await svc.getAIResponse('hi', 'user');
    expect(svc.takePromptCacheState()).toMatchObject({ tail: { promptTokens: 510 }, lastUsage: { written: 500 } });
  });

  it('keeps no state for a request that was sent without markers', async () => {
    const svc = anthropic({ type: 'anthropic', oneShot: true });
    svc.anthropic = { messages: { create: jest.fn(async () => answer({ input_tokens: 5 })) } };
    await svc.getAIResponse('hi', 'user');
    expect(svc.takePromptCacheState()).toBeUndefined();
  });

  it('Bedrock: a point follows the last block, and the loop keeps its own messages unmarked', async () => {
    const svc = bedrock('eu.anthropic.claude-opus-5', { type: 'bedrock', contextLength: 1_000_000 });
    svc.chatState.history = [];
    const sent: any[] = [];
    svc.bedrockClient = { send: jest.fn(async (command: any) => {
      sent.push(JSON.parse(JSON.stringify(command.input)));
      const more = sent.length < 3;
      return {
        output: { message: { role: 'assistant', content: more ? [{ toolUse: { toolUseId: `t${sent.length}`, name: 'exec', input: {} } }] : [{ text: 'done' }] } },
        stopReason: more ? 'tool_use' : 'end_turn', usage: { inputTokens: 0, cacheWriteInputTokens: 800, outputTokens: 1 },
      };
    }) };
    await svc.getAIResponse('hi', 'user');
    expect(sent.map((input) => markedBlocks(input.messages, 'cachePoint'))).toEqual([['0.1'], ['0.1', '2.1'], ['2.1', '4.1']]);
    for (const input of sent) expect(markerCount(input)).toBeLessThanOrEqual(4);
    expect(svc.takePromptCacheState()).toMatchObject({ key: 'test/eu.anthropic.claude-opus-5', tail: { message: 4, block: 0, promptTokens: 800 } });
  });

  it('Bedrock Nova: messages are not marked', () => {
    const input = bedrock('eu.amazon.nova-pro-v1:0').buildConverseInput([{ role: 'user', content: [{ text: 'hi' }] }], persona);
    expect(markerCount(input.messages)).toBe(0);
  });
});

describe('prompt cache points: Bedrock', () => {
  beforeEach(() => forgetMarkerRefusals());
  const turn = [{ role: 'user', content: [{ text: 'hi' }] }];
  const point = { cachePoint: { type: 'default' } };

  it('Claude: one point after the shared system text', () => {
    const input = bedrock().buildConverseInput(turn, persona);
    expect(input.system[0]).toEqual({ text: 'You are helpful.' });
    expect(input.system[1]).toEqual(point);
    expect(input.system[2].text).toContain('The user is debugging.');
    // One on the system prompt, one on the last message.
    expect(markerCount(input)).toBe(2);
    expect(input.toolConfig.tools.map((t: any) => t.toolSpec.name)).toEqual(['exec', 'write']);
  });

  it('Nova: a point in system only, and never a lifetime', () => {
    const input = bedrock('eu.amazon.nova-pro-v1:0', { type: 'bedrock', model: { ttl: '1h' } }).buildConverseInput(turn, persona);
    expect(input.system[1]).toEqual(point);
    expect(markerCount(input.toolConfig)).toBe(0);
  });

  it('Ergo: a point in system and one after the tools', () => {
    const input = bedrock('global.amazon.ergo-1.0').buildConverseInput(turn, persona);
    expect(input.system[1]).toEqual(point);
    expect(input.toolConfig.tools).toHaveLength(3);
    expect(input.toolConfig.tools[2]).toEqual(point);
  });

  it('other models: nothing, as Converse would refuse it', () => {
    const input = bedrock('global.openai.gpt-5.6-sol').buildConverseInput(turn, persona);
    expect(markerCount(input)).toBe(0);
    expect(input.system).toHaveLength(1);
  });

  it('marks the tools when there is no shared system text', () => {
    const bare = { ...persona, prompts: { system: { role: 'system', content: '' } } };
    const input = bedrock().buildConverseInput(turn, bare);
    expect(input.toolConfig.tools[2]).toEqual(point);
  });

  it('answers the turn without points when the model refuses them', async () => {
    const svc = bedrock();
    const counts: number[] = [];
    svc.bedrockClient = { send: jest.fn(async (command: any) => {
      counts.push(markerCount(command.input));
      if (counts.length === 1) throw Object.assign(new Error('your request did not allow prompt caching'), { name: 'AccessDeniedException' });
      return { output: { message: { role: 'assistant', content: [{ text: 'hello' }] } }, stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    }) };
    const completion = await svc.getAIResponse('hi', 'user');
    expect(counts).toEqual([2, 0]);
    expect(completion.choices[0].message.content).toBe('hello');
  });
});

describe('OpenAI-compatible requests', () => {
  beforeEach(() => forgetMarkerRefusals());
  const system = 'You are helpful.\n<reactory-response-language>\nRespond in en.\n</reactory-response-language>';
  const openai = (caching: any, modelId = 'gpt-5.6-sol') => {
    const svc = prepare(new OpenAIService({ apiKey: 'x' } as any, context()), modelId, caching);
    svc.modelSupportsFunctionCalling = async () => true;
    svc.chatState.modelId = modelId;
    svc.chatState.history = [{ id: 's', role: 'system', content: system }];
    return svc;
  };
  const breakpoints = (messages: any[]) => messages.flatMap((message: any, m: number) =>
    (Array.isArray(message.content) ? message.content : []).map((part: any, p: number) => (part.prompt_cache_breakpoint ? `${m}.${p}` : '')).filter(Boolean));

  it('gpt-5.6 and later: a key, and a breakpoint after the shared system text', async () => {
    const prompt = await openai({ type: 'openai' }).createPrompt('hi');
    expect(prompt.prompt_cache_key).toMatch(/^reactor-[0-9a-f]{32}$/);
    expect(prompt.prompt_cache_key).not.toContain('c1');
    expect(prompt.messages[0].content[0]).toEqual({ type: 'text', text: 'You are helpful.', prompt_cache_breakpoint: { mode: 'explicit' } });
    expect(prompt.messages[0].content[1].text).toContain('Respond in en.');
    expect(breakpoints(prompt.messages)).toEqual(['0.0']);
  });

  it('earlier models: only the key, the same for every request of a conversation', async () => {
    const svc = openai({ type: 'openai' }, 'gpt-5.4');
    const [one, two] = [await svc.createPrompt('hi'), await svc.createPrompt('again')];
    expect(one.prompt_cache_key).toBe(two.prompt_cache_key);
    expect(breakpoints(one.messages)).toEqual([]);
    expect(one.messages[0].content).toBe(system);
    svc.chatState.id = 'c2';
    expect((await svc.createPrompt('hi')).prompt_cache_key).not.toBe(one.prompt_cache_key);
  });

  it.each([['azure-openai'], ['some-gateway']])('%s: nothing it might refuse', async (type) => {
    const prompt = await openai({ type }).createPrompt('hi');
    expect(prompt).not.toHaveProperty('prompt_cache_key');
    expect(JSON.stringify(prompt)).not.toContain('prompt_cache');
  });

  it('a long conversation gets breakpoints at 300k and 600k, which then stay', async () => {
    const svc = openai({ type: 'openai', contextLength: 1_050_000 });
    // About 50k tokens each.
    const turn = (i: number) => [
      { id: `u${i}`, role: 'user', content: `${i}:`.padEnd(100_000, 'u') },
      { id: `a${i}`, role: 'assistant', content: `${i}:`.padEnd(100_000, 'a') },
    ];
    svc.chatState.history = [{ id: 's', role: 'system', content: system }, ...Array.from({ length: 14 }, (_, i) => turn(i)).flat()];
    svc.ai = { chat: { completions: { create: jest.fn(async () => ({
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 700_000, completion_tokens: 1, total_tokens: 700_001, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 700_000 } },
    })) } } };
    const prompt = await svc.createPrompt('next');
    const marks = breakpoints(prompt.messages);
    expect(marks).toHaveLength(3);
    expect(marks[0]).toBe('0.0');
    await svc.getAIResponse(prompt);
    const state = svc.takePromptCacheState();
    expect(state.anchors.map((anchor: any) => anchor.threshold)).toEqual([300_000, 600_000]);
    expect(state.lastUsage).toMatchObject({ prompt: 700_000, written: 700_000 });

    svc.chatState.history.push({ id: 'u', role: 'user', content: 'next' }, { id: 'a', role: 'assistant', content: 'ok' });
    expect(breakpoints((await svc.createPrompt('more')).messages)).toEqual(marks);
  });

  it('answers without cache fields when the endpoint refuses them', async () => {
    const svc = openai({ type: 'openai' });
    const sent: any[] = [];
    svc.ai = { chat: { completions: { create: jest.fn(async (request: any) => {
      sent.push(request);
      if (JSON.stringify(request).includes('prompt_cache')) {
        throw Object.assign(new Error('Unrecognized request argument supplied: prompt_cache_key'), { status: 400 });
      }
      return { choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] };
    }) } } };
    const response = await svc.getAIResponse(await svc.createPrompt('hi'));
    expect(response.choices[0].message.content).toBe('ok');
    expect(sent).toHaveLength(2);
    expect(sent[1].messages.map((m: any) => m.role)).toEqual(sent[0].messages.map((m: any) => m.role));
    expect(svc.takePromptCacheState()).toBeUndefined();
  });

  it.each([[{ type: 'azure-openai' }], [{ type: 'openai', provider: { mode: 'off' } }]])('keeps a cache field the caller set: %j', async (caching) => {
    const svc = openai(caching);
    svc.ai = { chat: { completions: { create: jest.fn(async () => ({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }] })) } } };
    await svc.getAIResponse(await svc.createPrompt('hi', { raw: { prompt_cache_key: 'mine' } }));
    expect(svc.ai.chat.completions.create.mock.calls[0][0].prompt_cache_key).toBe('mine');
  });

  it('sends no key or header without a conversation, rather than one that all of them share', async () => {
    for (const type of ['openai', 'xai']) {
      const svc = openai({ type });
      svc.chatState.id = undefined;
      svc.ai = { chat: { completions: { create: jest.fn(async () => ({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }] })) } } };
      await svc.getAIResponse(await svc.createPrompt('hi'));
      const [request, options] = svc.ai.chat.completions.create.mock.calls[0];
      expect(request).not.toHaveProperty('prompt_cache_key');
      expect(options).toBeUndefined();
    }
  });

  it('xAI: the conversation header, and no field in the body', async () => {
    const svc = openai({ type: 'xai' }, 'grok-4.5');
    svc.ai = { chat: { completions: { create: jest.fn(async () => ({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }] })) } } };
    const prompt = await svc.createPrompt('hi');
    expect(JSON.stringify(prompt)).not.toContain('prompt_cache');
    await svc.getAIResponse(prompt);
    const [, options] = svc.ai.chat.completions.create.mock.calls[0];
    expect(options.headers['x-grok-conv-id']).toMatch(/^reactor-[0-9a-f]{32}$/);
  });
});

describe('Ollama', () => {
  const ollama = async (settings?: any) => {
    const svc = prepare(new OllamaAIService({} as any, context()), 'qwen3.6', { type: 'ollama', provider: settings });
    svc.ai = { chat: jest.fn(async () => ({ message: { role: 'assistant', content: 'ok' } })) };
    await svc.handleNonStreamingRequest('qwen3.6', [{ role: 'user', content: 'hi' }], []);
    return svc.ai.chat.mock.calls[0][0];
  };

  it('keeps the model loaded as configured, and otherwise leaves it to the server', async () => {
    expect(await ollama()).not.toHaveProperty('keep_alive');
    expect(await ollama({ ttl: '1h' })).toHaveProperty('keep_alive', '1h');
    expect(await ollama({ ttl: '1h', mode: 'off' })).not.toHaveProperty('keep_alive');
  });
});

describe('requestModelId', () => {
  it('is the model the request names, even when the conversation stores another one', () => {
    const claude = anthropic();
    claude.chatState.modelId = 'stored-model';
    expect(claude.buildRequestParams(userTurn, persona).model).toBe(claude.requestModelId);
    const converse = bedrock();
    converse.chatState.modelId = 'stored-model';
    expect(converse.buildConverseInput([{ role: 'user', content: [{ text: 'hi' }] }], persona).modelId).toBe(converse.requestModelId);
  });

  it('is the stored model for OpenAI-compatible and Ollama requests, which send that one', async () => {
    const stored = (svc: any) => { svc.chatState.modelId = 'stored-model'; svc.chatState.history = []; return svc; };
    const openai = stored(prepare(new OpenAIService({ apiKey: 'x' } as any, context()), 'persona-model', { type: 'openai' }));
    openai.modelSupportsFunctionCalling = async () => false;
    expect(openai.requestModelId).toBe('stored-model');
    expect((await openai.createPrompt('hi')).model).toBe('stored-model');
    expect(stored(prepare(new OllamaAIService({} as any, context()), 'persona-model')).requestModelId).toBe('stored-model');
  });
});
