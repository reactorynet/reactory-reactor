import { ObjectId } from 'mongodb';
import AnthropicService from '../AnthropicService';
import ConversationService from '../../ReactorConversationService';
import { isProviderReplayUnsafe } from '../providerReplaySafety';

const unavailable = () => Object.assign(new Error('connection timeout'), { status: 503 });
const answer = () => ({ id: 'response', model: 'test-model', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: {} });
const tool = () => ({ ...answer(), stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'call', name: 'write', input: {} }] });
const clone = (v: any) => JSON.parse(JSON.stringify(v));

function fixture() {
  const svc: any = Object.create(AnthropicService.prototype);
  svc.modelId = 'test-model';
  svc.chatState = { id: 'session', history: [], persona: { id: 'persona', tools: [], modelConfig: {} } };
  svc.context = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  svc.getThinkingSupport = () => ({ mode: 'none' });
  svc.convertToolsToAnthropicFormat = () => [{ name: 'write', input_schema: { type: 'object' } }];
  svc.createSystemPrompt = () => ({ content: 'system' });
  svc.getBackoffDelay = () => 0;
  svc.anthropic = { messages: { create: jest.fn(async () => answer()) } };
  svc.executeToolCall = jest.fn(async () => ({ type: 'tool_result', tool_use_id: 'call', content: 'effect done' }));
  svc.persistChatState = jest.fn();
  svc.streamingTransportManager = { sendEventToSession: jest.fn(async () => undefined) };
  const args = { personaId: 'persona', chatSessionId: 'session', message: 'hello', persistState: false };
  return { svc, args, create: svc.anthropic.messages.create };
}

describe('Anthropic actual-method replay fence', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it.each(['user', 'tool'])('propagates completed tool effects through throw for %s turns', async role => {
    const { svc, args, create } = fixture();
    const cause = unavailable();
    create.mockResolvedValueOnce(tool()).mockRejectedValueOnce(cause);
    const onResponseStarted = jest.fn();
    const failure = await svc.chat({ ...args, role, onResponseStarted }).catch((error: any) => error);
    expect(svc.executeToolCall).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(2);
    expect(onResponseStarted).toHaveBeenCalledTimes(1);
    expect(onResponseStarted.mock.invocationCallOrder[0]).toBeLessThan(svc.executeToolCall.mock.invocationCallOrder[0]);
    expect(failure).toMatchObject({ replayUnsafe: true, cause });
    expect(ConversationService.prototype['isRetryableError'].call({}, failure)).toBe(false);
    expect(svc.isRetryableError(failure)).toBe(false);
  });

  it('does not replay a tool whose side effect committed before its promise rejected', async () => {
    const { svc, args, create } = fixture();
    create.mockResolvedValue(tool());
    const effect = jest.fn();
    svc.executeToolCall.mockImplementation(async () => { effect(); throw unavailable(); });
    const failure = await svc.chat(args).catch((error: any) => error);
    expect(effect).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(failure.replayUnsafe).toBe(true);
  });

  it('does not repeat ambiguous persistence after a successful response', async () => {
    const { svc, args, create } = fixture();
    svc.persistChatState.mockRejectedValue(unavailable());
    const failure = await svc.chat({ ...args, persistState: true }).catch((error: any) => error);
    expect(svc.persistChatState).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(svc.chatState.history.filter((h: any) => h.role === 'assistant')).toHaveLength(1);
    expect(failure.replayUnsafe).toBe(true);
  });

  it.each([undefined, new ObjectId().toHexString()])('retries transport failures with one stable input identity (%s)', async suppliedId => {
    const { svc, args, create } = fixture();
    const payloads: any[] = [], ids: string[] = [];
    create.mockImplementation(async (params: any) => {
      payloads.push(clone(params));
      ids.push(String(svc.chatState.history.find((h: any) => h.role === 'user').id));
      if (payloads.length === 1) throw unavailable();
      return answer();
    });
    const responseIds: string[] = [];
    const getResponse = svc.getAIResponse.bind(svc);
    svc.getAIResponse = (...params: any[]) => { responseIds.push(params[2]); return getResponse(...params); };
    const onResponseStarted = jest.fn();
    const result = svc.chat({ ...args, currentTurnMessageId: suppliedId, onResponseStarted });
    await jest.runAllTimersAsync();
    expect((await result).choices[0].message.content).toBe('ok');
    expect(create).toHaveBeenCalledTimes(2);
    for (const payload of payloads) {
      expect(payload.messages.filter((m: any) => m.role === 'user').flatMap((m: any) =>
        typeof m.content === 'string' ? [m.content] : m.content.filter((b: any) => b.type === 'text').map((b: any) => b.text)))
        .toEqual(['hello']);
    }
    expect(ids[0]).toBe(ids[1]);
    if (suppliedId) expect(ids[0]).toBe(suppliedId);
    expect(responseIds[0]).toBe(responseIds[1]);
    expect(svc.chatState.history.filter((h: any) => h.role === 'user')).toHaveLength(1);
    expect(onResponseStarted).toHaveBeenCalledTimes(1);
  });

  it('retains distinct identical-text turns rather than deduping by content', async () => {
    const { svc, args } = fixture();
    await svc.chat(args); await svc.chat(args);
    const users = svc.chatState.history.filter((h: any) => h.role === 'user');
    expect(users).toHaveLength(2);
    expect(String(users[0].id)).not.toBe(String(users[1].id));
  });

  it('does not replay a partially consumed stream after a transport failure', async () => {
    const { svc, args, create } = fixture();
    create.mockImplementation(async () => (async function* () {
      yield { type: 'message_start', message: { usage: {} } };
      throw unavailable();
    })());
    const onResponseStarted = jest.fn();
    const failure = await svc.chat({ ...args, streamingMode: 'SSE', onResponseStarted }).catch((error: any) => error);
    expect(create).toHaveBeenCalledTimes(1);
    expect(onResponseStarted).toHaveBeenCalledTimes(1);
    expect(failure.replayUnsafe).toBe(true);
  });

  it('fences completion events even when a stream yields no chunks', async () => {
    const { svc, args, create } = fixture();
    create.mockImplementation(async () => (async function* () {})());
    svc.streamingTransportManager.sendEventToSession.mockRejectedValue(unavailable());
    const failure = await svc.chat({ ...args, streamingMode: 'SSE' }).catch((error: any) => error);
    expect(create).toHaveBeenCalledTimes(1);
    expect(svc.streamingTransportManager.sendEventToSession).toHaveBeenCalledTimes(1);
    expect(failure.replayUnsafe).toBe(true);
  });

  it('permits a pre-response SSE transport retry using the same event message id', async () => {
    const { svc, args, create } = fixture();
    create.mockRejectedValueOnce(unavailable()).mockImplementation(async () => (async function* () {
      yield { type: 'message_start', message: { usage: {} } };
      yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} };
    })());
    const ids: string[] = [];
    const handle = svc.handleStreamingRequest.bind(svc);
    svc.handleStreamingRequest = (input: any) => { ids.push(input.messageId); return handle(input); };
    const result = svc.chat({ ...args, streamingMode: 'SSE' });
    await jest.runAllTimersAsync();
    await expect(result).resolves.toBeTruthy();
    expect(create).toHaveBeenCalledTimes(2);
    expect(ids[0]).toBe(ids[1]);
  });

  it('preserves unsafe errors under wrapping and handles cause cycles', () => {
    const cause: any = { replayUnsafe: true }; cause.cause = cause;
    const wrapped = { message: 'connection timeout', cause };
    expect(isProviderReplayUnsafe(wrapped)).toBe(true);
    expect(ConversationService.prototype['isRetryableError'].call({}, wrapped)).toBe(false);
    const safe: any = { message: 'connection timeout' }; safe.cause = safe;
    expect(isProviderReplayUnsafe(safe)).toBe(false);
    expect(ConversationService.prototype['isRetryableError'].call({}, safe)).toBe(true);
  });
});
