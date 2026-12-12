import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import { ObjectId } from "mongodb";
import ReactorConversationService from "../ReactorConversationService";
import ReactorConversationModel, { stripEmbeddedHistoryAppends } from "../../../models/ReactorChatState";
import { StreamingMode } from "../types/streaming.types";

/**
 * A streamed turn that asks for tools must reach the message store.
 *
 * The Bedrock and Anthropic services used to save such a turn themselves with
 * `$push: { history }` and mark the completion `__persisted`. With the message
 * store authoritative, that push is stripped, and `processAIResponse` skipped
 * its own save because of the flag: the turn was lost, every tool result the
 * client stored became an orphan, and the model never saw what its tools found
 * (it looped, searching again). Providers now return the turn and
 * `processAIResponse` saves it, thinking blocks included.
 */
describe("ReactorConversationService.processAIResponse - streamed tool-calling turn", () => {
  let service: any;
  let conversation: any;

  beforeEach(() => {
    jest.restoreAllMocks();
    conversation = {
      _id: new ObjectId(),
      personaId: "ReactorAIPersona",
      user: new ObjectId(),
      providerId: "amazon-bedrock",
      modelId: "test.model-v1:0",
      use_case: "standalone",
      maxTokens: 0,
    };
    jest.spyOn(ReactorConversationModel, "findOneAndUpdate").mockReturnValue({
      exec: async () => ({ _id: conversation._id, history: [] }),
    } as any);

    service = Object.create(ReactorConversationService.prototype);
    service.context = {
      user: { _id: new ObjectId() },
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
      telemetry: { increment: jest.fn(), recordHistogram: jest.fn() },
      getService: jest.fn(() => ({ recordUsage: jest.fn(async () => ({})) })),
    };
    service.sessionLog = jest.fn();
    service.buildUsageAttribution = jest.fn(async () => ({}));
    service.mirrorPersistedAppend = jest.fn(async () => {});
    service.updateConversationTokenCount = jest.fn(async () => {});
    service.scheduleGraphing = jest.fn();
  });

  const streamedToolTurn = () => ({
    id: new ObjectId(),
    object: "chat.completion",
    reasoning: "Oslo first.",
    choices: [
      {
        index: 0,
        finish_reason: "tool_use",
        message: {
          role: "assistant",
          content: "Checking.",
          tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } }],
          thinking_blocks: [{ type: "thinking", thinking: "Oslo first.", signature: "sig-1" }],
        },
      },
    ],
    usage: { promptTokens: 40, completionTokens: 12, totalTokens: 52, contextTokens: 52 },
  });

  it("saves the turn with its tool calls, thinking and thinking blocks to the message store", async () => {
    await service.processAIResponse(streamedToolTurn(), conversation, "weather?", StreamingMode.SSE);

    expect(service.mirrorPersistedAppend).toHaveBeenCalledTimes(1);
    const item = (service.mirrorPersistedAppend as jest.Mock).mock.calls[0][2] as any;
    expect(item.role).toBe("assistant");
    expect(item.tool_calls.map((call: any) => [call.id, call.function.arguments, call.status])).toEqual([
      ["c1", '{"city":"Oslo"}', "pending"],
    ]);
    expect(item.thinking).toBe("Oslo first.");
    expect(item.thinking_blocks).toEqual([{ type: "thinking", thinking: "Oslo first.", signature: "sig-1" }]);
  });

  it("is why providers must not save the turn themselves: the store strips a history push", () => {
    const update: any = {
      $push: { history: { role: "assistant", tool_calls: [{ id: "c1" }] } },
      $set: { updated: new Date() },
    };
    const removed = stripEmbeddedHistoryAppends(update, () => undefined);
    expect(removed).toEqual(["$push.history"]);
    expect(update.$push).toEqual({});
  });
});
