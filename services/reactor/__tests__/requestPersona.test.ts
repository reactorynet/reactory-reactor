/**
 * Per-request persona copies (services/reactor/requestPersona.ts).
 *
 * `getPersona` can return the model registry's own persona object, shared by
 * every user. `sendMessage` used to write the resolved credentials straight
 * onto it whenever no model or provider override applied, so a user without
 * credentials of their own was then served with the previous user's API key
 * or OAuth access-token callback. These tests pin down that a request's copy
 * is its own and that applying credentials never touches the registry object.
 */
import { toRequestPersona, withResolvedCredentials } from "../requestPersona";

const registryPersona = () =>
  ({
    id: "ReactorAIPersona",
    name: "Reactor",
    providerId: "gateway",
    modelId: "model-a",
    tools: [],
    config: { temperature: 0.2, apiBaseURL: "https://gateway.example.com/v1" },
  }) as any;

describe("toRequestPersona", () => {
  it("copies the persona and its config, so writes to the copy never reach the original", () => {
    const shared = registryPersona();
    const copy = toRequestPersona(shared, { modelId: "model-a", providerId: "gateway" });

    expect(copy).not.toBe(shared);
    expect(copy.config).not.toBe(shared.config);
    expect(copy.config).toEqual(shared.config);

    (copy.config as any).apiKey = "user-a-key";
    expect(shared.config).not.toHaveProperty("apiKey");
  });

  it("drops the config when the model or provider is overridden", () => {
    const shared = registryPersona();

    const otherModel = toRequestPersona(shared, { modelId: "model-b", providerId: "gateway" });
    expect(otherModel).toMatchObject({ modelId: "model-b", providerId: "gateway" });
    expect(otherModel).not.toHaveProperty("config");

    const otherProvider = toRequestPersona(shared, { providerId: "openai" });
    expect(otherProvider).toMatchObject({ modelId: "model-a", providerId: "openai" });
    expect(otherProvider).not.toHaveProperty("config");

    // The original keeps its config.
    expect(shared.config).toEqual(registryPersona().config);
  });

  it("never inherits a request-only access-token callback", () => {
    const polluted = { ...registryPersona(), config: { ...registryPersona().config, apiKeyProvider: async () => "token" } };
    expect(toRequestPersona(polluted).config).not.toHaveProperty("apiKeyProvider");
  });
});

describe("withResolvedCredentials", () => {
  it("returns a new persona carrying the user's credentials and leaves the input alone", () => {
    const shared = registryPersona();
    const request = toRequestPersona(shared);
    const apiKeyProvider = async () => "user-a-token";

    const withCreds = withResolvedCredentials(request, { source: "oauth", apiKey: "placeholder", apiKeyProvider });

    expect(withCreds).not.toBe(request);
    expect(withCreds.config).toMatchObject({
      apiKey: "placeholder",
      apiKeyProvider,
      apiBaseURL: "https://gateway.example.com/v1",
      temperature: 0.2,
    });
    expect(request.config).not.toHaveProperty("apiKeyProvider");
    expect(shared.config).not.toHaveProperty("apiKeyProvider");
    expect(shared.config).not.toHaveProperty("apiKey");
  });

  it.each(["none", "persona"] as const)("changes nothing for a %s result", (source) => {
    const request = toRequestPersona(registryPersona());
    expect(withResolvedCredentials(request, { source, apiKey: "ignored" })).toBe(request);
    expect(withResolvedCredentials(request, null)).toBe(request);
  });

  it("serves a second user without credentials nothing of the first user's", () => {
    // The sequence sendMessage runs for two users of the same registry persona.
    const shared = registryPersona();

    const userA = withResolvedCredentials(toRequestPersona(shared), {
      source: "user",
      apiKey: "user-a-key",
      apiKeyProvider: async () => "user-a-token",
    });
    expect(userA.config).toMatchObject({ apiKey: "user-a-key" });

    const userB = withResolvedCredentials(toRequestPersona(shared), { source: "none" });
    expect(userB.config).not.toHaveProperty("apiKey");
    expect(userB.config).not.toHaveProperty("apiKeyProvider");
  });
});
