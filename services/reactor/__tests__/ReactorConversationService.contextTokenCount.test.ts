import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import { ObjectId } from "mongodb";
import ReactorConversationService from "../ReactorConversationService";
import ReactorConversationModel from "../../../models/ReactorChatState";
import { StreamingMode } from "../types/streaming.types";

/**
 * The conversation's `tokenCount` is its context size, not what the turn cost.
 *
 * A provider-side tool loop makes one model request per round and sums the usage
 * of all of them. That sum is right for cost, budgets and telemetry, but it was
 * also written as the conversation's `tokenCount`: a 101-call loop summed to
 * 3,895,384 prompt tokens, the conversation was recorded at that size against a
 * 1,000,000 budget, and every later tool result was refused as over budget.
 * The size the model last saw is the last request's prompt + completion, which
 * such a provider reports as `usage.contextTokens`.
 */
describe("ReactorConversationService.contextTokensFromUsage", () => {
  const contextTokens = (response: any) => ReactorConversationService.contextTokensFromUsage(response);

  it("prefers the last request's size over the summed total", () => {
    expect(
      contextTokens({ usage: { promptTokens: 3_895_384, completionTokens: 9_000, totalTokens: 3_904_384, contextTokens: 61_250 } }),
    ).toBe(61_250);
  });

  it("uses totalTokens for a single request that reports no context size", () => {
    expect(contextTokens({ usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 } })).toBe(120);
    expect(contextTokens({ usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })).toBe(120);
  });

  it("does not take a provider loop's summed total as a size when it reports no context size", () => {
    // A loop completion lists the calls it executed: it made more than one request.
    const response = {
      choices: [{ message: { content: "done", tool_calls: [] as any[], executed_tool_calls: [{ id: "t1" }] } }],
      usage: { promptTokens: 3_895_384, completionTokens: 9_000, totalTokens: 3_904_384 },
    };
    expect(contextTokens(response)).toBeUndefined();
  });

  it("has nothing to say without usage", () => {
    expect(contextTokens({})).toBeUndefined();
    expect(contextTokens(undefined)).toBeUndefined();
  });
});

describe("ReactorConversationService.processAIResponse - tokenCount from the last request", () => {
  let service: any;
  let conversation: any;
  let recordUsage: jest.Mock;
  let increment: jest.Mock;

  const build = (usage: Record<string, any>, message: Record<string, any> = {}) => {
    conversation = {
      _id: new ObjectId(),
      personaId: "p1",
      user: new ObjectId(),
      providerId: "anthropic",
      modelId: "claude-test",
      use_case: "standalone",
      // 0 disables the auto-compaction branch, whose DB reads are not the subject here.
      maxTokens: 0,
    };

    jest.spyOn(ReactorConversationModel, "findOneAndUpdate").mockReturnValue({
      exec: async () => ({ _id: conversation._id, history: [] as any[] }),
    } as any);

    recordUsage = jest.fn(async () => ({}));
    increment = jest.fn();
    service = Object.create(ReactorConversationService.prototype);
    service.context = {
      user: { _id: new ObjectId() },
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
      telemetry: { increment, recordHistogram: jest.fn() },
      getService: jest.fn(() => ({ recordUsage })),
    };
    service.sessionLog = jest.fn();
    service.buildUsageAttribution = jest.fn(async () => ({}));
    service.mirrorPersistedAppend = jest.fn(async () => {});
    service.updateConversationTokenCount = jest.fn(async () => 0);
    service.scheduleGraphing = jest.fn();

    return {
      id: "cmpl_1",
      choices: [{ message: { role: "assistant", content: "done", tool_calls: [] as any[], ...message } }],
      usage,
    };
  };

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it("REPRODUCTION: records the last request's size, not a tool loop's summed usage", async () => {
    const response = build(
      { promptTokens: 3_895_384, completionTokens: 9_000, totalTokens: 3_904_384, contextTokens: 61_250 },
      { executed_tool_calls: [{ id: "t1", status: "completed" }] },
    );

    await service.processAIResponse(response, conversation, "", StreamingMode.NONE);

    expect(service.updateConversationTokenCount).toHaveBeenCalledWith(conversation._id.toString(), 61_250);
    // Cost and telemetry keep the summed figures.
    const [payload] = recordUsage.mock.calls[0] as any[];
    expect(payload.promptTokens).toBe(3_895_384);
    expect(payload.completionTokens).toBe(9_000);
    expect(increment).toHaveBeenCalledWith("reactor_tokens_total", 3_895_384, expect.objectContaining({ type: "prompt" }));
  });

  it("falls back to an estimate for a loop completion that reports no context size", async () => {
    const response = build(
      { promptTokens: 3_895_384, completionTokens: 9_000, totalTokens: 3_904_384 },
      { executed_tool_calls: [{ id: "t1", status: "completed" }] },
    );

    await service.processAIResponse(response, conversation, "", StreamingMode.NONE);

    expect(service.updateConversationTokenCount).toHaveBeenCalledWith(conversation._id.toString(), undefined);
  });

  it("still records a single request's total as the size", async () => {
    const response = build({ promptTokens: 100, completionTokens: 20, totalTokens: 120 });

    await service.processAIResponse(response, conversation, "hi", StreamingMode.NONE);

    expect(service.updateConversationTokenCount).toHaveBeenCalledWith(conversation._id.toString(), 120);
  });
});
