import { ObjectId } from 'mongodb';
import AnthropicService from '../AnthropicService';
import AWSBedrockService from '../AWSBedrockService';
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

describe('requestModelId', () => {
  it('is the model the request names, even when the conversation stores another one', () => {
    const claude = anthropic();
    claude.chatState.modelId = 'stored-model';
    expect(claude.buildRequestParams(userTurn, persona).model).toBe(claude.requestModelId);
    const converse = bedrock();
    converse.chatState.modelId = 'stored-model';
    expect(converse.buildConverseInput([{ role: 'user', content: [{ text: 'hi' }] }], persona).modelId).toBe(converse.requestModelId);
  });
});
