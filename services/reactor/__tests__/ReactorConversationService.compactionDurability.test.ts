import { describe, it, expect, afterEach, jest } from "@jest/globals";
import * as fs from "fs";
import { ObjectId } from "mongodb";
import ReactorConversationService from "../ReactorConversationService";
import ReactorConversationModel from "../../../models/ReactorChatState";
import { COMPACTION_SUMMARY_MARKER } from "../compaction";

/**
 * Compaction must leave a transcript the model can continue from.
 *
 * Replays a session that could not send another message. It ran one request through 213
 * tool-using steps on a Bedrock model. A `readFile` of a PNG put 580,000 characters of the
 * image decoded as text into the transcript, which took it to 987,358 tokens and triggered
 * compaction. Then:
 *   1. the summary request asked Bedrock for the persona's default model (`gemini-2.5-pro`),
 *      which it does not serve, so compaction fell back to truncation;
 *   2. truncation kept the newest messages that fitted, found no user message among them and
 *      dropped those too: 441 messages archived, 1,071 tokens kept, the request gone, and the
 *      assistant message whose two tool calls were running archived under them;
 *   3. a `state` call repeated the PNG text, and copying its result onto the calling message
 *      failed on a NUL character, so a tool that had run was reported as failed and given a
 *      second, error, result row.
 */

const execable = (doc: any) => ({ exec: async () => doc });

const baseService = () => {
  const service: any = Object.create(ReactorConversationService.prototype);
  service.context = {
    user: { _id: new ObjectId() },
    partner: { key: "reactory" },
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  service.sessionLog = jest.fn();
  return service;
};

/** One request, then `steps` tool-using steps, as stored rows. */
function longTurn(steps: number, resultChars: number) {
  const history: any[] = [
    { id: "sys", role: "system", content: "You are Reactor." },
    { id: "request", role: "user", content: "Investigate the back-button bug" },
  ];
  for (let i = 0; i < steps; i++) {
    history.push({
      id: `a${i}`,
      role: "assistant",
      content: "",
      tool_calls: [{ id: `c${i}`, type: "function", function: { name: "shell", arguments: "{}" } }],
    });
    history.push({
      id: `t${i}`,
      role: "tool",
      tool_call_id: `c${i}`,
      tool_name: "shell",
      content: "x".repeat(resultChars),
      tool_results: [{ id: `c${i}`, name: "shell", result: "x".repeat(resultChars) }],
    });
  }
  return history;
}

describe("ReactorConversationService - compaction durability", () => {
  let spies: any[] = [];

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    spies = [];
  });

  describe("generateCompactionSummary", () => {
    it("REPRODUCTION: asks the session's provider for the session's model, not the persona default", async () => {
      const service = baseService();
      const persona = {
        id: "ReactorAIPersona",
        modelId: "gemini-2.5-pro",
        providerId: "google",
        prompts: { system: { content: "You are Reactor." } },
        tools: [{ type: "function", function: { name: "shell" } }],
        config: { apiKey: "persona-key" },
      };
      service.personaProvider = { getPersona: jest.fn(async () => persona) };
      service.resolveConversationProvider = jest.fn(async () => "bedrock-eu-test");
      service.providerService = { resolveProviderCredentials: jest.fn(async () => ({ source: "none" })) };
      service.mirrorDeletedConversation = jest.fn(async () => undefined);
      const calls: any[] = [];
      service.executeProviderChat = jest.fn(async (...args: any[]) => {
        calls.push(args);
        return { choices: [{ message: { content: "Summary of the work so far. ".repeat(5) } }] };
      });
      spies.push(
        jest.spyOn(ReactorConversationModel.prototype, "save").mockImplementation(async function (this: any) { return this; } as any),
        jest.spyOn(ReactorConversationModel, "deleteOne").mockImplementation(() => execable({}) as any),
      );

      const png = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 31) % 256)).toString("utf-8");
      const summary = await service.generateCompactionSummary(
        { _id: new ObjectId(), personaId: "ReactorAIPersona", modelId: "eu.example.agent-model-v1:0", providerId: "bedrock-eu-test", maxTokens: 1_000_000 },
        [
          { role: "user", content: "Investigate the back-button bug" },
          { role: "tool", tool_name: "readFile", content: JSON.stringify({ success: true, data: { content: png } }) },
        ],
        { previousSummaries: ["Earlier: the user fixed the login redirect."], maxTokens: 1_000_000 },
      );

      expect(summary).toContain("Summary of the work so far.");
      const [provider, , summaryPersona, request] = calls[0];
      expect(provider).toBe("bedrock-eu-test");
      expect(summaryPersona.modelId).toBe("eu.example.agent-model-v1:0");
      expect(summaryPersona.providerId).toBe("bedrock-eu-test");
      // The persona's own credentials belong to its own model and provider.
      expect(summaryPersona.config?.apiKey).toBeUndefined();
      // The instructions travel as the system prompt, which every provider sends.
      expect(summaryPersona.prompts.system.content).toMatch(/^You are a conversation summarizer/);
      expect(summaryPersona.tools).toEqual([]);
      // The transcript carries the earlier summary and no image bytes.
      expect(request.message).toContain("EARLIER SUMMARY:\nEarlier: the user fixed the login redirect.");
      expect(request.message).toContain("[binary data omitted");
      expect(request.message).not.toMatch(/�|\\u0000/);
    });
  });

  describe("truncateConversationHistory", () => {
    it("REPRODUCTION: keeps the request and the newest steps of a turn over the target", async () => {
      const service = baseService();
      const history = longTurn(220, 12_000); // 220 steps of ~3,000 tokens: 660,000 tokens
      const conversation = { _id: new ObjectId(), tokenCount: 987_358, truncatedHistory: [] };
      spies.push(
        jest.spyOn(ReactorConversationModel, "findOne").mockImplementation(
          () => ({ populate: () => execable(conversation) }) as any,
        ),
        jest.spyOn(ReactorConversationModel, "findOneAndUpdate").mockImplementation(() => execable({}) as any),
      );
      const reset = jest.spyOn(ReactorConversationModel, "updateOne").mockImplementation(() => execable({}) as any);
      spies.push(reset);
      service.validateConversationDocument = jest.fn();
      service.loadActiveHistory = jest.fn(async () => history);
      const archived: any[] = [];
      service.mirrorArchivedMessages = jest.fn(async (_id: string, messages: any[]) => {
        archived.push(...messages);
        return messages.length;
      });

      const result = await service.truncateConversationHistory(String(conversation._id), 650_000);

      const archivedIds = new Set(archived.map((m) => m.id));
      expect(archivedIds.has("request")).toBe(false);
      expect(archivedIds.has("sys")).toBe(false);
      expect(archivedIds.has("a219")).toBe(false);
      expect(archivedIds.has("t219")).toBe(false);
      expect(archived.length).toBeGreaterThan(0);
      // The old selection kept 1,071 tokens of a 650,000 target.
      expect(result.remainingTokens).toBeGreaterThan(600_000);
      expect(result.remainingTokens).toBeLessThanOrEqual(650_000);
      expect((reset.mock.calls as any[])[0][1].$set["promptCache.lastReset"].reason).toBe("truncated");
      // Whole steps only: an archived call takes its result with it.
      for (const message of archived) {
        if (message.role === "assistant") expect(archivedIds.has(`t${message.id.slice(1)}`)).toBe(true);
      }
    });
  });

  describe("compactConversationHistory", () => {
    const setUp = (summaryStored: boolean) => {
      const service = baseService();
      const conversation = { _id: new ObjectId(), personaId: "p1", modelId: "m1", maxTokens: 100_000 };
      const previousSummary = { id: "old-summary", role: "system", content: `${COMPACTION_SUMMARY_MARKER} - earlier]\n\nThe user set up Bedrock.` };
      const history = [longTurn(0, 0)[0], previousSummary, ...longTurn(40, 8_000).slice(1)];
      spies.push(
        jest.spyOn(ReactorConversationModel, "findOne").mockImplementation(() => execable(conversation) as any),
        jest.spyOn(ReactorConversationModel, "findOneAndUpdate").mockImplementation(() => execable({}) as any),
        jest.spyOn(ReactorConversationModel, "updateOne").mockImplementation(() => execable({}) as any),
      );
      service.loadActiveHistory = jest.fn(async () => history);
      service.generateCompactionSummary = jest.fn(async () => "The user is investigating the back button.");
      const order: string[] = [];
      const archived: any[] = [];
      service.mirrorCompactionSummary = jest.fn(async (_id: string, summary: any) => {
        order.push("summary");
        expect(summary.content.startsWith(COMPACTION_SUMMARY_MARKER)).toBe(true);
        return summaryStored;
      });
      service.mirrorArchivedMessages = jest.fn(async (_id: string, messages: any[]) => {
        order.push("archive");
        archived.push(...messages);
        return messages.length;
      });
      service.updateConversationTokenCount = jest.fn(async () => 40_000);
      return { service, conversation, order, archived };
    };

    it("writes the summary before archiving, and replaces the earlier summary", async () => {
      const { service, conversation, order, archived } = setUp(true);

      const result = await service.compactConversationHistory(String(conversation._id), 95_000, 100_000);

      expect(result.success).toBe(true);
      expect(order).toEqual(["summary", "archive"]);
      const archivedIds = archived.map((m) => m.id);
      expect(archivedIds).toContain("old-summary");
      expect(archivedIds).not.toContain("request");
      expect(archivedIds).not.toContain("sys");
      expect(archivedIds).not.toContain("a39");
      // The earlier summary is handed to the new one rather than lost.
      const [, , options] = service.generateCompactionSummary.mock.calls[0];
      expect(options.previousSummaries).toEqual([expect.stringContaining("The user set up Bedrock.")]);
      expect(options.maxTokens).toBe(100_000);
    });

    it("forgets the prompt cache markers once messages were archived, and only then", async () => {
      const resets = async (summaryStored: boolean) => {
        const { service, conversation, order } = setUp(summaryStored);
        const update = jest.spyOn(ReactorConversationModel, "updateOne").mockImplementation((() => {
          order.push("reset");
          return execable({});
        }) as any);
        spies.push(update);
        update.mockClear();
        await service.compactConversationHistory(String(conversation._id), 95_000, 100_000);
        const owner = service.context.user._id.toHexString();
        return { order, calls: update.mock.calls as any[], id: String(conversation._id), owner };
      };
      const done = await resets(true);
      expect(done.order).toEqual(["summary", "archive", "reset"]);
      expect(done.calls[0][0]).toEqual({
        _id: done.id, user: done.owner, $or: [{ clientKey: "reactory" }, { clientKey: null }],
      });
      expect(done.calls[0][1]).toMatchObject({
        $inc: { "promptCache.epoch": 1 },
        $unset: { "promptCache.anchors": 1, "promptCache.tail": 1 },
        $set: { "promptCache.lastReset": { reason: "compacted" } },
      });
      expect((await resets(false)).order).toEqual(["summary"]);
    });

    it("still compacts when the markers cannot be reset", async () => {
      const { service, conversation } = setUp(true);
      spies.push(jest.spyOn(ReactorConversationModel, "updateOne").mockImplementation((() => ({
        exec: async () => { throw new Error("offline"); },
      })) as any));
      expect((await service.compactConversationHistory(String(conversation._id), 95_000, 100_000)).success).toBe(true);
    });

    it("archives nothing when the summary could not be stored", async () => {
      const { service, conversation, order } = setUp(false);

      const result = await service.compactConversationHistory(String(conversation._id), 95_000, 100_000);

      expect(result.success).toBe(false);
      expect(result.messagesArchived).toBe(0);
      expect(order).toEqual(["summary"]);
    });
  });

  describe("executeMacro", () => {
    const chatSessionId = new ObjectId().toString();
    let service: any;
    let pushed: any[];
    let macro: jest.Mock<any>;

    const build = (store: any) => {
      const conversation = {
        _id: new ObjectId(chatSessionId),
        providerId: "test-provider",
        macros: [{ name: "state", runat: "server", roles: [] }],
        tools: [],
        vars: {},
        maxTokens: 1_000_000,
        tokenCount: 10_000,
      };
      pushed = [];
      spies.push(
        jest.spyOn(ReactorConversationModel, "findOne").mockImplementation(() => execable(conversation) as any),
        jest.spyOn(ReactorConversationModel, "findOneAndUpdate").mockImplementation(((_filter: any, update: any) => {
          if (update?.$push?.history) pushed.push(update.$push.history);
          return execable({});
        }) as any),
      );
      service = baseService();
      service.context.getService = jest.fn(() => ({ getPersona: async () => ({ id: "p1" }) }));
      service.context.hasAnyRole = jest.fn(() => true);
      service.validateChatSessionId = jest.fn();
      service.resolveConversationProvider = jest.fn(async () => ({}));
      service.providerService = { getAdapter: jest.fn(async () => ({ adaptResponse: (message: any) => message })) };
      service.macroService = {
      getMacro: jest.fn(() => macro),
      // The access decision is exercised in MacroAccessPaths.unit.test.ts; here it grants.
      authorizeMacroRun: jest.fn(() => ({ allowed: true, roles: ['USER'], component: macro })),
    };
      service.updateToolCallStatus = jest.fn(async () => undefined);
      service.chunkingService = { estimateTokenCount: jest.fn(async (text: string) => Math.ceil(text.length / 4)) };
      service.mirrorPersistedAppend = jest.fn(async () => undefined);
      service.getMessageStore = jest.fn(() => store);
    };

    const run = () =>
      service.executeMacro({ macro: "state", personaId: "p1", chatSessionId, callId: "call-1", args: {} });

    it("REPRODUCTION: a failed copy onto the calling message does not turn a tool that ran into a failure", async () => {
      macro = jest.fn(async () => ({ success: true, vars: { note: "ok" } }));
      build({
        appendToolResultToOwningMessage: jest.fn(async () => {
          throw new Error("unsupported Unicode escape sequence");
        }),
      });

      const response = await run();

      expect(response.isError).toBeUndefined();
      expect(service.updateToolCallStatus).toHaveBeenCalledWith(chatSessionId, "call-1", "success");
      expect(service.updateToolCallStatus).not.toHaveBeenCalledWith(chatSessionId, "call-1", "error");
      // No second, error, result row for the same call.
      expect(pushed.filter((entry) => entry?.isError)).toHaveLength(0);
    });

    it("saves a result over the inline limit to a file and puts a notice in the transcript", async () => {
      macro = jest.fn(async () => ({ success: true, data: { content: "y".repeat(60_000) } }));
      build({ appendToolResultToOwningMessage: jest.fn(async () => 1) });

      const response = await run();

      const content = JSON.parse(response.content);
      expect(response.content.length).toBeLessThan(20_000);
      expect(content.data.outputTruncated).toBe(true);
      expect(typeof content.data.outputFile).toBe("string");
      expect(fs.readFileSync(content.data.outputFile, "utf8")).toContain("y".repeat(1_000));
      fs.unlinkSync(content.data.outputFile);
    });
  });
});
