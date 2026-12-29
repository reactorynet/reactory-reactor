import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import { ObjectId } from "mongodb";
import ReactorConversationModel from "../../../models/ReactorChatState";
import ReactorConversationService from "../ReactorConversationService";

/**
 * Regression tests for the provider-resolution split brain.
 *
 * Background: `executeProviderChat` selects the provider *service* from the
 * `provider` argument, while `OpenAIService.initializeClient` derives the
 * *endpoint and credentials* from `persona.providerId`. When a client-tool
 * continuation (e.g. the `macros` tool) re-resolved the provider with an inline
 * `|| "openai"` fallback, a DeepSeek conversation ended up posting a Google key
 * to api.openai.com. These tests pin the single-source-of-truth behaviour.
 */
describe("ReactorConversationService - provider resolution", () => {
  let service: any;
  let mockContext: any;

  beforeEach(() => {
    mockContext = {
      getService: jest.fn(() => ({ getUserProviderAuth: jest.fn(async () => []) })),
      user: { _id: new ObjectId(), id: "u1" },
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };

    service = Object.create(ReactorConversationService.prototype);
    service.context = mockContext;
    service.sessionLog = jest.fn();
  });

  describe("resolveConversationProvider", () => {
    it("prefers an explicit override above everything else", async () => {
      const provider = await service.resolveConversationProvider(
        undefined,
        { providerId: "google" },
        "deepseek",
        "openai"
      );
      expect(provider).toBe("deepseek");
    });

    it("prefers the conversation's stored provider over the persona", async () => {
      const provider = await service.resolveConversationProvider(
        "sess_1",
        { providerId: "google" },
        undefined,
        "deepseek"
      );
      expect(provider).toBe("deepseek");
    });

    it("falls back to the persona provider when no conversation id is given", async () => {
      const provider = await service.resolveConversationProvider(undefined, {
        providerId: "Google",
      });
      expect(provider).toBe("google");
    });

    it("uses the configured default (the user's flagged provider) rather than an inline literal", async () => {
      mockContext.getService = jest.fn(() => ({
        getUserProviderAuth: jest.fn(async () => [
          { provider: "openai", isDefault: false },
          { provider: "deepseek", isDefault: true },
        ]),
      }));

      const provider = await service.resolveConversationProvider(undefined, {});
      expect(provider).toBe("deepseek");
    });

    it("honours REACTOR_DEFAULT_PROVIDER over the user default", async () => {
      const previous = process.env.REACTOR_DEFAULT_PROVIDER;
      process.env.REACTOR_DEFAULT_PROVIDER = "Ollama";
      try {
        const provider = await service.resolveConversationProvider(undefined, {});
        expect(provider).toBe("ollama");
      } finally {
        if (previous === undefined) delete process.env.REACTOR_DEFAULT_PROVIDER;
        else process.env.REACTOR_DEFAULT_PROVIDER = previous;
      }
    });
  });

  describe("resolveRoutedPersona", () => {
    it("leaves the persona untouched when the routed provider already matches", async () => {
      const persona: any = { providerId: "deepseek", config: { apiKey: "ds-key" } };
      const result = await service.resolveRoutedPersona("DeepSeek", persona);
      expect(result).toBe(persona);
    });

    it("drops the foreign provider's credentials and re-resolves for the routed provider", async () => {
      service.providerService = {
        resolveProviderCredentials: jest.fn(async () => ({
          apiKey: "ds-key",
          endpoint: "https://api.deepseek.com/v1",
          source: "user",
        })),
      };

      const persona: any = {
        providerId: "google",
        config: {
          apiKey: "AIzaSy-google-key",
          apiBaseURL: "https://generativelanguage.googleapis.com",
          project: "my-gcp-project",
        },
      };

      const result = await service.resolveRoutedPersona("deepseek", persona);

      expect(result.providerId).toBe("deepseek");
      // The Google key / base URL must NOT survive into a DeepSeek request.
      expect(result.config.apiKey).toBe("ds-key");
      expect(result.config.apiBaseURL).toBe("https://api.deepseek.com/v1");
      expect(result.config.project).toBeUndefined();
      // The foreign config must NOT be forwarded: the credential resolver's
      // `persona` rung is provider-agnostic and would hand the Google key back
      // for a DeepSeek request (the client-tool mis-route).
      expect(service.providerService.resolveProviderCredentials).toHaveBeenCalledWith(
        "deepseek"
      );
      // The original persona object must not be mutated.
      expect(persona.providerId).toBe("google");
      expect(persona.config.apiKey).toBe("AIzaSy-google-key");
    });

    it("does not forward a foreign provider's config to the credential resolver", async () => {
      const resolveProviderCredentials = jest.fn(async () => ({
        apiKey: "ds-key",
        endpoint: "https://api.deepseek.com/v1",
        source: "user" as const,
      }));
      service.providerService = { resolveProviderCredentials };

      const persona: any = {
        providerId: "google",
        config: {
          apiKey: "AIzaSy-google-key",
          apiBaseURL: "https://generativelanguage.googleapis.com",
        },
      };

      const result = await service.resolveRoutedPersona("deepseek", persona);

      // Called for the routed provider only — never with the foreign config.
      expect(resolveProviderCredentials).toHaveBeenCalledWith("deepseek");
      expect((resolveProviderCredentials as any).mock.calls[0][1]).toBeUndefined();
      // The routed credential wins; the Google key never survives.
      expect(result.config.apiKey).toBe("ds-key");
      expect(result.config.apiKey).not.toBe("AIzaSy-google-key");
      expect(result.config.apiBaseURL).toBe("https://api.deepseek.com/v1");
    });

    it("never adopts a persona-sourced credential for a routed provider", async () => {
      service.providerService = {
        resolveProviderCredentials: jest.fn(async () => ({
          source: "persona" as const,
          apiKey: "AIzaSy-google-key",
          endpoint: "https://generativelanguage.googleapis.com",
        })),
      };

      const persona: any = {
        providerId: "google",
        config: { apiKey: "AIzaSy-google-key" },
      };

      const result = await service.resolveRoutedPersona("deepseek", persona);

      // Regression: a DeepSeek conversation with a Google persona key used to
      // send the Google key to DeepSeek and fail with a 401.
      expect(result.providerId).toBe("deepseek");
      expect(result.config.apiKey).toBeUndefined();
      expect(result.config.apiBaseURL).toBeUndefined();
    });

    it("keeps the persona's own credentials when the routed provider is the same", async () => {
      service.providerService = { resolveProviderCredentials: jest.fn() };
      const persona: any = { providerId: "deepseek", config: { apiKey: "ds-own-key" } };

      const result = await service.resolveRoutedPersona("deepseek", persona);

      expect(result.config.apiKey).toBe("ds-own-key");
      expect(service.providerService.resolveProviderCredentials).not.toHaveBeenCalled();
    });
  });
  describe("executeProviderChat service selection", () => {
    const fakeService = (name: string) => ({
      initialize: jest.fn(async () => undefined),
      excludeInFlightTurn: jest.fn(),
      configurePromptCaching: jest.fn(),
      takePromptCacheState: jest.fn(),
      chat: jest.fn(async () => ({ servedBy: name })),
    });

    beforeEach(() => {
      // The turn's thinking settings are resolved before the provider is called; not under test here.
      service.context = { ...mockContext, getService: jest.fn((fqn: string) => fqn === "reactor.ReactorProviderService@1.0.0" ? {
        ...service.providerService,
        getThinkingProvider: async (id: string) => ({
          id, models: ["claude-haiku-5-5", "allowed-model", "gpt-oss-120b"].map((model) => ({ id: model })),
        }),
        resolveServiceType: async (id: string) => id,
      } : undefined) };
      service.anthropicService = fakeService("anthropic");
      service.openaiService = fakeService("openai");
      service.googleAIService = fakeService("google");
      service.ollamaService = fakeService("ollama");
    });

    it("sends a provider whose type is anthropic to AnthropicService", async () => {
      service.providerService = {
        assertModelAccess: jest.fn(async () => undefined),
        resolveServiceType: jest.fn(async (id: string) => (id === "claude-gateway" ? "anthropic" : id)),
      };
      const persona = { id: "p1", providerId: "claude-gateway", modelId: "claude-haiku-5-5", config: {} };

      const result = await service.executeProviderChat("claude-gateway", undefined, persona, {
        personaId: "p1",
        message: "hi",
      });

      expect(result).toEqual({ servedBy: "anthropic" });
      expect(service.anthropicService.initialize).toHaveBeenCalledTimes(1);
      expect(service.anthropicService.initialize.mock.calls[0][1]).toBe(persona);
      expect(service.openaiService.chat).not.toHaveBeenCalled();
    });

    it("tells the provider how to cache, using the model's and the provider's settings", async () => {
      const cachingFor = async (entry: any, args: any = {}) => {
        service.anthropicService = fakeService("anthropic");
        service.providerService = {
          assertModelAccess: jest.fn(async (): Promise<void> => undefined),
          resolveServiceType: jest.fn(async () => "anthropic"),
          getProvider: jest.fn(async () => entry),
        };
        const persona = { id: "p1", providerId: "claude-gateway", modelId: "claude-haiku-5-5", config: {} };
        await service.executeProviderChat("claude-gateway", undefined, persona, {
          personaId: "p1", message: "hi", providerConfig: { thinkingResolved: true }, ...args,
        });
        const configure = service.anthropicService.configurePromptCaching;
        // `initialize` clears the setting, so it has to come first.
        expect(service.anthropicService.initialize.mock.invocationCallOrder[0]).toBeLessThan(configure.mock.invocationCallOrder[0]);
        return configure.mock.calls[0][0];
      };
      const model = { id: "claude-haiku-5-5" };

      expect(await cachingFor({ models: [model] })).toMatchObject({ dialect: "anthropic", ttl: "5m" });
      expect(await cachingFor({ promptCaching: { ttl: "1h" }, models: [model] })).toMatchObject({ dialect: "anthropic", ttl: "1h" });
      expect(await cachingFor({ models: [{ ...model, promptCaching: { mode: "off" } }] })).toMatchObject({ dialect: "none" });
      expect(await cachingFor({ models: [model] }, { oneShot: true })).toMatchObject({ dialect: "none" });
    });

    it("stores where the turn left the cache markers, and answers even if that fails", async () => {
      const state = { epoch: 2, key: "claude-gateway/claude-haiku-5-5", anchors: [] as any[], ratio: 1.2 };
      service.anthropicService = { ...fakeService("anthropic"), takePromptCacheState: jest.fn(() => state) };
      service.providerService = {
        assertModelAccess: jest.fn(async (): Promise<void> => undefined),
        resolveServiceType: jest.fn(async () => "anthropic"),
      };
      const persona = { id: "p1", providerId: "claude-gateway", modelId: "claude-haiku-5-5", config: {} };
      const id = new ObjectId().toHexString();
      const user = new ObjectId();
      service.context = { ...mockContext, user: { _id: user }, partner: { key: "tenant-a" } };
      const chat = () => service.executeProviderChat("claude-gateway", id, persona, {
        personaId: "p1", message: "hi", providerConfig: { thinkingResolved: true },
      });
      const update = jest.spyOn(ReactorConversationModel, "updateOne").mockReturnValue({ exec: async () => ({}) } as any);

      expect(await chat()).toEqual({ servedBy: "anthropic" });
      const [filter, change] = update.mock.calls[0] as any[];
      // Only this user's conversation, in this tenant (or from before tenants), and not reset since.
      expect(filter).toEqual({
        _id: id, user: user.toHexString(), $or: [{ clientKey: "tenant-a" }, { clientKey: null }], "promptCache.epoch": 2,
      });
      expect(change.$set).toMatchObject({ "promptCache.key": state.key, "promptCache.ratio": 1.2 });

      update.mockReturnValue({ exec: async () => { throw new Error("offline"); } } as any);
      expect(await chat()).toEqual({ servedBy: "anthropic" });
      update.mockRestore();
    });

    it("caches for the stored model on the OpenAI-compatible service, and knows xAI by its declared type", async () => {
      service.openaiService = { ...fakeService("openai"), requestModelId: "stored-model", chatState: { modelId: "stored-model" } };
      service.providerService = {
        assertModelAccess: jest.fn(async (): Promise<void> => undefined),
        resolveServiceType: jest.fn(async () => "grok-gateway"),
        getProvider: jest.fn(async () => ({
          id: "grok-gateway", providerType: "xai", models: [{ id: "stored-model", contextLength: 1_000_000 }, { id: "grok-4.5" }],
        })),
      };
      const persona = { id: "p1", providerId: "grok-gateway", modelId: "grok-4.5", config: {} };
      await service.executeProviderChat("grok-gateway", undefined, persona, {
        personaId: "p1", message: "hi", providerConfig: { thinkingResolved: true },
      });
      expect(service.openaiService.configurePromptCaching).toHaveBeenCalledWith(
        expect.objectContaining({ dialect: "xai", key: "grok-gateway/stored-model", anchors: [300_000, 600_000] }),
      );
    });

    it("uses the cache settings of the model the service will send, not the persona's", async () => {
      service.anthropicService = { ...fakeService("anthropic"), requestModelId: "sent-model" };
      service.providerService = {
        assertModelAccess: jest.fn(async (): Promise<void> => undefined),
        resolveServiceType: jest.fn(async () => "anthropic"),
        getProvider: jest.fn(async () => ({ models: [
          { id: "sent-model", promptCaching: { ttl: "1h" } },
          { id: "claude-haiku-5-5", promptCaching: { mode: "off" } },
        ] })),
      };
      const persona = { id: "p1", providerId: "claude-gateway", modelId: "claude-haiku-5-5", config: {} };
      await service.executeProviderChat("claude-gateway", undefined, persona, {
        personaId: "p1", message: "hi", providerConfig: { thinkingResolved: true },
      });
      expect(service.anthropicService.configurePromptCaching).toHaveBeenCalledWith(
        expect.objectContaining({ dialect: "anthropic", ttl: "1h", key: "claude-gateway/sent-model" }),
      );
    });

    it("calls no provider when the user may not use the model", async () => {
      const refusal = new Error("You do not have access to Claude Gateway.");
      service.providerService = {
        assertModelAccess: jest.fn(async () => { throw refusal; }),
        resolveServiceType: jest.fn(async () => "anthropic"),
      };
      const persona = { id: "p1", providerId: "claude-gateway", modelId: "claude-haiku-5-5", config: {} };

      await expect(
        service.executeProviderChat("claude-gateway", undefined, persona, { personaId: "p1", message: "hi" }),
      ).rejects.toBe(refusal);

      expect(service.providerService.assertModelAccess).toHaveBeenCalledWith("claude-gateway", "claude-haiku-5-5");
      for (const name of ["anthropicService", "openaiService", "googleAIService", "ollamaService"]) {
        expect(service[name].initialize).not.toHaveBeenCalled();
        expect(service[name].chat).not.toHaveBeenCalled();
      }
    });

    it("also checks the model the service loaded from the chat", async () => {
      // OpenAIService sends the chat's stored model, so naming an allowed one is not enough.
      const refusal = new Error("You do not have access to Limited.");
      service.providerService = {
        assertModelAccess: jest.fn(async (_provider: string, model: string) => {
          if (model === "limited-model") throw refusal;
        }),
      };
      service.openaiService = { ...fakeService("openai"), chatState: { modelId: "limited-model" } };
      const persona = { id: "p1", providerId: "gateway", modelId: "allowed-model", config: {} };

      await expect(
        service.executeProviderChat("gateway", "c1", persona, { personaId: "p1", message: "hi" }),
      ).rejects.toBe(refusal);

      expect(service.openaiService.chat).not.toHaveBeenCalled();
    });

    it("falls back to routing by id when the provider service cannot resolve a type", async () => {
      service.providerService = { assertModelAccess: jest.fn(async () => undefined) };
      const persona = { id: "p1", providerId: "gateway", modelId: "gpt-oss-120b", config: {} };

      const result = await service.executeProviderChat("gateway", undefined, persona, { personaId: "p1", message: "hi" });

      expect(result).toEqual({ servedBy: "openai" });
      expect(service.anthropicService.chat).not.toHaveBeenCalled();
    });
  });
});
