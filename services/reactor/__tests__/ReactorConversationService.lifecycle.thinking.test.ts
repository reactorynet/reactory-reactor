/** Actual service orchestration + actual adapter payload builder. All persistence,
 * credentials and SDK boundaries are in memory. Run with both OS and socket denial. */
jest.mock('../thinkingPreferences', () => ({ thinkingModel: async () => ({
  provider: { id: 'openai' }, model: { id: 'test-model' }, type: 'openai',
}) }));
import { ObjectId } from 'mongodb';
import Service from '../ReactorConversationService';
import Model from '../../../models/ReactorChatState';
import OpenAIService from '../providers/OpenAIService';
import AnthropicService from '../providers/AnthropicService';

const clone = (value: any) => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve!: (value?: any) => void; const promise = new Promise<any>(r => { resolve = r; }); return { promise, resolve }; };
const valueAt = (row: any, key: string) => key.split('.').reduce((v, k) => v?.[k], row);
const setAt = (row: any, key: string, value: any) => {
  const parts = key.split('.'); const tail = parts.pop()!;
  const parent = parts.reduce((v, k) => v[k] || (v[k] = {}), row); parent[tail] = value;
};
function matches(row: any, filter: any): boolean {
  if (!row) return false;
  return Object.entries(filter).every(([key, expected]: any) => {
    if (key === '$or') return expected.some((f: any) => matches(row, f));
    if (key === 'history') {
      if (expected.$not) return !row.history.some((r: any) => matches(r, expected.$not.$elemMatch));
      return row.history.some((r: any) => matches(r, expected.$elemMatch));
    }
    if (key === 'tool_calls.id') return row.tool_calls?.some((r: any) => r.id === expected);
    if (key === 'tool_results.id') return !(row.tool_results || []).some((r: any) => r.id === expected.$ne);
    const actual = valueAt(row, key);
    if (expected?.$regex) return new RegExp(expected.$regex).test(actual);
    return expected == null ? actual == null : String(actual) === String(expected?._id || expected);
  });
}
function query(work: () => any): any {
  const q: any = { exec: async () => work() };
  for (const method of ['lean', 'populate', 'select']) q[method] = () => q;
  q.then = (ok: any, fail: any) => q.exec().then(ok, fail);
  return q;
}

describe('actual lifecycle P1 regression probes', () => {
  let row: any, svc: any, store: any, storeRows: any[], wire: any[], provider: any;
  let ready: { id: string | null; session: any; transport: boolean };
  let updates: any[], creations: number;
  const user = new ObjectId().toHexString();
  const args = { personaId: 'test-persona', message: 'hello' };
  const snapshot = () => ({ version: 1, turnId: 'turn-A', providerId: 'openai', modelId: 'test-model', type: 'openai', effective: { source: 'provider', sources: {} }, toolCallIds: ['call-A'] });
  const seed = (withStore = false, placeholder = false) => {
    row = { _id: new ObjectId().toHexString(), user, clientKey: 'tenant-A', personaId: args.personaId,
      providerId: 'openai', modelId: 'test-model', history: [], activeThinking: snapshot(),
      toolApprovalMode: 'prompt', tools: [{ runat: 'client', type: 'function', function: { name: 'chart' } }], macros: [] };
    const history = [{ id: 'assistant-A', role: 'assistant', content: '', timestamp: new Date().toISOString(), tool_calls: [{ id: 'call-A', function: { name: 'chart', arguments: '{}' } }] }];
    if (placeholder) history.push({ id: 'placeholder', role: 'tool', content: '[Client-side tool "chart" forwarded]', tool_call_id: 'call-A', tool_results: [] } as any);
    if (withStore) storeRows = history; else row.history = history;
    svc.getMessageStore = () => withStore ? store : null;
    return row._id;
  };
  const report = (extra: any = {}) => svc.completeClientToolCalls({ chatSessionId: row._id, personaId: args.personaId,
    results: [{ toolCallId: 'call-A', toolName: 'chart', result: 'done' }], continueProcessing: false, ...extra });
  const apply = (filter: any, update: any) => {
    updates.push({ filter: clone(filter), update: clone(update) });
    if (!matches(row, filter)) return null;
    const positionalTarget = filter.history?.$elemMatch
      ? row.history.find((r: any) => matches(r, filter.history.$elemMatch)) : undefined;
    for (const [key, value] of Object.entries(update.$set || {})) {
      if (key.startsWith('history.$.')) {
        setAt(positionalTarget, key.slice(10), value);
      } else setAt(row, key, value);
    }
    for (const key of Object.keys(update.$unset || {})) setAt(row, key, undefined);
    for (const [key, value] of Object.entries(update.$push || {})) {
      if (key === 'history') row.history.push(value);
      else if (key === 'history.$.tool_results') {
        const target = row.history.find((r: any) => matches(r, filter.history.$elemMatch));
        (target.tool_results ||= []).push(value);
      }
    }
    return clone(row);
  };
  beforeEach(() => {
    row = null; storeRows = []; wire = []; updates = []; creations = 0;
    ready = { id: 'sse', session: {}, transport: true };
    jest.spyOn(Model, 'findOne').mockImplementation(((filter: any) => query(() => matches(row, filter) ? clone(row) : null)) as any);
    jest.spyOn(Model, 'findById').mockImplementation(((id: any) => query(() => matches(row, { _id: id }) ? clone(row) : null)) as any);
    jest.spyOn(Model, 'updateOne').mockImplementation(((filter: any, update: any) => query(() => ({ matchedCount: apply(filter, update) ? 1 : 0 }))) as any);
    jest.spyOn(Model, 'findOneAndUpdate').mockImplementation(((filter: any, update: any) => query(() => apply(filter, update))) as any);
    jest.spyOn(Model, 'findByIdAndUpdate').mockImplementation(((id: any, update: any) => query(() => apply({ _id: id }, update))) as any);
    jest.spyOn(Model.prototype, 'save').mockImplementation(async function(this: any) { creations++; row = clone(this.toObject()); return this; });
    svc = Object.create(Service.prototype);
    svc.context = { user: { _id: user }, partner: { key: 'tenant-A' }, getService: () => ({ getPersona: async () => ({
      id: args.personaId, name: 'Test', providerId: 'openai', modelId: 'test-model', tools: [], macros: [],
    }) }) };
    for (const name of ['sessionLog', 'validateChatSessionId', 'validateConversationDocument', 'cancelGraphingSchedule',
      'generateConversationTitle', 'updateConversationTokenCount', 'mirrorToolCallStatus']) svc[name] = jest.fn();
    svc.beginTurnInterruptEpoch = jest.fn(() => 1);
    svc.enforceUsageBudget = async () => null;
    svc.resolveConversationProvider = async () => 'openai';
    svc.resolveRoutedPersona = async (_p: any, persona: any) => persona;
    svc.resolveConversationBudget = async () => ({ maxTokens: 100000 });
    svc.updateTokenCountAndCheckLimits = async () => ({ percentageUsed: 0 });
    svc.attachStructuredContent = (r: any) => r;
    svc.processAIResponse = jest.fn(async (r: any) => r);
    svc.isRetryableError = () => true;
    svc.createErrorResponse = (code: any, message: any) => ({ code, message });
    svc.createInitiateSSEResponse = (id: any) => ({ __typename: 'ReactorInitiateSSE', sessionId: id });
    svc.streamingSessionManager = { getSessionId: jest.fn(() => ready.id), getSession: jest.fn(async () => ready.session) };
    svc.streamingTransportManager = { hasTransport: jest.fn(() => ready.transport), sendEventToSession: jest.fn() };
    svc.providerService = { assertModelAccess: jest.fn(), getAdapter: async () => ({ adaptResponse: (r: any) => r }),
      resolveProviderCredentials: async () => ({}), resolveServiceType: async () => 'openai' };
    svc.mirrorPersistedAppend = jest.fn(async (_id: any, _doc: any, entry: any) => { if (svc.getMessageStore()) storeRows.push(clone(entry)); });
    svc.getMessageStore = () => null;
    svc.updateToolCallStatus = jest.fn();
    store = {
      getActiveMessages: jest.fn(async () => clone(storeRows)), toMessages: (r: any) => r,
      appendMessage: jest.fn(async (_id: any, entry: any) => { storeRows.push(clone(entry)); return { seq: storeRows.length, id: String(entry._id) }; }),
      replaceToolMessageByToolCallId: jest.fn(async (_id: any, callId: string, patch: any) => {
        const target = storeRows.find(r => r.role === 'tool' && r.tool_call_id === callId);
        if (!target) return 0;
        Object.assign(target, { content: patch.content, tool_results: patch.toolResults }); return 1;
      }),
      appendToolResultToOwningMessage: jest.fn(async (_id: any, _callId: any, entry: any) => { (storeRows[0].tool_results ||= []).push(entry); }),
    };
    provider = Object.create(OpenAIService.prototype);
    provider.initialize = jest.fn(async () => {
      // Store-backed load uses mongo_id, not the provisional id. Exercise that
      // distinction even when the fixture writes embedded Mongo history.
      provider.chatState = { ...clone(row), id: row._id, history: clone(row.history).map((entry: any) => ({ ...entry, id: entry._id || entry.id })) };
    });
    provider.getToolsDefinitions = async () => [];
    provider.modelSupportsFunctionCalling = async () => false;
    provider.closeToolCallGaps = (messages: any) => messages;
    provider.chat = jest.fn(async (params: any) => { wire.push(await provider.createPrompt(params.message, params.providerConfig)); return { content: 'ok' }; });
    svc.openaiService = provider;
  });
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

  it.each([false, true])('serializes identical parallel reports and atomically dedupes (store=%s)', async withStore => {
    seed(withStore, true);
    const barrier = deferred(); const entered = deferred();
    const original = svc.persistClientToolResultRow.bind(svc);
    svc.persistClientToolResultRow = jest.fn(async (input: any) => { entered.resolve(); await barrier.promise; return original(input); });
    const first = report(); await entered.promise;
    const second = report();
    expect(row.thinkingTurnLock?.token).toBeDefined();
    barrier.resolve();
    const responses = await Promise.all([first, second]);
    expect(responses[1].code).toBe('CLIENT_TOOL_RESULT_REJECTED');
    expect(svc.persistClientToolResultRow).toHaveBeenCalledTimes(1);
    const transcript = withStore ? storeRows : row.history;
    expect(transcript.filter((r: any) => r.role === 'tool')).toHaveLength(1);
    expect(transcript[0].tool_results).toHaveLength(1);
    expect(row.thinkingTurnLock).toBeUndefined();
    const resultWrites = updates.filter(x => x.update.$push?.['history.$.tool_results'] || x.update.$set?.['history.$.content']);
    for (const write of resultWrites) {
      expect(write.filter.user).toBe(user);
      expect(write.filter.$or).toContainEqual({ clientKey: 'tenant-A' });
      expect(write.filter['thinkingTurnLock.token']).toBeTruthy();
      expect(write.filter['activeThinking.turnId']).toBe('turn-A');
    }
  });
  it.each([undefined, [], ['call-B']])('rejects missing/foreign positive origin before reconciliation: %j', async calls => {
    seed(); row.activeThinking.toolCallIds = calls;
    svc.reconcileExpiredClientToolCallsWithin = jest.fn();
    await expect(report()).rejects.toThrow('positive current-turn origin');
    expect(svc.reconcileExpiredClientToolCallsWithin).not.toHaveBeenCalled();
    expect(updates.some(x => x.update.$push)).toBe(false);
  });
  it('rejects a queued report when the logical turn changes before acquisition', async () => {
    seed(); const acquire = svc.acquireConversationTurn.bind(svc);
    svc.acquireConversationTurn = async (...a: any[]) => { row.activeThinking.turnId = 'turn-B'; return acquire(...a); };
    await expect(report()).rejects.toThrow('Conversation not found');
    expect(updates.some(x => x.update.$push)).toBe(false);
  });
  it.each([false, true])('refuses a changed turn at the persistence boundary (store=%s)', async withStore => {
    seed(withStore);
    const original = svc.persistClientToolResultRow.bind(svc);
    svc.persistClientToolResultRow = (input: any) => { row.activeThinking.turnId = 'turn-B'; return original(input); };
    await expect(report()).rejects.toThrow('turn or lock changed');
    expect(store.replaceToolMessageByToolCallId).not.toHaveBeenCalled();
    expect(updates.some(x => x.update.$push)).toBe(false);
  });
  it.each([false, true])('dedupes fallback append and direct writer retries (store=%s)', async withStore => {
    seed(withStore);
    await report(); await report();
    await svc.persistClientToolResultRow({ conversationId: row._id, toolCallId: 'call-A', toolName: 'chart', content: 'conflict', status: 'success' });
    const transcript = withStore ? storeRows : row.history;
    expect(transcript.filter((r: any) => r.role === 'tool')).toHaveLength(1);
    expect(transcript[0].tool_results).toHaveLength(1);
  });
  it('propagates authoritative store append failure rather than reporting success', async () => {
    seed(true); store.appendMessage.mockRejectedValue(new Error('append failed'));
    await expect(report()).rejects.toThrow('append failed');
    expect(store.appendToolResultToOwningMessage).not.toHaveBeenCalled();
    expect(row.thinkingTurnLock).toBeUndefined();
  });
  it('associates already-streamed tool calls with the logical snapshot', async () => {
    seed(); row.activeThinking.toolCallIds = []; svc.scheduleGraphing = jest.fn();
    await Service.prototype['processAIResponse'].call(svc, { __persisted: true, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'streamed-call' }] } }] },
      clone(row), 'hello', 'SSE', Date.now());
    expect(updates).toContainEqual(expect.objectContaining({
      filter: expect.objectContaining({ 'activeThinking.turnId': 'turn-A' }),
      update: { $addToSet: { 'activeThinking.toolCallIds': { $each: ['streamed-call'] } } },
    }));
  });
  it('does not acknowledge a null authoritative-store append', async () => {
    seed(true); store.appendMessage.mockResolvedValue(null);
    await expect(report()).rejects.toThrow('result was not saved');
    expect(row.thinkingTurnLock).toBeUndefined();
  });
  it('derives anchored placeholder matcher from the shared prefix and replaces rather than appends', async () => {
    seed(false, true); await report();
    const replacement = updates.find((entry: any) => entry.filter.history?.$elemMatch?.content?.$regex);
    expect(replacement).toBeDefined();
    const pattern = new RegExp(replacement.filter.history.$elemMatch.content.$regex);
    expect(pattern.test('[Client-side tool "chart" forwarded]')).toBe(true);
    expect(pattern.test('ordinary result [Client-side tool "chart"')).toBe(false);
    expect(row.history.filter((entry: any) => entry.role === 'tool')).toHaveLength(1);
    expect(row.history.find((entry: any) => entry.role === 'tool').content).toBe('done');
  });
  it('rejects snapshot-free legacy reports before any transcript writes', async () => {
    seed(); delete row.activeThinking;
    await expect(report()).rejects.toThrow('originating snapshot');
    expect(updates).toHaveLength(0);
  });
  it('rejects anonymous reports before any model read', async () => {
    seed(); svc.context.user.anon = true;
    await expect(report()).rejects.toThrow('Authentication required');
    expect(Model.findOne).not.toHaveBeenCalled(); expect(updates).toHaveLength(0);
  });
  it('fails closed when the authoritative store cannot be read', async () => {
    seed(true); store.getActiveMessages.mockRejectedValue(new Error('store unavailable'));
    await expect(report()).rejects.toThrow('store unavailable');
    expect(store.replaceToolMessageByToolCallId).not.toHaveBeenCalled();
  });
  it.each(['tenant-B'])('refuses another tenant (%s)', async tenant => {
    seed(); svc.context.partner.key = tenant;
    await expect(report()).rejects.toThrow('originating snapshot');
    expect(updates).toHaveLength(0);
  });
  it('allows authenticated no-partner CLI execution on its owned stamped conversation', async () => {
    seed(); delete svc.context.partner;
    await expect(report()).resolves.toBeDefined();
    expect(updates.length).toBeGreaterThan(0);
  });
  it('retains exclusion through non-SSE continuation without reentrant acquisition', async () => {
    seed(); svc.sendMessage = jest.fn(() => { throw new Error('reentrant'); });
    svc.sendMessageUnlocked = jest.fn(async (_args: any, _cb: any, token: any) => {
      expect(row.thinkingTurnLock.token).toBe(token); return { content: 'continued' };
    });
    expect(await report({ continueProcessing: true })).toEqual({ content: 'continued' });
    expect(svc.sendMessage).not.toHaveBeenCalled(); expect(row.thinkingTurnLock).toBeUndefined();
  });
  it('transfers lock ownership to background SSE continuation until completion', async () => {
    seed(); const end = deferred();
    svc.sendMessageUnlocked = jest.fn(async () => end.promise);
    expect(await report({ continueProcessing: true, streamingMode: 'SSE' })).toMatchObject({ __typename: 'ReactorInitiateSSE' });
    expect(row.thinkingTurnLock.token).toBeTruthy();
    end.resolve(); await new Promise(r => setTimeout(r, 0));
    expect(row.thinkingTurnLock).toBeUndefined();
  });
  it('first-create retry sends exactly one logical input on each actual adapter payload', async () => {
    jest.useFakeTimers(); let dispatch = 0;
    provider.chat.mockImplementation(async (params: any) => {
      wire.push(await provider.createPrompt(params.message, params.providerConfig));
      if (++dispatch === 1) throw new Error('retry me'); return { content: 'ok' };
    });
    const result = svc.sendMessage(args); await jest.runAllTimersAsync();
    expect(await result).toMatchObject({ content: 'ok' });
    expect(creations).toBe(1); expect(wire).toHaveLength(2);
    expect(row.history.filter((r: any) => r.role === 'user')).toHaveLength(1);
    const ids = provider.chat.mock.calls.map((call: any) => call[0].currentTurnMessageId);
    expect(ids[0]).toBeTruthy(); expect(ids[1]).toBe(ids[0]);
    for (const payload of wire) expect(payload.messages.filter((m: any) => m.role === 'user' && m.content === 'hello')).toHaveLength(1);
    expect(row.thinkingTurnLock).toBeUndefined();
  });
  it('existing-conversation provider retry preserves one input id and one transcript append', async () => {
    const id = seed(); row.history = [];
    jest.useFakeTimers();
    provider.chat.mockRejectedValueOnce(new Error('retry')).mockResolvedValue({ content: 'ok' });
    const result = svc.sendMessage({ ...args, chatSessionId: id });
    await jest.runAllTimersAsync();
    expect(await result).toMatchObject({ content: 'ok' });
    expect(row.history).toHaveLength(1);
    expect(provider.chat.mock.calls[0][0].currentTurnMessageId).toBe(provider.chat.mock.calls[1][0].currentTurnMessageId);
    expect(String(row.history[0]._id)).toBe(String(row.history[0].id));
  });
  it('does not replay an append whose commit acknowledgement failed', async () => {
    const id = seed(); row.history = [];
    jest.spyOn(Model, 'findOneAndUpdate').mockImplementation(((filter: any, update: any) => query(() => {
      apply(filter, update); throw new Error('ambiguous committed append');
    })) as any);
    expect(await svc.sendMessage({ ...args, chatSessionId: id })).toMatchObject({ message: 'ambiguous committed append' });
    expect(row.history).toHaveLength(1); expect(provider.chat).not.toHaveBeenCalled();
  });
  it('does not replay a completed AUTO tool when the follow-up provider call fails', async () => {
    const id = seed(); row.history = []; row.toolApprovalMode = 'auto';
    row.tools = [{ type: 'function', function: { name: 'server-tool' } }];
    svc.takeTurnInterrupt = () => ({ stop: false });
    svc.collectClientRoutedToolNames = () => new Set();
    svc.reportAbandonedToolCalls = jest.fn();
    svc.executeMacro = jest.fn(async () => ({ content: 'side effect completed' }));
    provider.chat.mockImplementationOnce(async () => ({ tool_calls: [{ id: 'server-call', type: 'function', function: { name: 'server-tool', arguments: '{}' } }] }))
      .mockRejectedValue(new Error('follow-up failed'));
    const result = await svc.sendMessage({ ...args, chatSessionId: id });
    expect(result.message).toContain('follow-up failed');
    expect(svc.executeMacro).toHaveBeenCalledTimes(1);
    expect(provider.chat).toHaveBeenCalledTimes(2);
    expect(row.history.filter((r: any) => r.role === 'user')).toHaveLength(1);
  });
  it('does not return SSE re-send after a committed input loses transport during retry', async () => {
    jest.useFakeTimers(); svc.continuationTransportWaitMs = () => 0;
    provider.chat.mockImplementationOnce(async () => { ready.transport = false; throw new Error('retry'); })
      .mockImplementation(async (params: any) => { wire.push(await provider.createPrompt(params.message, params.providerConfig)); return { content: 'ok' }; });
    const result = svc.sendMessage({ ...args, streamingMode: 'SSE' });
    await jest.runAllTimersAsync();
    expect(await result).toMatchObject({ content: 'ok' });
    expect(row.history).toHaveLength(1); expect(provider.chat).toHaveBeenCalledTimes(2);
  });
  it('releases exclusion when SSE response initialization fails before continuation', async () => {
    seed(); svc.createInitiateSSEResponse = async () => { throw new Error('SSE init failed'); };
    svc.sendMessageUnlocked = jest.fn();
    await expect(report({ continueProcessing: true, streamingMode: 'SSE' })).rejects.toThrow('SSE init failed');
    expect(svc.sendMessageUnlocked).not.toHaveBeenCalled(); expect(row.thinkingTurnLock).toBeUndefined();
  });
  it('durable CAS refuses a second worker even without the local lock', async () => {
    seed(); row.thinkingTurnLock = { token: 'other-worker' };
    await expect(report()).rejects.toThrow('busy or unavailable');
    expect(row.thinkingTurnLock.token).toBe('other-worker');
    expect(updates.some(x => x.update.$push)).toBe(false);
  });
  it('does not retry the opening request after response processing has side effects', async () => {
    const effects = jest.fn();
    svc.processAIResponse = async () => { effects(); throw new Error('retryable error after tool side effect'); };
    const result = await svc.sendMessage(args);
    expect(result.message).toContain('after tool side effect');
    expect(effects).toHaveBeenCalledTimes(1); expect(provider.chat).toHaveBeenCalledTimes(1);
  });
  it.each(['no-session-id', 'no-session', 'no-transport'])('new-session SSE %s makes no inference; re-send appends once', async state => {
    ready = { id: state === 'no-session-id' ? null : 'sse', session: state === 'no-session' ? null : {}, transport: false };
    const initial = await svc.sendMessage({ ...args, streamingMode: 'SSE' });
    expect(initial.__typename).toBe('ReactorInitiateSSE');
    expect(provider.chat).not.toHaveBeenCalled(); expect(row.history).toHaveLength(0);
    expect(svc.streamingSessionManager.getSessionId).toHaveBeenCalled();
    ready = { id: 'sse', session: {}, transport: true };
    const sent = await svc.sendMessage({ ...args, chatSessionId: initial.sessionId, streamingMode: 'SSE' });
    expect(sent).toMatchObject({ content: 'ok' });
    expect(creations).toBe(1); expect(row.history.filter((r: any) => r.role === 'user')).toHaveLength(1);
    expect(wire[0].messages.filter((r: any) => r.content === 'hello')).toHaveLength(1);
  });
  it('new-session ready SSE dispatches once with a stable persisted identity', async () => {
    expect(await svc.sendMessage({ ...args, streamingMode: 'SSE' })).toMatchObject({ content: 'ok' });
    expect(wire).toHaveLength(1); expect(row.history).toHaveLength(1);
    expect(provider.chat.mock.calls[0][0].currentTurnMessageId).toBe(String(row.history[0].id));
  });
  it.each([[false, false], [true, false], [true, true]])('Anthropic actual-method no replay (inner disabled=%s, callback removed=%s)', async (disableInner, removeCallback) => {
    jest.useFakeTimers();
    const anthropic: any = Object.create(AnthropicService.prototype);
    anthropic.context = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    anthropic.initialize = async () => {
      anthropic.modelId = 'test-model';
      anthropic.chatState = { ...clone(row), id: row._id, persona: { id: args.personaId, tools: [], modelConfig: {} }, history: clone(row.history) };
    };
    anthropic.getThinkingSupport = () => ({ mode: 'none' });
    anthropic.convertToolsToAnthropicFormat = () => [{ name: 'write', input_schema: { type: 'object' } }];
    anthropic.createSystemPrompt = () => ({ content: 'system' });
    anthropic.getBackoffDelay = () => 0;
    if (disableInner) anthropic.getMaxRetries = () => 1;
    const effects = jest.fn(async (block: any) => ({ type: 'tool_result', tool_use_id: block.id, content: 'effect done' }));
    anthropic.executeToolCall = effects;
    const payloads: any[] = [];
    let requestCount = 0;
    anthropic.anthropic = { messages: { create: jest.fn(async (params: any) => {
      payloads.push(clone(params)); requestCount++;
      if (requestCount === 2) throw Object.assign(new Error('connection timeout after completed action'), { status: 503 });
      if (requestCount === 1 || requestCount === 3) return { id: 'response', model: 'test-model', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `call-${requestCount}`, name: 'write', input: {} }], usage: {} };
      return { id: 'response', model: 'test-model', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: {} };
    }) } };
    svc.providerService.resolveServiceType = async () => 'anthropic';
    svc.anthropicService = anthropic;
    if (removeCallback) {
      const chat = anthropic.chat.bind(anthropic);
      anthropic.chat = ({ onResponseStarted, ...params }: any) => chat(params);
    }
    svc.isRetryableError = Service.prototype['isRetryableError'].bind(svc);
    const result = svc.sendMessage(args); await jest.runAllTimersAsync();
    const response = await result;
    expect(effects).toHaveBeenCalledTimes(1);
    expect(anthropic.anthropic.messages.create).toHaveBeenCalledTimes(2);
    expect(response).toMatchObject({ code: 'MESSAGE_ERROR' });
    expect(response.message).toContain('connection timeout after completed action');
    expect(row.history.filter((h: any) => h.role === 'user')).toHaveLength(1);
    expect(row.thinkingTurnLock).toBeUndefined();
  });

  it('Anthropic opening transport failures retain input identity across outer retries', async () => {
    jest.useFakeTimers();
    const anthropic: any = Object.create(AnthropicService.prototype);
    anthropic.context = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    anthropic.initialize = async () => {
      anthropic.modelId = 'test-model';
      anthropic.chatState = { ...clone(row), id: row._id, persona: { id: args.personaId, tools: [], modelConfig: {} }, history: clone(row.history) };
    };
    anthropic.getThinkingSupport = () => ({ mode: 'none' });
    anthropic.convertToolsToAnthropicFormat = () => [];
    anthropic.createSystemPrompt = () => ({ content: 'system' });
    anthropic.getMaxRetries = () => 1;
    const payloads: any[] = [], ids: string[] = [];
    anthropic.anthropic = { messages: { create: jest.fn(async (params: any) => {
      payloads.push(clone(params)); ids.push(String(anthropic.chatState.history.find((h: any) => h.role === 'user').id));
      if (payloads.length === 1) throw Object.assign(new Error('connection timeout'), { status: 503 });
      return { id: 'response', model: 'test-model', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: {} };
    }) } };
    svc.providerService.resolveServiceType = async () => 'anthropic';
    svc.anthropicService = anthropic;
    svc.isRetryableError = Service.prototype['isRetryableError'].bind(svc);
    const result = svc.sendMessage(args); await jest.runAllTimersAsync();
    expect((await result).choices[0].message.content).toBe('ok');
    expect(payloads).toHaveLength(2);
    for (const payload of payloads) {
      expect(payload.messages.filter((m: any) => m.role === 'user').flatMap((m: any) =>
        typeof m.content === 'string' ? [m.content] : m.content.filter((b: any) => b.type === 'text').map((b: any) => b.text)))
        .toEqual(['hello']);
    }
    expect(ids[0]).toBe(ids[1]);
    expect(ids[0]).toBe(String(row.history[0].id));
    expect(row.history.filter((h: any) => h.role === 'user')).toHaveLength(1);
    expect(row.thinkingTurnLock).toBeUndefined();
  });
  it('honours the in-flight adapter callback even if its error is rewrapped without metadata', async () => {
    provider.chat.mockImplementation(async (params: any) => {
      params.onResponseStarted();
      throw new Error('connection timeout after adapter side effects');
    });
    const response = await svc.sendMessage(args);
    expect(response.code).toBe('MESSAGE_ERROR');
    expect(provider.chat).toHaveBeenCalledTimes(1);
    expect(row.history.filter((h: any) => h.role === 'user')).toHaveLength(1);
  });
});
