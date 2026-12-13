import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { ObjectId } from "mongodb";
import AnthropicService from "../AnthropicService";

/**
 * A registry provider with `providerType: anthropic` and an id other than
 * "anthropic" (e.g. a gateway registered as `claude-gateway`) is served by
 * AnthropicService. These run the REAL @anthropic-ai/sdk client with only
 * `globalThis.fetch` replaced, so the URL and headers asserted are the ones the
 * installed client actually sends. anthropic@1.8.0 sends `apiKey` as
 * `Authorization: Bearer`, which Anthropic-compatible gateways accept.
 */

/** Every credential-bearing header the request carried. */
const credentials = (headers: Record<string, string>): string =>
  [headers["x-api-key"], headers.authorization].filter(Boolean).join(" | ");

const captures: Array<{ url: string; headers: Record<string, string> }> = [];
let restoreFetch: (() => void) | null = null;

const mockContext: any = {
  log: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
  debug: (): void => undefined,
  info: (): void => undefined,
  getService: (): void => undefined,
  user: { _id: new ObjectId(), id: new ObjectId().toString() },
  partner: { _id: new ObjectId() },
};

function installFetchRecorder(): void {
  const original = (globalThis as any).fetch;
  (globalThis as any).fetch = async (input: any, init: any = {}) => {
    const url = typeof input === "string" ? input : input?.url ?? String(input);
    const headers: Record<string, string> = {};
    const raw = init?.headers;
    if (raw && typeof raw.forEach === "function" && !Array.isArray(raw)) {
      raw.forEach((value: string, key: string) => {
        headers[String(key).toLowerCase()] = String(value);
      });
    } else if (raw) {
      for (const [key, value] of Object.entries(raw)) headers[String(key).toLowerCase()] = String(value);
    }
    captures.push({ url, headers });
    return new Response(
      JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-haiku-5-5",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  restoreFetch = () => {
    (globalThis as any).fetch = original;
  };
}

function createService(registry: Record<string, { endpointUrl?: string }> = {}): any {
  const service: any = new AnthropicService({ $services: {} } as any, mockContext);
  service.providerService = {
    getProvider: async (id: string) => (registry[id] ? { id, ...registry[id] } : undefined),
    getProviders: async () => Object.entries(registry).map(([id, p]) => ({ id, ...p })),
  };
  return service;
}

async function send(service: any): Promise<void> {
  await service.anthropic.messages.create({
    model: "claude-haiku-5-5",
    max_tokens: 10,
    messages: [{ role: "user", content: "Say ok" }],
  });
}

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  captures.length = 0;
  process.env = { ...ORIGINAL_ENV };
  // Ambient Anthropic credentials that a gateway must never borrow.
  process.env.ANTHROPIC_API_KEY = "ambient-anthropic-key";
  process.env.ANTHROPIC_AUTH_TOKEN = "ambient-anthropic-token";
  process.env.ANTHROPIC_BASE_URL = "https://ambient.example.com";
  installFetchRecorder();
});

afterEach(() => {
  if (restoreFetch) restoreFetch();
  restoreFetch = null;
  process.env = { ...ORIGINAL_ENV };
});

describe("AnthropicService on a gateway provider", () => {
  it("sends the sign-in token to the registry endpoint, never an ambient key", async () => {
    const service = createService({ "claude-gateway": { endpointUrl: "https://gw.example.com/anthropic" } });
    await service.initializeClient({
      providerId: "claude-gateway",
      modelId: "claude-haiku-5-5",
      config: { apiKeyProvider: async () => "signin-access-token" },
    });
    await send(service);

    expect(captures).toHaveLength(1);
    expect(captures[0].url).toBe("https://gw.example.com/anthropic/v1/messages");
    expect(credentials(captures[0].headers)).toBe("Bearer signin-access-token");
  });

  it("accepts a registry endpoint that already ends in /v1", async () => {
    const service = createService({ "claude-gateway": { endpointUrl: "https://gw.example.com/anthropic/v1/" } });
    await service.initializeClient({
      providerId: "claude-gateway",
      config: { apiKey: "saved-key" },
    });
    await send(service);

    expect(captures[0].url).toBe("https://gw.example.com/anthropic/v1/messages");
    expect(credentials(captures[0].headers)).toBe("Bearer saved-key");
  });

  it("prefers an endpoint carried by the credentials over the registry's", async () => {
    const service = createService({ "claude-gateway": { endpointUrl: "https://registry.example.com/anthropic" } });
    await service.initializeClient({
      providerId: "claude-gateway",
      config: { apiKey: "saved-key", apiBaseURL: "https://saved.example.com/anthropic" },
    });
    await send(service);

    expect(captures[0].url).toBe("https://saved.example.com/anthropic/v1/messages");
  });

  it("refuses to fall back to ANTHROPIC_API_KEY when the user has no credentials", async () => {
    const service = createService({ "claude-gateway": { endpointUrl: "https://gw.example.com/anthropic" } });
    await expect(
      service.initializeClient({ providerId: "claude-gateway", config: {} }),
    ).rejects.toThrow("No credentials for provider 'claude-gateway'");
  });

  it("refuses to fall back to ANTHROPIC_BASE_URL when the provider has no endpoint", async () => {
    const service = createService({});
    await expect(
      service.initializeClient({ providerId: "claude-gateway", config: { apiKey: "saved-key" } }),
    ).rejects.toThrow("Provider 'claude-gateway' has no base URL");
  });
});

describe("AnthropicService on the anthropic provider", () => {
  it("keeps using ANTHROPIC_API_KEY and the SDK's default endpoint", async () => {
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    const service = createService({ anthropic: { endpointUrl: "https://api.anthropic.com/v1" } });
    await service.initializeClient({ providerId: "anthropic", config: {} });
    await send(service);

    expect(captures[0].url).toBe("https://api.anthropic.com/v1/messages");
    expect(credentials(captures[0].headers)).toBe("Bearer ambient-anthropic-key");
  });

  it("normalises a saved endpoint that ends in /v1", async () => {
    const service = createService({});
    await service.initializeClient({
      providerId: "anthropic",
      config: { apiKey: "saved-key", apiBaseURL: "https://proxy.example.com/v1" },
    });
    await send(service);

    expect(captures[0].url).toBe("https://proxy.example.com/v1/messages");
  });
});
