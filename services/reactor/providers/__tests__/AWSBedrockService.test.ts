import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ObjectId } from "mongodb";

const mockGetClient = jest.fn();
jest.mock("../bedrockClient", () => {
  const actual = jest.requireActual("../bedrockClient");
  return { ...actual, getBedrockRuntimeClient: (settings: any) => mockGetClient(settings) };
});

import AWSBedrockService, { readAttachment } from "../AWSBedrockService";
import ReactorConversationModel from "../../../../models/ReactorChatState";
import { StreamingMode } from "../../types/streaming.types";
import { TOOL_LOOP_TRUNCATED_FINISH_REASON } from "../../toolIterations";

/**
 * AWSBedrockService speaks the Converse API, so the same code serves Claude,
 * Nova, OpenAI and the other Bedrock models. These tests pin the request it
 * builds from a Reactor transcript, the server-side tool loop, the SSE stream
 * and the retry rules, with the Bedrock client replaced by a fake.
 */

let savedHome: string | undefined;
let tempHome: string;

beforeAll(() => {
  // The service reads the provider registry (module YAML + $HOME/.reactor). Keep
  // the developer's own provider file out of these tests.
  savedHome = process.env.HOME;
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "bedrock-service-"));
  process.env.HOME = tempHome;
});

afterAll(() => {
  process.env.HOME = savedHome;
  fs.rmdirSync(tempHome);
});

const makeContext = (): any => ({
  log: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  info: jest.fn(),
  getService: jest.fn(),
  user: { _id: new ObjectId(), id: new ObjectId().toString() },
  partner: { _id: new ObjectId() },
});

const WEATHER_TOOL = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
};

const persona: any = { id: "p1", providerId: "bedrock-test", tools: [WEATHER_TOOL], modelConfig: {} };

function createService(modelId = "test.unknown-model-v1:0") {
  const svc: any = new AWSBedrockService({}, makeContext());
  svc.modelId = modelId;
  svc.connectionSettings = { region: "eu-central-1" };
  svc.streamingMode = StreamingMode.NONE;
  svc.createSystemPrompt = jest.fn(() => ({ content: "You are helpful." }));
  svc.macroService = { executeTool: jest.fn(async () => ({ temperature: 21 })) };
  svc.streamingTransportManager = { sendEventToSession: jest.fn(async () => undefined) };
  svc.chatState = { id: new ObjectId().toString(), persona, personaId: "p1", history: [], tools: [WEATHER_TOOL] };
  svc.chatStateModel = null;
  return svc;
}

const sendWith = (svc: any, ...responses: any[]) => {
  const send = jest.fn();
  for (const response of responses) {
    if (response instanceof Error) send.mockRejectedValueOnce(response);
    else send.mockResolvedValueOnce(response);
  }
  svc.bedrockClient = { send };
  return send;
};

const textResponse = (text: string, usage: Record<string, number> = { inputTokens: 10, outputTokens: 5 }) => ({
  output: { message: { role: "assistant", content: [{ text }] } },
  stopReason: "end_turn",
  usage,
});

describe("AWSBedrockService: transcript to Converse messages", () => {
  it("drops system turns and leading assistant turns, and merges same-role turns", () => {
    const svc = createService();
    const messages = svc.convertHistoryToConverseFormat([
      { role: "system", content: "sys" },
      { role: "assistant", content: "Hello! How can I help?" },
      { role: "user", content: "first" },
      { role: "user", content: [{ type: "text", text: "second" }] },
      { role: "assistant", content: "answer" },
      { role: "user", content: "   " },
    ]);
    expect(messages).toEqual([
      { role: "user", content: [{ text: "first" }, { text: "second" }] },
      { role: "assistant", content: [{ text: "answer" }] },
    ]);
  });

  it("pairs tool calls with their results and removes orphans on either side", () => {
    const svc = createService();
    const messages = svc.convertHistoryToConverseFormat([
      { role: "user", content: "weather in Paris and Rome?" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "t1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } },
          { id: "t2", type: "function", function: { name: "get_weather", arguments: '{"city":"Rome"}' } },
        ],
      },
      { role: "tool", content: "", tool_results: [{ tool_call_id: "t1", content: { temperature: 18 } }, { tool_call_id: "zz", content: "orphan" }] },
    ]);
    expect(messages).toHaveLength(3);
    expect(messages[1]).toEqual({
      role: "assistant",
      content: [{ toolUse: { toolUseId: "t1", name: "get_weather", input: { city: "Paris" } } }],
    });
    expect(messages[2]).toEqual({
      role: "user",
      content: [{ toolResult: { toolUseId: "t1", content: [{ text: '{"temperature":18}' }], status: "success" } }],
    });
  });

  it("REPRODUCTION: drops the results of a leading assistant turn it drops", () => {
    // A session whose truncation archived every user turn: the transcript opened with an
    // assistant turn and its three tool results. Dropping the turn left the results in
    // messages[0], and Bedrock rejected every request ("Expected toolResult blocks at
    // messages.0.content").
    const svc = createService();
    const messages = svc.convertHistoryToConverseFormat([
      { role: "system", content: "sys" },
      { role: "tool", tool_call_id: "lost", content: "orphan from an archived turn" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "s1", type: "function", function: { name: "state", arguments: "{}" } },
          { id: "s2", type: "function", function: { name: "todo", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "s1", content: "state" },
      { role: "tool", tool_call_id: "s2", content: "todo" },
      { role: "user", content: "What is the status of your investigation" },
    ]);
    expect(messages).toEqual([{ role: "user", content: [{ text: "What is the status of your investigation" }] }]);
  });

  it("keeps the user text of an opening turn whose tool results it drops", () => {
    const svc = createService();
    const messages = svc.convertHistoryToConverseFormat([
      { role: "assistant", content: "", tool_calls: [{ id: "s1", type: "function", function: { name: "state", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "s1", content: "state" },
      { role: "user", content: "go on" },
      { role: "assistant", content: "ok" },
    ]);
    expect(messages).toEqual([
      { role: "user", content: [{ text: "go on" }] },
      { role: "assistant", content: [{ text: "ok" }] },
    ]);
  });

  it("inlines data-URL images and describes images it cannot inline", () => {
    const svc = createService();
    const png = Buffer.from("png-bytes").toString("base64");
    const [message] = svc.convertHistoryToConverseFormat([
      {
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
          { type: "image_url", image_url: { url: "https://example.com/cat.jpg" } },
          { type: "image_url", image_url: { url: "data:image/tiff;base64,AAAA" } },
        ],
      },
    ]);
    expect(message.content[0]).toEqual({ text: "what is this?" });
    expect(message.content[1].image.format).toBe("png");
    expect(Buffer.from(message.content[1].image.source.bytes).toString()).toBe("png-bytes");
    expect(message.content[2]).toEqual({ text: "[Image: https://example.com/cat.jpg]" });
    expect(message.content[3]).toEqual({ text: "[Image: inline image not supported]" });
  });

  it("replays signed reasoning blocks ahead of the assistant's text", () => {
    const svc = createService();
    const messages = svc.convertHistoryToConverseFormat([
      { role: "user", content: "q" },
      {
        role: "assistant",
        content: "a",
        thinking_blocks: [
          { type: "thinking", thinking: "let me think", signature: "sig" },
          { type: "thinking", thinking: "unsigned", signature: "" },
        ],
      },
    ]);
    expect(messages[1].content).toEqual([
      { reasoningContent: { reasoningText: { text: "let me think", signature: "sig" } } },
      { text: "a" },
    ]);
  });
});

describe("AWSBedrockService: attachments", () => {
  let dir: string;
  const file = (name: string, bytes: Buffer | string) => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, bytes);
    return filePath;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bedrock-attachments-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads a file through one descriptor, and refuses missing, empty, oversized and non-regular files", () => {
    expect(readAttachment(file("a.txt", "hello"), 10)?.toString()).toBe("hello");
    expect(readAttachment(path.join(dir, "missing.txt"), 10)).toBeNull();
    expect(readAttachment(file("empty.txt", ""), 10)).toBeNull();
    expect(readAttachment(file("big.txt", "x".repeat(11)), 10)).toBeNull();
    fs.mkdirSync(path.join(dir, "folder"));
    expect(readAttachment(path.join(dir, "folder"), 10)).toBeNull();
  });

  it("adds the session's images and documents to the latest user turn, skipping what it cannot send", () => {
    const svc = createService();
    svc.chatState.files = [
      { path: file("shot.png", Buffer.from("png-bytes")), mimetype: "image/png" },
      { path: file("Q3 report (final)!.pdf", Buffer.from("%PDF-1.7")), mimetype: "application/pdf", filename: "Q3 report (final)!.pdf" },
      { path: file("huge.png", Buffer.alloc(3_750_001)), mimetype: "image/png" },
      { path: path.join(dir, "gone.pdf"), mimetype: "application/pdf" },
      { path: file("archive.zip", "zip"), mimetype: "application/zip" },
    ];
    const [message] = svc.convertHistoryToConverseFormat([{ role: "user", content: "summarise these" }]);
    expect(message.content).toHaveLength(3);
    expect(message.content[0]).toEqual({ text: "summarise these" });
    expect(message.content[1].image.format).toBe("png");
    expect(Buffer.from(message.content[1].image.source.bytes).toString()).toBe("png-bytes");
    expect(message.content[2].document).toMatchObject({ format: "pdf", name: "Q3 report (final)" });
  });
});

describe("AWSBedrockService: request", () => {
  const userTurn = [{ role: "user", content: [{ text: "hi" }] }];

  it("sends the system prompt, the tools and a default output limit", () => {
    const svc = createService();
    const input = svc.buildConverseInput(userTurn, persona);
    expect(input.modelId).toBe("test.unknown-model-v1:0");
    expect(input.system).toEqual([{ text: "You are helpful." }]);
    expect(input.inferenceConfig).toEqual({ maxTokens: 4096 });
    expect(input.toolConfig.tools).toEqual([
      {
        toolSpec: {
          name: "get_weather",
          description: "Weather for a city",
          inputSchema: { json: WEATHER_TOOL.function.parameters },
        },
      },
    ]);
    expect(input).not.toHaveProperty("additionalModelRequestFields");
  });

  it("gives Claude models a larger default limit and honours the persona's", () => {
    expect(createService("eu.anthropic.claude-test").buildConverseInput(userTurn, persona).inferenceConfig.maxTokens).toBe(16000);
    expect(
      createService().buildConverseInput(userTurn, { ...persona, modelConfig: { maxTokens: 900 } }).inferenceConfig.maxTokens,
    ).toBe(900);
  });

  it("sends sampling only when asked for and not refused", () => {
    const withPersonaTemp = { ...persona, modelConfig: { temperature: 0.3 } };
    // A persona default alone is not sent to a model the registry does not vouch for.
    expect(createService().buildConverseInput(userTurn, withPersonaTemp).inferenceConfig).not.toHaveProperty("temperature");
    // An explicit caller value is.
    expect(createService().buildConverseInput(userTurn, persona, { temperature: 0.2 }).inferenceConfig.temperature).toBe(0.2);
    // Except to a Claude family that rejects it.
    expect(
      createService("eu.anthropic.claude-sonnet-5-5").buildConverseInput(userTurn, persona, { temperature: 0.2 }).inferenceConfig,
    ).not.toHaveProperty("temperature");
    // And a registry model that declares support gets the persona default.
    const svc = createService();
    svc.findModelConfig = () => ({ sampling: { temperature: true } });
    expect(svc.buildConverseInput(userTurn, withPersonaTemp).inferenceConfig.temperature).toBe(0.3);
  });

  it("replaces the tools with a forced schema tool for structured output", () => {
    const svc = createService();
    const schema = { type: "object", properties: { answer: { type: "string" } } };
    const input = svc.buildConverseInput(userTurn, persona, { structuredOutput: { schema, name: "result" } });
    expect(input.toolConfig).toEqual({
      tools: [{ toolSpec: { name: "result", description: expect.any(String), inputSchema: { json: schema } } }],
      toolChoice: { tool: { name: "result" } },
    });
  });

  it("sends no tools for toolChoice none and rewrites earlier tool blocks as text", () => {
    const svc = createService();
    const messages = [
      { role: "user", content: [{ text: "weather?" }] },
      { role: "assistant", content: [{ toolUse: { toolUseId: "t1", name: "get_weather", input: { city: "Oslo" } } }] },
      { role: "user", content: [{ toolResult: { toolUseId: "t1", content: [{ text: "3C" }] } }, { text: "thanks, summarise" }] },
    ];
    const input = svc.buildConverseInput(messages, persona, { toolChoice: "none" });
    expect(input).not.toHaveProperty("toolConfig");
    expect(input.messages[1].content).toEqual([{ text: '[Called tool get_weather with {"city":"Oslo"}]' }]);
    expect(input.messages[2].content).toEqual([{ text: "[Tool result: 3C]" }, { text: "thanks, summarise" }]);
  });

  it("enables thinking for a Claude model the registry marks adaptive, and keeps reasoning blocks", () => {
    const svc = createService("eu.anthropic.claude-opus-test");
    svc.findModelConfig = () => ({ thinking: { mode: "adaptive" } });
    const messages = [
      { role: "user", content: [{ text: "q" }] },
      { role: "assistant", content: [{ reasoningContent: { reasoningText: { text: "r", signature: "s" } } }, { text: "a" }] },
      { role: "user", content: [{ text: "q2" }] },
    ];
    const input = svc.buildConverseInput(messages, { ...persona, modelConfig: { temperature: 0.5 } }, { temperature: 0.5 });
    expect(input.additionalModelRequestFields).toEqual({ thinking: { type: "adaptive" } });
    expect(input.inferenceConfig).not.toHaveProperty("temperature");
    expect(input.messages[1].content[0]).toHaveProperty("reasoningContent");

    // Without thinking (e.g. a non-Claude model) the reasoning blocks are removed.
    const other = createService();
    other.findModelConfig = () => ({ thinking: { mode: "adaptive" } });
    const plain = other.buildConverseInput(messages, persona);
    expect(plain).not.toHaveProperty("additionalModelRequestFields");
    expect(plain.messages[1].content).toEqual([{ text: "a" }]);
  });

  it("passes raw provider config through as additional model request fields", () => {
    const input = createService().buildConverseInput(userTurn, persona, { raw: { top_k: 20 } });
    expect(input.additionalModelRequestFields).toEqual({ top_k: 20 });
  });
});

describe("AWSBedrockService: compaction summaries", () => {
  it("sends the transcript's compaction summaries in the system prompt", () => {
    // Converse takes the system prompt as a request field and every system turn is dropped
    // from the history, so a summary stored as a system turn never reached the model.
    const svc = createService();
    const summary = "[Conversation Compaction Summary - 2026-12-14T15:14:46Z]\n\nThe user is debugging the back button.";
    svc.chatState.history = [
      { role: "system", content: "persona prompt row" },
      { role: "system", content: summary },
      { role: "user", content: "status?" },
    ];
    const input = svc.buildConverseInput([{ role: "user", content: [{ text: "status?" }] }], persona);
    expect(input.system).toEqual([{ text: `You are helpful.\n\n${summary}` }]);
    expect(input.messages).toEqual([{ role: "user", content: [{ text: "status?" }] }]);
  });
});

describe("AWSBedrockService: non-streaming turn", () => {
  it("runs the tools the model asks for and returns its final answer with summed usage", async () => {
    const svc = createService();
    const send = sendWith(
      svc,
      {
        output: {
          message: {
            role: "assistant",
            content: [{ text: "Checking." }, { toolUse: { toolUseId: "t1", name: "get_weather", input: { city: "Oslo" } } }],
          },
        },
        stopReason: "tool_use",
        usage: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 50 },
      },
      textResponse("It is 21 degrees in Oslo.", { inputTokens: 120, cacheWriteInputTokens: 30, outputTokens: 10 }),
    );

    const completion = await svc.getAIResponse("weather in Oslo?", "user", "m1");

    expect(svc.macroService.executeTool).toHaveBeenCalledWith("get_weather", { city: "Oslo" }, svc.chatState);
    const secondRequest = send.mock.calls[1][0].input;
    expect(secondRequest.messages.at(-1)).toEqual({
      role: "user",
      content: [{ toolResult: { toolUseId: "t1", content: [{ text: '{"temperature":21}' }], status: "success" } }],
    });
    expect(completion.choices[0].message.content).toBe("It is 21 degrees in Oslo.");
    expect(completion.choices[0].finish_reason).toBe("end_turn");
    // The loop already ran the tool: it must not come back as a pending call,
    // or the caller would run it again. It is kept as a record instead.
    expect(completion.choices[0].message.tool_calls).toEqual([]);
    expect((completion.choices[0].message as any).executed_tool_calls).toEqual([
      { id: "t1", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' }, status: "completed" },
    ]);
    // Cost figures are summed over both requests; the conversation's size is the last request.
    expect(completion.usage).toEqual({
      promptTokens: 300,
      completionTokens: 30,
      totalTokens: 330,
      cacheHitTokens: 50,
      cacheMissTokens: 250,
      cacheWriteTokens: 30,
      contextTokens: 160,
    });
  });

  it("says so when the model stops at its output limit", async () => {
    const svc = createService();
    sendWith(svc, { output: { message: { role: "assistant", content: [] } }, stopReason: "max_tokens" });
    const completion = await svc.getAIResponse("summarise", "user");
    expect(completion.choices[0].finish_reason).toBe("max_tokens");
    expect(completion.choices[0].message.content).toMatch(/reached its output limit/);
  });

  it("runs a non-streaming tool continuation on the server and reports no pending calls", async () => {
    const svc = createService();
    svc.chatState.history = [
      { role: "user", content: "weather?" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } }] },
      { role: "tool", content: "", tool_results: [{ tool_call_id: "c1", content: "3C" }] },
    ];
    sendWith(
      svc,
      {
        output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "c2", name: "get_weather", input: { city: "Rome" } } }] } },
        stopReason: "tool_use",
      },
      textResponse("Oslo 3C, Rome 21C."),
    );
    const completion = await svc.getAIResponse("", "tool");
    expect(svc.macroService.executeTool).toHaveBeenCalledTimes(1);
    expect(completion.choices[0].message.tool_calls).toEqual([]);
    expect((completion.choices[0].message as any).executed_tool_calls.map((c: any) => c.id)).toEqual(["c2"]);
  });

  it("does not list a tool call cut off at the output limit as executed", async () => {
    const svc = createService();
    sendWith(
      svc,
      {
        output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "t1", name: "get_weather", input: { city: "Oslo" } } }] } },
        stopReason: "tool_use",
      },
      {
        output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "t2", name: "get_weather", input: {} } }] } },
        stopReason: "max_tokens",
      },
    );
    const completion = await svc.getAIResponse("weather?", "user");
    expect(svc.macroService.executeTool).toHaveBeenCalledTimes(1);
    expect((completion.choices[0].message as any).executed_tool_calls.map((c: any) => c.id)).toEqual(["t1"]);
    expect(completion.choices[0].message.tool_calls).toEqual([]);
  });

  it("reports a failed tool to the model as an error result", async () => {
    const svc = createService();
    svc.macroService.executeTool = jest.fn(async () => {
      throw new Error("city not found");
    });
    const send = sendWith(
      svc,
      {
        output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "t1", name: "get_weather", input: {} } }] } },
        stopReason: "tool_use",
      },
      textResponse("Sorry."),
    );
    await svc.getAIResponse("weather?", "user");
    const result = send.mock.calls[1][0].input.messages.at(-1).content[0].toolResult;
    expect(result.status).toBe("error");
    expect(result.content[0].text).toMatch(/city not found/);
  });

  it("returns the forced schema tool's input as the structured answer", async () => {
    const svc = createService();
    sendWith(svc, {
      output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "s1", name: "result", input: { answer: "42" } } }] } },
      stopReason: "tool_use",
    });
    const completion = await svc.getAIResponse("q", "user", undefined, {
      structuredOutput: { schema: { type: "object" }, name: "result" },
    });
    expect(JSON.parse(completion.choices[0].message.content)).toEqual({ answer: "42" });
    expect(svc.macroService.executeTool).not.toHaveBeenCalled();
    // The schema tool is the answer, not a call that ran.
    expect((completion.choices[0].message as any).executed_tool_calls).toBeUndefined();
  });

  it("stops at the conversation's tool budget and marks the turn truncated", async () => {
    const svc = createService();
    svc.chatState.maxToolIterations = 2;
    const toolTurn = {
      output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "t", name: "get_weather", input: {} } }] } },
      stopReason: "tool_use",
    };
    const send = sendWith(svc, toolTurn, toolTurn, toolTurn);
    const completion = await svc.getAIResponse("loop", "user");
    expect(send).toHaveBeenCalledTimes(2);
    expect(completion.choices[0].finish_reason).toBe(TOOL_LOOP_TRUNCATED_FINISH_REASON);
  });

  it("does not add the user's message twice when the turn is retried", async () => {
    // chat() retries getAIResponse after a failed attempt that already added the turn.
    const svc = createService();
    const send = sendWith(svc, Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" }), textResponse("two"));
    await expect(svc.getAIResponse("hello", "user")).rejects.toThrow("Rate exceeded");
    await svc.getAIResponse("hello", "user");
    expect(svc.chatState.history.filter((h: any) => h.role === "user")).toHaveLength(1);
    expect(send.mock.calls[1][0].input.messages[0].content).toEqual([{ text: "hello" }]);
  });

  it("REPRODUCTION: keeps a turn whose text repeats an earlier saved turn", async () => {
    // A send failed after its turn was saved, and the user sent the same text again. The
    // conversation service leaves the in-flight turn out of the loaded history and the provider
    // adds it. Matching by text dropped it, so this request carried two copies and the next
    // turn, loaded from the store, three: a changed prefix under the reply's thinking block.
    const svc = createService();
    svc.chatState.history = [{ id: new ObjectId(), role: "user", content: "What is your purpose?" }];
    const send = sendWith(svc, textResponse("I'm Reactor."));
    await svc.getAIResponse("What is your purpose?", "user");
    expect(send.mock.calls[0][0].input.messages[0].content).toEqual([
      { text: "What is your purpose?" },
      { text: "What is your purpose?" },
    ]);
  });
});

describe("AWSBedrockService: streaming turn", () => {
  async function* events(list: any[]) {
    for (const event of list) yield event;
  }

  it("streams text, reasoning and tool calls, hands the whole turn back to be saved, and reads usage", async () => {
    const svc = createService();
    svc.streamingMode = StreamingMode.SSE;
    const update = jest
      .spyOn(ReactorConversationModel, "findOneAndUpdate")
      .mockReturnValue({ exec: async () => ({}) } as any);
    sendWith(svc, {
      stream: events([
        { messageStart: { role: "assistant" } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: "thinking" } } } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { signature: "sig" } } } },
        { contentBlockStop: { contentBlockIndex: 0 } },
        { contentBlockDelta: { contentBlockIndex: 1, delta: { text: "Let me " } } },
        { contentBlockDelta: { contentBlockIndex: 1, delta: { text: "check." } } },
        { contentBlockStop: { contentBlockIndex: 1 } },
        { contentBlockStart: { contentBlockIndex: 2, start: { toolUse: { toolUseId: "t9", name: "get_weather" } } } },
        { contentBlockDelta: { contentBlockIndex: 2, delta: { toolUse: { input: '{"city":' } } } },
        { contentBlockDelta: { contentBlockIndex: 2, delta: { toolUse: { input: '"Oslo"}' } } } },
        { contentBlockStop: { contentBlockIndex: 2 } },
        { messageStop: { stopReason: "tool_use" } },
        { metadata: { usage: { inputTokens: 40, outputTokens: 12 } } },
      ]),
    });

    const completion = await svc.getAIResponse("weather?", "user", "msg-1");

    const sent = svc.streamingTransportManager.sendEventToSession.mock.calls.map((c: any[]) => c[1]);
    const types = sent.map((e: any) => e.type);
    expect(types).toEqual(expect.arrayContaining(["reasoning", "token", "tool_call", "complete"]));
    expect(types.at(-1)).toBe("complete");
    expect(sent.every((e: any) => e.messageId === "msg-1")).toBe(true);

    expect(svc.macroService.executeTool).not.toHaveBeenCalled(); // the client runs tools on SSE turns
    // The service saves nothing itself: a write to the embedded history is
    // stripped by the message store, which lost every tool-calling turn.
    // ReactorConversationService saves the returned turn instead.
    expect(update).not.toHaveBeenCalled();
    expect((completion as any).__persisted).toBeUndefined();
    expect(completion.choices[0].message.tool_calls).toEqual([
      { id: "t9", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } },
    ]);
    expect((completion.choices[0].message as any).thinking_blocks).toEqual([
      { type: "thinking", thinking: "thinking", signature: "sig" },
    ]);
    expect((completion as any).reasoning).toBe("thinking");

    // One tool_call event per call, sent once its arguments are complete, not
    // yet run (isComplete false), and before the completion event. No
    // argument-less start event (it showed as a blank call).
    const toolEvents = sent.filter((e: any) => e.type === "tool_call");
    expect(toolEvents.map((e: any) => e.data)).toEqual([
      { id: "t9", name: "get_weather", arguments: '{"city":"Oslo"}', isComplete: false, result: undefined },
    ]);
    expect(types.indexOf("tool_call")).toBeLessThan(types.indexOf("complete"));
    expect(completion.choices[0].message.content).toBe("Let me check.");
    expect(completion.choices[0].finish_reason).toBe("tool_use");
    expect(completion.usage).toMatchObject({ promptTokens: 40, completionTokens: 12, totalTokens: 52, contextTokens: 52 });
    update.mockRestore();
  });

  it("leaves tool calls to the conversation service in AUTO mode: no tool_call or completion event", async () => {
    const svc = createService();
    svc.streamingMode = StreamingMode.SSE;
    svc.chatState.toolApprovalMode = "auto"; // ToolApprovalMode.AUTO
    sendWith(svc, {
      stream: events([
        { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: "a1", name: "get_weather" } } } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"city":"Oslo"}' } } } },
        { contentBlockStop: { contentBlockIndex: 0 } },
        { messageStop: { stopReason: "tool_use" } },
      ]),
    });
    const completion = await svc.getAIResponse("weather?", "user");
    const types = svc.streamingTransportManager.sendEventToSession.mock.calls.map((c: any[]) => c[1].type);
    expect(types).not.toContain("tool_call");
    expect(types).not.toContain("complete");
    expect(completion.choices[0].message.tool_calls.map((c: any) => c.id)).toEqual(["a1"]);
  });

  it("streams a tool continuation instead of running tools on the server", async () => {
    const svc = createService();
    svc.streamingMode = StreamingMode.SSE;
    svc.chatState.history = [
      { role: "user", content: "weather in Oslo and Rome?" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } }] },
      { role: "tool", content: "", tool_results: [{ tool_call_id: "c1", content: "3C" }] },
    ];
    const update = jest
      .spyOn(ReactorConversationModel, "findOneAndUpdate")
      .mockReturnValue({ exec: async () => ({}) } as any);
    const send = sendWith(svc, {
      stream: events([
        { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: "c2", name: "get_weather" } } } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"city":"Rome"}' } } } },
        { contentBlockStop: { contentBlockIndex: 0 } },
        { messageStop: { stopReason: "tool_use" } },
      ]),
    });

    const completion = await svc.getAIResponse("", "tool", "m2");

    // The client runs the next tool (with the user's approval), not the server.
    expect(svc.macroService.executeTool).not.toHaveBeenCalled();
    const request = send.mock.calls[0][0].input;
    expect(request.messages.at(-1)).toEqual({
      role: "user",
      content: [{ toolResult: { toolUseId: "c1", content: [{ text: "3C" }], status: "success" } }],
    });
    expect(completion.choices[0].message.tool_calls.map((c: any) => c.id)).toEqual(["c2"]);
    expect(update).not.toHaveBeenCalled();
    expect((completion as any).__persisted).toBeUndefined();
    update.mockRestore();
  });

  it("pairs a tool result saved before the turn that asked for it", async () => {
    const svc = createService();
    svc.streamingMode = StreamingMode.SSE;
    // The client stored the result before the conversation service stored the asking turn.
    svc.chatState.history = [
      { role: "user", content: "weather in Oslo?" },
      { role: "tool", content: "", tool_call_id: "c1", tool_results: [{ tool_call_id: "c1", content: "3C" }] },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } }] },
    ];
    const send = sendWith(svc, { stream: events([{ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "3C." } } }]) });
    await svc.getAIResponse("", "tool");
    const messages = send.mock.calls[0][0].input.messages;
    expect(messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(messages[1].content[0].toolUse.toolUseId).toBe("c1");
    expect(messages[2].content[0].toolResult.toolUseId).toBe("c1");
  });

  it("nudges a continuation whose tool results were dropped instead of sending an empty message", async () => {
    const svc = createService();
    svc.streamingMode = StreamingMode.SSE;
    svc.chatState.history = [{ role: "user", content: "hi" }, { role: "assistant", content: "Hello." }];
    const send = sendWith(svc, { stream: events([{ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Done." } } }]) });
    await svc.getAIResponse("", "tool");
    expect(send.mock.calls[0][0].input.messages.at(-1)).toEqual({ role: "user", content: [{ text: "Continue." }] });
  });

  it("streams Nova's inline <thinking> text as reasoning, not as the answer", async () => {
    const svc = createService("eu.amazon.nova-micro-v1:0");
    svc.streamingMode = StreamingMode.SSE;
    sendWith(svc, {
      stream: events([
        { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "<thin" } } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "king>no tools needed</thinking>\n\nHel" } } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "lo!" } } },
        { messageStop: { stopReason: "end_turn" } },
      ]),
    });
    const completion = await svc.getAIResponse("hi", "user");
    const sent = svc.streamingTransportManager.sendEventToSession.mock.calls.map((c: any[]) => c[1]);
    const tokens = sent.filter((e: any) => e.type === "token").map((e: any) => e.data.delta ?? e.data.content).join("");
    expect(tokens).not.toMatch(/thinking/);
    expect(sent.some((e: any) => e.type === "reasoning")).toBe(true);
    expect(completion.choices[0].message.content).toBe("Hello!");
    expect((completion.choices[0].message as any).thinking).toBe("no tools needed");
  });

  it("removes Nova's inline <thinking> text from a non-streamed answer", async () => {
    const svc = createService("eu.amazon.nova-pro-v1:0");
    sendWith(svc, textResponse("<thinking>easy</thinking>\n\nIt is 21 degrees."));
    const completion = await svc.getAIResponse("q", "user");
    expect(completion.choices[0].message.content).toBe("It is 21 degrees.");
    expect((completion.choices[0].message as any).thinking).toBe("easy");
  });

  it("raises an exception event from the stream", async () => {
    const svc = createService();
    svc.streamingMode = StreamingMode.SSE;
    const failure = Object.assign(new Error("throttled"), { name: "ThrottlingException" });
    sendWith(svc, { stream: events([{ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "a" } } }, { throttlingException: failure }]) });
    await expect(svc.getAIResponse("q", "user")).rejects.toBe(failure);
  });
});

describe("AWSBedrockService: replayed thinking blocks", () => {
  // The message Bedrock returned for a Claude Opus 5.5 turn whose earlier transcript changed.
  const bindingError = () =>
    Object.assign(
      new Error(
        "The model returned the following errors: messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to \"drop_block\". That setting requires the `thinking-binding-controls-2026-08-01` value in the `anthropic-beta` header. This request has content before this block that was not present when it was created, first at `messages.0.content.0`.",
      ),
      { name: "ValidationException", $metadata: { httpStatusCode: 400 } },
    );

  const thinking = (thought: string) => [{ type: "thinking", thinking: thought, signature: `sig-${thought}` }];

  function claudeService() {
    const svc = createService("eu.anthropic.claude-opus-test");
    svc.findModelConfig = () => ({ thinking: { mode: "adaptive" } });
    return svc;
  }

  /** A fake send that records each request's messages as sent, before later changes. */
  function recordingSend(svc: any, ...responses: any[]) {
    const sent: any[] = [];
    const send = jest.fn(async (command: any) => {
      sent.push(JSON.parse(JSON.stringify(command.input.messages)));
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    });
    svc.bedrockClient = { send };
    return { send, sent };
  }

  const reasoningOf = (messages: any[]) =>
    messages.map((m: any) => (m.content || []).filter((b: any) => b.reasoningContent).length);

  it("recognises Bedrock's refusal of a replayed thinking block, and nothing else", () => {
    const { isThinkingBindingError } = jest.requireActual("../bedrockClient");
    expect(isThinkingBindingError(bindingError())).toBe(true);
    expect(
      isThinkingBindingError(Object.assign(new Error("messages.3.content.0: Invalid `data` in `redacted_thinking` block"), { name: "ValidationException" })),
    ).toBe(true);
    expect(isThinkingBindingError(Object.assign(new Error("model id is invalid"), { name: "ValidationException" }))).toBe(false);
    expect(isThinkingBindingError(Object.assign(new Error("bound to a different conversation"), { name: "ThrottlingException" }))).toBe(false);
  });

  it("retries without the earlier turns' reasoning and answers the turn", async () => {
    const svc = claudeService();
    svc.chatState.history = [
      { role: "user", content: "What is your purpose?" },
      { role: "assistant", content: "I'm Reactor.", thinking_blocks: thinking("t1") },
    ];
    const { send, sent } = recordingSend(svc, bindingError(), textResponse("Here is the artifact."));
    const completion = await svc.getAIResponse("Create a sample artifact", "user");
    expect(send).toHaveBeenCalledTimes(2);
    expect(reasoningOf(sent[0])).toEqual([0, 1, 0]);
    expect(reasoningOf(sent[1])).toEqual([0, 0, 0]);
    expect(sent[1][1].content).toEqual([{ text: "I'm Reactor." }]);
    expect(completion.choices[0].message.content).toBe("Here is the artifact.");
    expect(svc.context.warn).toHaveBeenCalledWith(
      expect.stringMatching(/retrying without the reasoning of earlier turns/),
      expect.objectContaining({ error: expect.stringMatching(/bound to a different conversation/) }),
      expect.any(String),
    );
  });

  it("keeps the current tool round's reasoning, and the removal, for the rest of the loop", async () => {
    const svc = claudeService();
    svc.chatState.history = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello.", thinking_blocks: thinking("t1") },
    ];
    const toolTurn = {
      output: {
        message: {
          role: "assistant",
          content: [
            { reasoningContent: { reasoningText: { text: "need weather", signature: "sig-t2" } } },
            { toolUse: { toolUseId: "c1", name: "get_weather", input: { city: "Oslo" } } },
          ],
        },
      },
      stopReason: "tool_use",
      usage: { inputTokens: 10, outputTokens: 5 },
    };
    const { sent } = recordingSend(svc, bindingError(), toolTurn, textResponse("3C in Oslo."));
    await svc.getAIResponse("weather in Oslo?", "user");
    expect(sent).toHaveLength(3);
    // The retry and the next round of the loop leave out the earlier turn's reasoning,
    // and the next round sends the reasoning that came with its tool call.
    expect(reasoningOf(sent[1])).toEqual([0, 0, 0]);
    expect(reasoningOf(sent[2])).toEqual([0, 0, 0, 1, 0]);
  });

  it("drops all reasoning when the earlier turns were not the cause, and stops there", async () => {
    const svc = claudeService();
    svc.streamingMode = StreamingMode.SSE;
    // A continuation: the current tool round's reasoning is replayed with its call.
    svc.chatState.history = [
      { role: "user", content: "weather in Oslo?" },
      {
        role: "assistant",
        content: "",
        thinking_blocks: thinking("t1"),
        tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } }],
      },
      { role: "tool", content: "", tool_call_id: "c1", tool_results: [{ tool_call_id: "c1", content: "3C" }] },
    ];
    async function* events(list: any[]) {
      for (const event of list) yield event;
    }
    const { send, sent } = recordingSend(
      svc,
      bindingError(),
      { stream: events([{ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "3C." } } }]) },
    );
    await svc.getAIResponse("", "tool");
    expect(send).toHaveBeenCalledTimes(2);
    expect(reasoningOf(sent[0])).toEqual([0, 1, 0]);
    expect(reasoningOf(sent[1])).toEqual([0, 0, 0]);

    // Refused with nothing left to remove: the error stands.
    const plain = claudeService();
    const again = recordingSend(plain, bindingError());
    await expect(plain.getAIResponse("hi", "user")).rejects.toThrow(/bound to a different conversation/);
    expect(again.send).toHaveBeenCalledTimes(1);
  });
});

describe("AWSBedrockService: chat retries and errors", () => {
  beforeEach(() => jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] }));
  afterEach(() => jest.useRealTimers());

  const prepared = () => {
    const svc = createService();
    svc.persistChatState = jest.fn(async () => undefined);
    return svc;
  };

  it("retries a throttled request and returns the answer", async () => {
    const svc = prepared();
    const send = sendWith(svc, Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" }), textResponse("ok"));
    const pending = svc.chat({ personaId: "p1", chatSessionId: svc.chatState.id, message: "hi" });
    await jest.runAllTimersAsync();
    const completion = await pending;
    expect(send).toHaveBeenCalledTimes(2);
    expect(completion.choices[0].message.content).toBe("ok");
  });

  it("does not retry a credential error and explains it", async () => {
    const svc = prepared();
    svc.connectionSettings = { region: "eu-central-1", profile: "bedrock" };
    const send = sendWith(svc, Object.assign(new Error("The SSO session has expired"), { name: "CredentialsProviderError" }));
    await expect(svc.chat({ personaId: "p1", chatSessionId: svc.chatState.id, message: "hi" })).rejects.toThrow(
      /Could not load AWS credentials for Amazon Bedrock \(eu-central-1\)/,
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("names the provider to sign in to when its SSO session has expired", async () => {
    // The chat offers an in-app AWS sign-in from this. Without an SSO profile there is
    // nothing to sign in to, so no hint.
    const awsDir = path.join(tempHome, ".aws");
    fs.mkdirSync(awsDir);
    fs.writeFileSync(
      path.join(awsDir, "config"),
      "[profile bedrock]\nsso_session = corp\n[sso-session corp]\nsso_start_url = https://corp.awsapps.com/start\nsso_region = eu-central-1\n",
    );
    try {
      const expired = () => Object.assign(new Error("Token is expired."), { name: "CredentialsProviderError" });
      const svc = prepared();
      svc.providerId = "bedrock-eu";
      svc.connectionSettings = { region: "eu-central-1", profile: "bedrock" };
      sendWith(svc, expired());
      const error = await svc.chat({ personaId: "p1", chatSessionId: svc.chatState.id, message: "hi" }).catch((e: any) => e);
      expect(error.meta).toEqual({ signIn: { providerId: "bedrock-eu", method: "AWS_SSO" } });
      expect(error.message).toMatch(/sign in to AWS again from Reactory/);

      const keys = prepared();
      keys.providerId = "bedrock-eu";
      keys.connectionSettings = { region: "eu-central-1", profile: "static-keys" };
      sendWith(keys, expired());
      const plain = await keys.chat({ personaId: "p1", chatSessionId: keys.chatState.id, message: "hi" }).catch((e: any) => e);
      expect(plain.meta).toEqual({});
    } finally {
      fs.rmSync(awsDir, { recursive: true, force: true });
    }
  });

  it("does not retry a validation error", async () => {
    const svc = prepared();
    const send = sendWith(svc, Object.assign(new Error("model id is invalid"), { name: "ValidationException", $metadata: { httpStatusCode: 400 } }));
    await expect(svc.chat({ personaId: "p1", chatSessionId: svc.chatState.id, message: "hi" })).rejects.toThrow(
      /ValidationException: model id is invalid/,
    );
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("AWSBedrockService: client set-up", () => {
  beforeEach(() => mockGetClient.mockReset().mockReturnValue({ send: jest.fn() }));

  it("takes region, profile and role from the provider's registry entry", async () => {
    const svc: any = new AWSBedrockService({}, makeContext());
    svc.providerService = {
      getProvider: jest.fn(async () => ({
        id: "Bedrock-EU",
        aws: { region: "eu-central-1", profile: "bedrock", roleArn: "arn:aws:iam::123456789012:role/r" },
      })),
    };
    await svc.initializeClient({ ...persona, providerId: "bedrock-eu", modelId: "eu.amazon.nova-pro-v1:0" });
    expect(mockGetClient).toHaveBeenCalledWith({
      region: "eu-central-1",
      profile: "bedrock",
      roleArn: "arn:aws:iam::123456789012:role/r",
    });
    expect(svc.modelId).toBe("eu.amazon.nova-pro-v1:0");
  });

  it("refuses a provider without a region and a persona without a model", async () => {
    const saved = { region: process.env.AWS_REGION, def: process.env.AWS_DEFAULT_REGION, model: process.env.AWS_BEDROCK_MODEL_ID };
    delete process.env.AWS_REGION;
    delete process.env.AWS_DEFAULT_REGION;
    delete process.env.AWS_BEDROCK_MODEL_ID;
    try {
      const svc: any = new AWSBedrockService({}, makeContext());
      svc.providerService = { getProvider: jest.fn(async () => ({ id: "b" })) };
      await expect(svc.initializeClient({ ...persona, modelId: "m" })).rejects.toThrow(/no AWS region/);

      svc.providerService = { getProvider: jest.fn(async () => ({ id: "b", aws: { region: "eu-central-1" } })) };
      await expect(svc.initializeClient({ ...persona, modelId: "" })).rejects.toThrow(/No model selected/);
    } finally {
      if (saved.region !== undefined) process.env.AWS_REGION = saved.region;
      if (saved.def !== undefined) process.env.AWS_DEFAULT_REGION = saved.def;
      if (saved.model !== undefined) process.env.AWS_BEDROCK_MODEL_ID = saved.model;
    }
  });
});

describe('registry-resolved thinking preferences', () => {
  const turn: any = [{ role: 'user', content: [{ text: 'hello' }] }];
  it('forwards resolved effort instead of YAML effort', () => {
    const result = createService('eu.anthropic.claude-test').buildConverseInput(turn, persona, {
      resolvedThinking: { thinking: { type: 'adaptive' }, output_config: { effort: 'low' } },
    });
    expect(result.additionalModelRequestFields.output_config.effort).toBe('low');
  });
  it('explicit off reaches wire and strips replayed reasoning', () => {
    const result = createService('eu.anthropic.claude-test').buildConverseInput(turn, persona, {
      resolvedThinking: { thinking: { type: 'disabled' } },
    });
    expect(result.additionalModelRequestFields.thinking.type).toBe('disabled');
  });
  it('database thinking none suppresses YAML family fallback', () => {
    const result = createService('eu.anthropic.claude-test').buildConverseInput(turn, persona, { modelThinking: { mode: 'none' } });
    expect(result.additionalModelRequestFields).toBeUndefined();
  });
  it('does not silently combine explicit thinking with forced tools', () => {
    expect(() => createService('eu.anthropic.claude-test').buildConverseInput(turn, persona, {
      toolChoice: { name: 'get_weather' }, resolvedThinking: { thinking: { type: 'adaptive' } },
    })).toThrow(/forced tool/);
  });
});

describe('effective snapshot output budget', () => {
  it('uses the resolved output ceiling rather than the cached YAML default', () => {
    const result = createService('eu.anthropic.claude-test').buildConverseInput([{role:'user',content:[{text:'hello'}]}], persona, {
      maxTokens: 64000,
      resolvedThinking: { thinking: { type: 'enabled', budget_tokens: 20000 } },
    });
    expect(result.inferenceConfig.maxTokens).toBe(64000);
    expect(result.additionalModelRequestFields.thinking.budget_tokens).toBe(20000);
  });
  it('last-mile validation rejects a resolved budget larger than the actual wire ceiling', () => {
    expect(() => createService('eu.anthropic.claude-test').buildConverseInput([{role:'user',content:[{text:'hello'}]}], persona, {
      maxTokens: 16000, resolvedThinking: { thinking: { type: 'enabled', budget_tokens: 20000 } },
    })).toThrow(/final output limit/);
  });
});
test('frozen empty thinking allows forced output on a model without thinking',()=>{
 const result=createService('amazon.test').buildConverseInput([{role:'user',content:[{text:'hello'}]}],persona,{toolChoice:{name:'get_weather'},modelThinking:{mode:'none'},resolvedThinking:{}});
 expect(result.toolConfig.toolChoice).toEqual({tool:{name:'get_weather'}});
 expect(result.additionalModelRequestFields).toBeUndefined();
});

describe('AWSBedrockService: GPT thinking levels', () => {
  const question = [{ role: 'user', content: [{ text: 'q' }] }];
  const claudeTurn = { role: 'assistant', content: [{ reasoningContent: { reasoningText: { text: 't', signature: 's' } } }, { text: 'a' }] };

  it('sends the level beside the tools, and no reasoning of another model', () => {
    const resolvedThinking = { reasoning: { effort: 'low', summary: 'auto' } };
    const messages = [...question, claudeTurn, ...question];
    const input = createService('global.openai.gpt-6-luna').buildConverseInput(messages, persona, { resolvedThinking });
    expect(input.additionalModelRequestFields).toEqual(resolvedThinking);
    expect(input.toolConfig.tools).toHaveLength(1);
    expect(JSON.stringify(input.messages)).not.toContain('reasoningContent');
    // Claude still gets its own back.
    const claude = createService('eu.anthropic.claude-test').buildConverseInput(messages, persona, { resolvedThinking: { thinking: { type: 'adaptive' } } });
    expect(JSON.stringify(claude.messages)).toContain('reasoningContent');
  });

  // GPT-6 Luna returns summary text and an encrypted block (seen live).
  it.each([
    ['global.openai.gpt-6-luna', undefined],
    ['eu.anthropic.claude-test', [{ type: 'redacted_thinking', data: Buffer.from('opaque').toString('base64') }]],
  ])('%s: streams the reasoning, and stores the encrypted block only if it can be replayed', async (modelId, stored) => {
    const svc = createService(modelId);
    svc.streamingMode = StreamingMode.SSE;
    async function* events() {
      yield { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: 'Halve ten.' } } } };
      yield { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { redactedContent: Buffer.from('opaque') } } } };
      yield { contentBlockStop: { contentBlockIndex: 0 } };
      yield { contentBlockDelta: { contentBlockIndex: 1, delta: { text: '5' } } };
      yield { contentBlockStop: { contentBlockIndex: 1 } };
      yield { messageStop: { stopReason: 'end_turn' } };
    }
    sendWith(svc, { stream: events() });
    const completion = await svc.getAIResponse('q', 'user');
    expect(completion.reasoning).toBe('Halve ten.');
    expect(completion.choices[0].message.content).toBe('5');
    expect(completion.choices[0].message.thinking_blocks).toEqual(stored);
  });
});

describe("AWSBedrockService: structured output on Claude models that refuse a forced tool", () => {
  const modelId = "us.anthropic.claude-opus-5-5";
  const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };
  const structuredOutput = { schema, name: "result" };
  const textFormat = { type: "json_schema", structure: { jsonSchema: { schema: JSON.stringify(schema), name: "result" } } };
  const question = [{ role: "user", content: [{ text: "q" }] }];
  const resolvedThinking = { thinking: { type: "adaptive" }, output_config: { effort: "low" } };

  it("sends outputConfig.textFormat and no tools, and turns earlier tool blocks into text", () => {
    const input = createService(modelId).buildConverseInput([
      ...question,
      { role: "assistant", content: [{ toolUse: { toolUseId: "t1", name: "get_weather", input: {} } }] },
      { role: "user", content: [{ toolResult: { toolUseId: "t1", content: [{ text: "3C" }] } }, { text: "summarise" }] },
    ], persona, { structuredOutput });
    expect(input.outputConfig).toEqual({ textFormat });
    expect(input).not.toHaveProperty("toolConfig");
    expect(JSON.stringify(input.messages)).not.toMatch(/toolUse|toolResult/);
  });

  it("keeps thinking, with its effort beside the schema", () => {
    const input = createService(modelId).buildConverseInput(question, persona, { structuredOutput, resolvedThinking });
    expect(input.outputConfig).toEqual({ textFormat, effort: "low" });
    expect(input.additionalModelRequestFields).toEqual({ thinking: { type: "adaptive" } });
  });

  it("leaves effort where it was when there is no schema", () => {
    const input = createService(modelId).buildConverseInput(question, persona, { resolvedThinking });
    expect(input).not.toHaveProperty("outputConfig");
    expect(input.additionalModelRequestFields).toEqual(resolvedThinking);
  });

  it("asks for a tool chosen by name instead of forcing it, with thinking on", () => {
    const input = createService(modelId).buildConverseInput(question, persona, { toolChoice: { name: "get_weather" }, resolvedThinking });
    expect(input.toolConfig.toolChoice).toEqual({ auto: {} });
    expect(input.messages[0].content).toEqual([{ text: "q" }, { text: expect.stringContaining("`get_weather`") }]);
  });

  it("returns the text as the structured answer", async () => {
    const svc = createService(modelId);
    sendWith(svc, textResponse('{"answer":"42"}'));
    const completion = await svc.getAIResponse("q", "user", undefined, { structuredOutput });
    expect(JSON.parse(completion.choices[0].message.content)).toEqual({ answer: "42" });
  });

  it("streams the text as the structured answer", async () => {
    const svc = createService(modelId);
    svc.streamingMode = StreamingMode.SSE;
    sendWith(svc, { stream: (async function* () {
      yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: '{"answer"' } } };
      yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: ':"42"}' } } };
      yield { contentBlockStop: { contentBlockIndex: 0 } };
      yield { messageStop: { stopReason: "end_turn" } };
    })() });
    const completion = await svc.getAIResponse("q", "user", undefined, { structuredOutput });
    expect(JSON.parse(completion.choices[0].message.content)).toEqual({ answer: "42" });
  });
});
