import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import { ObjectId } from "mongodb";
import ReactorConversationService from "../ReactorConversationService";
import ReactorConversationModel from "../../../models/ReactorChatState";

/**
 * `executeMacro` asks whether the conversation is over its context budget BEFORE
 * the macro runs.
 *
 * It used to ask only afterwards, together with the result's size. A refused call
 * had therefore already executed: in the incident behind this suite a client
 * replayed 34 shell commands, every one of them ran, and every output was then
 * thrown away as "over its context budget". A refusal must mean the macro did not
 * run; when the result alone does not fit, the refusal must say that it did.
 */
describe("ReactorConversationService.executeMacro - conversation budget before the macro runs", () => {
  const chatSessionId = new ObjectId().toString();
  let service: any;
  let conversation: any;
  let macro: jest.Mock;
  let pushed: any[];
  let spies: any[];

  const build = (overrides: Record<string, any> = {}) => {
    conversation = {
      _id: new ObjectId(chatSessionId),
      providerId: "test-provider",
      macros: [{ name: "shell", runat: "server", roles: [] }],
      tools: [],
      vars: {},
      maxTokens: 1_000_000,
      tokenCount: 10_000,
      ...overrides,
    };
    pushed = [];
    spies = [
      jest.spyOn(ReactorConversationModel, "findOne").mockImplementation(
        () => ({ exec: async () => conversation }) as any,
      ),
      jest.spyOn(ReactorConversationModel, "findOneAndUpdate").mockImplementation(
        ((_filter: any, update: any) => {
          if (update?.$push?.history) pushed.push(update.$push.history);
          return { exec: async () => ({}) };
        }) as any,
      ),
    ];

    macro = jest.fn(async () => ({ stdout: "ok" }));
    service = Object.create(ReactorConversationService.prototype);
    service.context = {
      user: { _id: new ObjectId() },
      getService: jest.fn(() => ({ getPersona: async () => ({ id: "p1" }) })),
      hasAnyRole: jest.fn(() => true),
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
    };
    service.sessionLog = jest.fn();
    service.validateChatSessionId = jest.fn();
    service.resolveConversationProvider = jest.fn(async () => ({}));
    service.providerService = { getAdapter: jest.fn(async () => ({ adaptResponse: (message: any) => message })) };
    service.macroService = {
      getMacro: jest.fn(() => macro),
      // The access decision is exercised in MacroAccessPaths.unit.test.ts; here it grants.
      authorizeMacroRun: jest.fn(() => ({ allowed: true, roles: ['USER'], component: macro })),
    };
    service.updateToolCallStatus = jest.fn(async () => undefined);
    service.updateTokenCountAndCheckLimits = jest.fn(async () => ({
      currentTokens: conversation.tokenCount,
      maxTokens: conversation.maxTokens,
    }));
    service.chunkingService = { estimateTokenCount: jest.fn(async (text: string) => Math.ceil(text.length / 4)) };
    service.mirrorPersistedAppend = jest.fn(async () => undefined);
    service.getMessageStore = jest.fn(() => null);
  };

  const run = () =>
    service.executeMacro({
      macro: "shell",
      personaId: "p1",
      chatSessionId,
      callId: "call-1",
      args: { command: "touch marker" },
    });

  beforeEach(() => {
    delete process.env.REACTORY_MACRO_RESULT_TOKEN_BUDGET;
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  it("REPRODUCTION: does not run the macro when the conversation is already over its budget", async () => {
    // The incident's figures: a summed tool-loop usage recorded as the size.
    build({ tokenCount: 3_895_384, maxTokens: 1_000_000 });

    const response = await run();

    expect(macro).not.toHaveBeenCalled();
    expect(service.updateToolCallStatus).not.toHaveBeenCalledWith(chatSessionId, "call-1", "running");
    expect(service.updateToolCallStatus).toHaveBeenCalledWith(chatSessionId, "call-1", "error");
    // The model is told the call did not run, and why.
    expect(response.isError).toBe(true);
    expect(response.content).toContain("is over its context budget");
    expect(response.content).toContain("Macro shell was not run");
    expect(response.content).toContain("not a macro failure");
    expect(pushed).toHaveLength(1);
    expect(pushed[0].isError).toBe(true);
  });

  it("runs the macro and delivers its result when the conversation has room", async () => {
    build({ tokenCount: 10_000, maxTokens: 1_000_000 });

    const response = await run();

    expect(macro).toHaveBeenCalledTimes(1);
    expect(response.isError).toBeUndefined();
    expect(JSON.parse(response.content)).toEqual({ stdout: "ok" });
    expect(service.updateToolCallStatus).toHaveBeenCalledWith(chatSessionId, "call-1", "success");
  });

  it("leaves an uncapped conversation alone", async () => {
    build({ tokenCount: 10 ** 9, maxTokens: null });

    await run();

    expect(macro).toHaveBeenCalledTimes(1);
  });

  it("says the macro ran when only its result does not fit the room that was left", async () => {
    // Room for the call, not for this result: 999,990 + ~250 > 1,000,000.
    build({ tokenCount: 999_990, maxTokens: 1_000_000 });
    macro.mockImplementation(async () => ({ stdout: "x".repeat(1000) }));

    const response = await run();

    expect(macro).toHaveBeenCalledTimes(1);
    expect(response.isError).toBe(true);
    expect(response.content).toContain("Macro shell ran, but its result does not fit");
    expect(response.content).toContain("do not run it again");
  });

  it("still refuses, after the run, a result larger than the tool-result budget", async () => {
    build({ tokenCount: 0, maxTokens: 100 });
    macro.mockImplementation(async () => ({ stdout: "x".repeat(4000) }));

    const response = await run();

    expect(macro).toHaveBeenCalledTimes(1);
    expect(response.isError).toBe(true);
    expect(response.content).toContain("larger than the tool-result budget");
  });
});
