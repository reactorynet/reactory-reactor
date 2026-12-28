import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import { ObjectId } from "mongodb";
import AnthropicService from "../AnthropicService";
import ReactorConversationModel from "../../../../models/ReactorChatState";
import { StreamingEventType, StreamingMode } from "../../types/streaming.types";

/**
 * The `role: "tool"` continuation: the turn after tools ran.
 *
 * On an SSE turn the CLIENT runs the tools (with the user's approval) and then
 * calls back with `role: "tool"`. That continuation used to run a server-side
 * tool loop instead: further tools executed on the server, unseen and without
 * approval, no text streamed, and the completion listed every call the loop had
 * already executed as `tool_calls`. The client treats those as pending, so it
 * ran all of them again (in one incident, 34 replays of a 101-call loop, 14
 * within a second).
 *
 * Pinned here:
 *   - SSE: the continuation streams on the history that holds the results, adds
 *     no user message of its own, executes nothing, and hands any new call back
 *     to the client;
 *   - non-streaming callers still get the server loop, but its executed calls
 *     come back as a record (`executed_tool_calls`), never as `tool_calls`;
 *   - the loop's usage stays summed (cost), while `contextTokens` is the last
 *     request only (the conversation's size);
 *   - a turn that stops at `max_tokens` says so.
 */

const persona: any = { id: "p1", tools: [], modelConfig: {} };

const mockContext: any = {
  log: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  info: jest.fn(),
  getService: jest.fn(),
  user: { _id: new ObjectId(), id: new ObjectId().toString() },
  partner: { _id: new ObjectId() },
};

function createService(): any {
  const svc: any = new AnthropicService({ apiKey: "x" } as any, mockContext);
  svc.modelId = "claude-sonnet-4-5-20250929";
  svc.streamingMode = StreamingMode.NONE;
  svc.convertToolsToAnthropicFormat = jest.fn(() => undefined);
  // Stub capability resolvers so tests don't depend on providers.yaml.
  svc.getThinkingSupport = jest.fn(() => ({ mode: "budget" }));
  svc.getSamplingSupport = jest.fn(() => ({ temperature: true, topP: true, topK: true }));
  svc.createSystemPrompt = jest.fn(() => ({ content: "system" }));
  svc.executeToolCall = jest.fn(async (block: any) => ({
    type: "tool_result",
    tool_use_id: block.id,
    content: "ok",
  }));
  svc.streamingTransportManager = { sendEventToSession: jest.fn(async () => undefined) };
  svc.chatState = { id: new ObjectId().toString(), persona, history: [] };
  svc.chatStateModel = null;
  return svc;
}

/** An async iterable of raw Messages-API stream events. */
function stream(events: any[]): AsyncIterable<any> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) yield event;
    },
  };
}

function respondWith(svc: any, ...responses: any[]) {
  const create = jest.fn(async () => {
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra model request");
    return next;
  });
  svc.anthropic = { messages: { create } };
  return create;
}

/** A history whose last turn is the client's result for call c1. */
function historyAfterClientTool(): any[] {
  return [
    { role: "user", content: "weather in Oslo and Rome?" },
    {
      role: "assistant",
      content: "",
      thinking_blocks: [{ type: "thinking", thinking: "Oslo first.", signature: "sig-1" }],
      tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } }],
    },
    { role: "tool", content: "", tool_results: [{ tool_call_id: "c1", content: "3C" }] },
  ];
}

const sentEvents = (svc: any) =>
  svc.streamingTransportManager.sendEventToSession.mock.calls.map((call: any[]) => call[1]);

describe("AnthropicService: SSE tool continuation", () => {
  let persist: any;

  beforeEach(() => {
    jest.clearAllMocks();
    persist = jest
      .spyOn(ReactorConversationModel, "findOneAndUpdate")
      .mockReturnValue({ exec: async (): Promise<any> => ({}) } as any);
  });

  afterEach(() => persist.mockRestore());

  it("streams the next step instead of running tools on the server", async () => {
    const svc = createService();
    svc.streamingMode = StreamingMode.SSE;
    svc.chatState.history = historyAfterClientTool();
    const create = respondWith(
      svc,
      stream([
        { type: "message_start", message: { usage: { input_tokens: 900, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Now Rome." } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-2" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "c2", name: "get_weather", input: {} } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"city":"Rome"}' } },
        { type: "content_block_stop", index: 1 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 40 } },
        { type: "message_stop" },
      ]),
    );

    const completion = await svc.getAIResponse("", "tool", "m2");

    // The client runs the next tool (with the user's approval), not the server.
    expect(svc.executeToolCall).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);

    const request: any = (create.mock.calls[0] as any[])[0];
    expect(request.stream).toBe(true);
    // The request ends with the tool results; no user message is added for the
    // empty continuation.
    expect(request.messages.at(-1)).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "c1", content: "3C", is_error: false }],
    });
    // The tool turn is replayed with the thinking block that produced it.
    expect(request.messages.at(-2).content[0]).toEqual({ type: "thinking", thinking: "Oslo first.", signature: "sig-1" });

    // The new call is handed back as pending, with its thinking block, for
    // ReactorConversationService to save. The service saves nothing itself: a
    // write to the embedded history is stripped by the message store.
    expect(completion.choices[0].message.tool_calls.map((c: any) => c.id)).toEqual(["c2"]);
    expect(persist).not.toHaveBeenCalled();
    expect((completion as any).__persisted).toBeUndefined();
    expect((completion.choices[0].message as any).thinking_blocks).toEqual([
      { type: "thinking", thinking: "Now Rome.", signature: "sig-2" },
    ]);
    expect((completion as any).reasoning).toBe("Now Rome.");

    const types = sentEvents(svc).map((event: any) => event.type);
    expect(types).toContain(StreamingEventType.TOOL_CALL);
    expect(types.at(-1)).toBe(StreamingEventType.COMPLETE);
    expect(completion.usage).toMatchObject({ promptTokens: 900, completionTokens: 40, totalTokens: 940, contextTokens: 940 });
  });

  it("streams the answer text of a continuation that needs no further tools", async () => {
    const svc = createService();
    svc.streamingMode = StreamingMode.SSE;
    svc.chatState.history = historyAfterClientTool();
    respondWith(
      svc,
      stream([
        { type: "message_start", message: { usage: { input_tokens: 900 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "It is 3C in Oslo." } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } },
        { type: "message_stop" },
      ]),
    );

    const completion = await svc.getAIResponse("", "tool", "m2");

    expect(completion.choices[0].message.content).toBe("It is 3C in Oslo.");
    expect(completion.choices[0].message.tool_calls).toEqual([]);
    expect(sentEvents(svc).some((event: any) => event.type === StreamingEventType.TOKEN)).toBe(true);
    // processAIResponse stores the turn.
    expect(persist).not.toHaveBeenCalled();
    expect((completion as any).__persisted).toBeUndefined();
  });

  it("nudges a continuation whose tool results were dropped instead of sending an empty message", async () => {
    const svc = createService();
    svc.streamingMode = StreamingMode.SSE;
    svc.chatState.history = [{ role: "user", content: "hi" }, { role: "assistant", content: "Hello." }];
    const create = respondWith(
      svc,
      stream([
        { type: "message_start", message: { usage: { input_tokens: 10 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      ]),
    );

    await svc.getAIResponse("", "tool");

    const request: any = (create.mock.calls[0] as any[])[0];
    expect(request.messages.at(-1)).toEqual({ role: "user", content: "Continue." });
  });

  it("says so when the streamed answer stops at the output limit", async () => {
    const svc = createService();
    svc.streamingMode = StreamingMode.SSE;
    svc.chatState.history = historyAfterClientTool();
    respondWith(
      svc,
      stream([
        { type: "message_start", message: { usage: { input_tokens: 900 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Oslo is" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 16000 } },
      ]),
    );

    const completion = await svc.getAIResponse("", "tool", "m2");

    expect(completion.choices[0].finish_reason).toBe("max_tokens");
    expect(completion.choices[0].message.content).toMatch(/^Oslo is\n\n\[The model reached its output limit/);
    // The note is streamed too, so the client shows it.
    const tokens = sentEvents(svc).filter((event: any) => event.type === StreamingEventType.TOKEN);
    expect(JSON.stringify(tokens.at(-1))).toContain("reached its output limit");
  });
});

describe("AnthropicService: non-streaming tool continuation", () => {
  beforeEach(() => jest.clearAllMocks());

  it("runs the loop on the server and reports its calls as executed, not pending", async () => {
    const svc = createService();
    svc.chatState.history = historyAfterClientTool();
    respondWith(
      svc,
      {
        content: [{ type: "tool_use", id: "c2", name: "get_weather", input: { city: "Rome" } }],
        stop_reason: "tool_use",
        usage: { input_tokens: 1000, output_tokens: 20 },
      },
      {
        content: [{ type: "text", text: "Oslo 3C, Rome 21C." }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1100, cache_read_input_tokens: 900, output_tokens: 10 },
      },
    );

    const completion = await svc.getAIResponse("", "tool");

    expect(svc.executeToolCall).toHaveBeenCalledTimes(1);
    expect(completion.choices[0].message.content).toBe("Oslo 3C, Rome 21C.");
    // The loop already ran c2: it must not come back as a pending call, or the
    // caller would run it again. It is kept as a record instead.
    expect(completion.choices[0].message.tool_calls).toEqual([]);
    expect((completion.choices[0].message as any).executed_tool_calls).toEqual([
      { id: "c2", type: "function", function: { name: "get_weather", arguments: '{"city":"Rome"}' }, status: "completed" },
    ]);
    // Cost is summed over both requests; the context is the last request alone.
    expect(completion.usage).toEqual({
      promptTokens: 3000,
      completionTokens: 30,
      totalTokens: 3030,
      cacheHitTokens: 900,
      cacheMissTokens: 2100,
      cacheWriteTokens: 0,
      contextTokens: 2010,
    });
  });

  it("records only the calls the loop executed", async () => {
    const svc = createService();
    respondWith(svc, {
      // The model stopped at its output limit mid tool_use: nothing ran.
      content: [{ type: "tool_use", id: "c9", name: "get_weather", input: {} }],
      stop_reason: "max_tokens",
      usage: { input_tokens: 10, output_tokens: 16000 },
    });

    const completion = await svc.getAIResponse("weather?", "user");

    expect(svc.executeToolCall).not.toHaveBeenCalled();
    expect(completion.choices[0].message.tool_calls).toEqual([]);
    expect((completion.choices[0].message as any).executed_tool_calls).toBeUndefined();
  });

  it("says so when the model stops at its output limit", async () => {
    const svc = createService();
    respondWith(svc, { content: [], stop_reason: "max_tokens", usage: { input_tokens: 10, output_tokens: 16000 } });

    const completion = await svc.getAIResponse("summarise", "user");

    expect(completion.choices[0].finish_reason).toBe("max_tokens");
    expect(completion.choices[0].message.content).toMatch(/^\[The model reached its output limit/);
  });

  it("leaves a finished answer without the note", async () => {
    const svc = createService();
    respondWith(svc, { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2 } });

    const completion = await svc.getAIResponse("summarise", "user");

    expect(completion.choices[0].message.content).toBe("Done.");
    expect(completion.usage).toMatchObject({ totalTokens: 12, contextTokens: 12 });
  });
});
