import fs from 'fs';
import os from 'os';
import path from 'path';
import { ObjectId } from 'mongodb';
import AnthropicService from '../AnthropicService';
import AWSBedrockService from '../AWSBedrockService';
import GoogleAIService from '../GoogleAIService';
import OllamaAIService from '../OllamaAIService';
import OpenAIService from '../OpenAIService';
import { nextResponseLanguage } from '../../language/responseLanguage';
import { placeFileContents, placeSessionFiles, unnamedFilesNote } from '../sessionFiles';
import { completeToolIds, fallbackToolId } from '../toolIds';

/**
 * A provider can only reuse a cached prompt when a request starts with exactly what an earlier
 * one contained. These build the requests of one conversation, step by step, for every provider
 * and check that each request extends the one before it.
 */

const tool = (name: string) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } });
const persona: any = {
  id: 'p', modelId: 'm', tools: [tool('write'), tool('exec')], modelConfig: { maxTokens: 1000, enableThinking: false }, config: {},
  prompts: { system: { role: 'system', content: 'You are helpful.' } },
};
const context: any = {
  user: { _id: new ObjectId(), id: 'u', roles: ['USER'], fullName: () => 'A B', firstName: 'A', lastName: 'B' },
  utils: { lodash: require('lodash') },
  log: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), getService: jest.fn(),
};

let dir: string;
let report: any;
let chart: any;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stable-prefix-'));
  const file = (name: string, mimetype: string) => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, `content of ${name}`);
    return { _id: new ObjectId(), filename: name, path: filePath, mimetype, size: 10 };
  };
  report = file('report.pdf', 'application/pdf');
  chart = file('chart.png', 'image/png');
});
afterAll(() => (fs as any).rmSync(dir, { recursive: true, force: true }));

const attachment = (id: string, file: any) => ({ id, role: 'user', content: `I have attached 1 file(s) to this chat session:\n- "${file.filename}" (id: ${file._id})` });

/** One request of a conversation: what is stored before it, and the message being sent. */
interface Step { name: string; history: any[]; files: any[]; send?: { id: string; content: string } }

function conversation(): Step[] {
  const system = { id: 's', role: 'system', content: 'You are helpful.' };
  const u1 = { id: 'u1', role: 'user', content: 'Hello' };
  const a1 = { id: 'a1', role: 'assistant', content: 'Hi. What do you need?' };
  const f1 = attachment('f1', report);
  const u2 = { id: 'u2', role: 'user', content: 'Summarise the report' };
  const a2 = { id: 'a2', role: 'assistant', content: 'Reading.', tool_calls: [{ id: 't1', type: 'function', function: { name: 'exec', arguments: '{"a":1}' } }] };
  const r2 = { id: 'r2', role: 'tool', content: 'done', tool_call_id: 't1', tool_name: 'exec', tool_results: [{ id: 't1', tool_call_id: 't1', tool_name: 'exec', content: 'done' }] };
  const a3 = { id: 'a3', role: 'assistant', content: 'It is short.' };
  const f2 = attachment('f2', chart);
  const u3 = { id: 'u3', role: 'user', content: 'And the chart?' };
  // Stored without ids, as some local models return them: one result as a list, one as content.
  const a4 = { id: 'a4', role: 'assistant', content: 'Looking.', tool_calls: [
    { type: 'function', function: { name: 'exec', arguments: '{"b":2}' } },
    { type: 'function', function: { name: 'write', arguments: '{"c":3}' } },
  ] };
  const r4 = { id: 'r4', role: 'tool', content: 'written', tool_name: 'write' };
  const r5 = { id: 'r5', role: 'tool', content: 'ran', tool_name: 'exec', tool_results: [{ tool_name: 'exec', content: 'ran' }] };
  const a5 = { id: 'a5', role: 'assistant', content: 'It goes up.' };
  const u4 = { id: 'u4', role: 'user', content: 'Thanks' };
  return [
    { name: 'first turn', history: [system], files: [], send: u1 },
    { name: 'a file attached before the turn', history: [system, u1, a1, f1], files: [report], send: u2 },
    { name: 'the same turn after a tool ran', history: [system, u1, a1, f1, u2, a2, r2], files: [report] },
    { name: 'another file, another turn', history: [system, u1, a1, f1, u2, a2, r2, a3, f2], files: [report, chart], send: u3 },
    {
      name: 'after a tool round stored without ids', files: [report, chart], send: u4,
      history: [system, u1, a1, f1, u2, a2, r2, a3, f2, u3, a4, r4, r5, a5],
    },
  ];
}

type Build = (step: Step) => Promise<{ head: any; messages: any[] }>;
const clone = (value: any) => JSON.parse(JSON.stringify(value));

/** Same-role messages in a row are one turn, so a turn that grew still extends the last one. */
const flatten = (messages: any[], partsOf: (message: any) => any[]) =>
  messages.flatMap((message) => partsOf(message).map((part) => JSON.stringify([message.role, part])));

function prepare(svc: any, step: Step): any {
  svc.modelId = 'claude-opus-4-8';
  svc.responseLanguageState = nextResponseLanguage(undefined, {}, 'en');
  svc.chatState = {
    id: 'c1', personaId: 'p', modelId: 'm', persona, started: new Date('2026-12-20'), user: context.user,
    history: clone(step.history), files: step.files, tools: persona.tools,
  };
  return svc;
}
const withCurrent = (step: Step) => [...clone(step.history), ...(step.send ? [{ role: 'user', ...step.send }] : [])];
const blocks = (message: any) => (typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content);

const builders: Record<string, Build> = {
  Anthropic: async (step) => {
    const svc = prepare(new AnthropicService({ apiKey: 'x' } as any, context), step);
    const { system, tools, messages } = svc.buildRequestParams(svc.convertHistoryToAnthropicFormat(withCurrent(step)), persona);
    return { head: { system, tools }, messages: flatten(messages, blocks) };
  },
  Bedrock: async (step) => {
    const svc = prepare(new AWSBedrockService({} as any, context), step);
    const { system, toolConfig, messages } = svc.buildConverseInput(svc.convertHistoryToConverseFormat(withCurrent(step)), persona);
    return { head: { system, toolConfig }, messages: flatten(messages, (m) => m.content) };
  },
  OpenAI: async (step) => {
    const svc = prepare(new OpenAIService({ apiKey: 'x' } as any, context), step);
    svc.modelSupportsFunctionCalling = async () => true;
    const prompt = await svc.createPrompt(step.send?.content ?? '');
    const sent = prompt.messages.filter((message: any) => svc.hasRenderableContent(message));
    return { head: { tools: prompt.tools }, messages: sent.map((message: any) => JSON.stringify(message)) };
  },
  Ollama: async (step) => {
    const svc = prepare(new OllamaAIService({} as any, context), step);
    const sent = svc.buildMessages(step.send?.content ?? '');
    // A continuation has no new message; the empty one is an artefact of the call.
    const messages = step.send ? sent : sent.slice(0, -1);
    return { head: { tools: await svc.getToolDefinitions() }, messages: messages.map((message: any) => JSON.stringify(message)) };
  },
  Gemini: async (step) => {
    const svc = prepare(new GoogleAIService({ apiKey: 'x' } as any, context), step);
    svc.model = { name: 'gemini' };
    svc.isImageGenerationModel = async () => false;
    svc.modelSupportsFunctionCalling = async () => true;
    let session: any;
    svc.ai = { chats: { create: (params: any) => { session = params; return {}; } } };
    // A continuation sends the trailing tool results itself; see getAIResponse.
    const history = step.send ? step.history : step.history.slice(0, -1);
    await svc.createChatSession(clone(history));
    const current = step.send ? [{ role: 'user', parts: svc.currentUserParts(step.send.content) }] : [];
    return {
      head: { system: session.config.systemInstruction, tools: session.config.tools },
      messages: flatten([...session.history, ...current], (m) => m.parts),
    };
  },
};

describe.each(Object.entries(builders))('%s', (_provider, build) => {
  it('every request starts with what the previous one sent', async () => {
    const steps = conversation();
    let previous = await build(steps[0]);
    expect(previous.messages.length).toBeGreaterThan(0);
    for (const step of steps.slice(1)) {
      const next = await build(step);
      expect({ step: step.name, head: next.head }).toEqual({ step: step.name, head: previous.head });
      expect({ step: step.name, start: next.messages.slice(0, previous.messages.length) })
        .toEqual({ step: step.name, start: previous.messages });
      expect(next.messages.length).toBeGreaterThan(previous.messages.length);
      previous = next;
    }
  });

  it('builds the same request twice', async () => {
    const last = conversation()[4];
    expect(await build(last)).toEqual(await build(last));
  });

  it('sends a tool round that was stored without ids', async () => {
    const sent = (await build(conversation()[4])).messages.join('\n').replace(/\\/g, '');
    for (const part of ['"b":2', '"c":3', 'written', 'ran']) expect(sent).toContain(part);
  });
});

describe('providers that send file contents', () => {
  it.each(['Anthropic', 'Bedrock', 'Gemini'])('%s sends each file once, in the turn that attached it', async (name) => {
    const { messages } = await builders[name](conversation()[3]);
    const isFile = (entry: string) => /"document"|"image"|"inlineData"/.test(entry);
    expect(messages.filter(isFile)).toHaveLength(2);
    const mention = messages.findIndex((entry) => entry.includes('report.pdf'));
    expect(isFile(messages[mention + 1])).toBe(true);
  });

  it('Gemini sends a file with the message that follows the attachment', async () => {
    const { messages } = await builders.Gemini(conversation()[1]);
    expect(messages.slice(-3).map((entry) => JSON.parse(entry)[1])).toEqual([
      expect.objectContaining({ text: expect.stringContaining('report.pdf') }),
      expect.objectContaining({ inlineData: expect.any(Object) }),
      { text: 'Summarise the report' },
    ]);
  });
});

describe('sessionFiles', () => {
  const file = { _id: 'file-1', filename: 'a.pdf', path: '/a.pdf', mimetype: 'application/pdf', size: 3 };
  const named = { role: 'user', content: [{ type: 'text', text: 'attached (id: file-1)' }] };

  it('keeps a file with the first user message that names it', () => {
    const history = [{ role: 'user', content: 'hi' }, named, { role: 'user', content: 'what does file-1 say?' }];
    expect([...placeSessionFiles(history, [file]).byMessage]).toEqual([[1, [file]]]);
    expect(unnamedFilesNote(history, [file])).toBeUndefined();
  });

  it('does not take a tool result or an assistant message for the attachment', () => {
    const history = [
      { role: 'assistant', content: 'file-1' },
      { role: 'tool', content: 'file-1' },
      { role: 'user', content: 'file-1', tool_results: [{ id: 't' }] },
    ];
    expect(placeSessionFiles(history, [file])).toEqual({ byMessage: new Map(), unnamed: [file] });
  });

  it('puts the contents of an unnamed file on the first user message, and lists it', () => {
    const history = [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }, { role: 'user', content: 'more' }];
    expect([...placeFileContents(history, [file]).byMessage]).toEqual([[1, [file]]]);
    expect(unnamedFilesNote(history, [file])).toContain('id: "file-1", filename: "a.pdf"');
    expect(placeFileContents([], [file]).unnamed).toEqual([file]);
  });
});

describe('completeToolIds', () => {
  const call = (name: string, id?: string) => ({ ...(id ? { id } : {}), function: { name, arguments: '{}' } });
  const pairs = (history: any[]) => {
    const [assistant, ...tools] = completeToolIds(history) as any[];
    return {
      calls: assistant.tool_calls.map((entry: any) => [entry.function.name, entry.id]),
      results: tools.flatMap((message: any) => (message.tool_results ?? [message]).map((result: any) => [result.content, result.tool_call_id ?? result.id])),
    };
  };

  it('gives a result the id of its call: by tool name, else in order', () => {
    const assistant = { id: 'a', role: 'assistant', tool_calls: [call('exec'), call('write'), call('exec')] };
    expect(pairs([assistant,
      { role: 'tool', tool_results: [{ content: 'w', name: 'write' }, { content: 'e1', tool_name: 'exec' }] },
      { role: 'tool', content: 'e2' },
    ])).toEqual({
      calls: [['exec', 'call_a_0'], ['write', 'call_a_1'], ['exec', 'call_a_2']],
      results: [['w', 'call_a_1'], ['e1', 'call_a_0'], ['e2', 'call_a_2']],
    });
  });

  it('keeps every id that was stored, and uses the one on the message for its only result', () => {
    const history = [
      { id: 'a', role: 'assistant', tool_calls: [call('exec', 't1'), call('exec', 't2')] },
      { role: 'tool', tool_call_id: 't1', tool_results: [{ content: 'one' }] },
      { role: 'tool', tool_results: [{ content: 'two', id: 't2' }] },
    ];
    expect(pairs(history)).toEqual({ calls: [['exec', 't1'], ['exec', 't2']], results: [['one', 't1'], ['two', 't2']] });
  });

  it('does not pair a result with the calls of an earlier turn, or change what is stored', () => {
    const history = [
      { id: 'a', role: 'assistant', tool_calls: [call('exec')] },
      { id: 'b', role: 'assistant', content: 'never mind' },
      { id: 'r', role: 'tool', content: 'late', tool_name: 'exec' },
    ];
    const before = JSON.stringify(history);
    expect((completeToolIds(history)[2] as any).tool_call_id).toBe('call_r_0');
    expect(JSON.stringify(history)).toBe(before);
    const complete = [{ role: 'user', content: 'hi' }];
    expect(completeToolIds(complete)[0]).toBe(complete[0]);
  });

  it('generates an id providers accept', () => {
    expect(fallbackToolId({}, 4, 0)).toBe('call_m4_0');
    expect(fallbackToolId({ id: 'x'.repeat(100) }, 0, 12)).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });
});
