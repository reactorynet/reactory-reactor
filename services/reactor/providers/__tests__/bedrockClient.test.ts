// The names start with "mock" so that Jest allows them in the hoisted module factories below.
const mockSentCommands: any[] = [];
const mockCredentials = jest.fn();
const mockSend = jest.fn();
const mockClientConfigs: any[] = [];

jest.mock("@aws-sdk/client-bedrock-runtime", () => ({
  BedrockRuntimeClient: jest.fn().mockImplementation((config: any) => {
    mockClientConfigs.push(config);
    return {
      config: { credentials: mockCredentials },
      send: (command: any) => {
        mockSentCommands.push(command);
        return mockSend(command);
      },
    };
  }),
  ConverseCommand: jest.fn().mockImplementation((input: any) => ({ input })),
}));

const mockFromNodeProviderChain = jest.fn((init: any) => ({ kind: "chain", init }));
const mockFromTemporaryCredentials = jest.fn((options: any) => ({ kind: "assumed", options }));
jest.mock("@aws-sdk/credential-providers", () => ({
  fromNodeProviderChain: (init: any) => mockFromNodeProviderChain(init),
  fromTemporaryCredentials: (options: any) => mockFromTemporaryCredentials(options),
}));

import {
  clearBedrockClientCache,
  createBedrockCredentialProvider,
  describeBedrockError,
  getBedrockRuntimeClient,
  isAwsCredentialError,
  resolveBedrockConnectionSettings,
  testBedrockConnection,
} from "../bedrockClient";

/**
 * The Bedrock client helper: where (region, endpoint) and as whom (default
 * chain, profile, assumed role) a provider calls AWS, and the connection test.
 */
describe("bedrockClient", () => {
  beforeEach(() => {
    clearBedrockClientCache();
    mockSentCommands.length = 0;
    mockClientConfigs.length = 0;
    mockCredentials.mockReset();
    mockSend.mockReset();
    mockFromNodeProviderChain.mockClear();
    mockFromTemporaryCredentials.mockClear();
  });

  describe("resolveBedrockConnectionSettings", () => {
    it("reads region, profile and role from the provider", () => {
      expect(
        resolveBedrockConnectionSettings({
          id: "bedrock-eu",
          aws: { region: "eu-central-1", profile: "bedrock", roleArn: "arn:aws:iam::123456789012:role/x" },
        }, {}),
      ).toEqual({ region: "eu-central-1", profile: "bedrock", roleArn: "arn:aws:iam::123456789012:role/x" });
    });

    it("falls back to AWS_REGION, then AWS_DEFAULT_REGION", () => {
      expect(resolveBedrockConnectionSettings({ id: "b" }, { AWS_REGION: "us-west-2" }).region).toBe("us-west-2");
      expect(resolveBedrockConnectionSettings({ id: "b" }, { AWS_DEFAULT_REGION: "ap-southeast-2" }).region).toBe(
        "ap-southeast-2",
      );
    });

    it("refuses a provider with no region anywhere", () => {
      expect(() => resolveBedrockConnectionSettings({ id: "bedrock-x" }, {})).toThrow(/bedrock-x.*no AWS region/);
    });

    it("uses an https endpoint override and ignores anything else", () => {
      const vpc = "https://vpce-1.bedrock-runtime.eu-central-1.vpce.amazonaws.com";
      expect(resolveBedrockConnectionSettings({ aws: { region: "eu-central-1" }, endpointUrl: vpc }, {}).endpoint).toBe(vpc);
      expect(
        resolveBedrockConnectionSettings({ aws: { region: "eu-central-1" }, endpointUrl: "http://plain.example.com" }, {}),
      ).not.toHaveProperty("endpoint");
      expect(
        resolveBedrockConnectionSettings({ aws: { region: "eu-central-1" }, endpointUrl: "https://q.amazonaws.com" }, {})
          .endpoint,
      ).toBe("https://q.amazonaws.com");
    });
  });

  describe("credentials", () => {
    it("uses the default chain, or the named profile, when no role is set", () => {
      expect(createBedrockCredentialProvider({ region: "eu-central-1" })).toEqual({ kind: "chain", init: {} });
      expect(createBedrockCredentialProvider({ region: "eu-central-1", profile: "bedrock" })).toEqual({
        kind: "chain",
        init: { profile: "bedrock" },
      });
      expect(mockFromTemporaryCredentials).not.toHaveBeenCalled();
    });

    it("assumes the role with the chain's credentials, in the provider's region", () => {
      createBedrockCredentialProvider({
        region: "eu-central-1",
        profile: "base",
        roleArn: "arn:aws:iam::123456789012:role/bedrock",
      });
      expect(mockFromTemporaryCredentials).toHaveBeenCalledWith({
        masterCredentials: { kind: "chain", init: { profile: "base" } },
        params: { RoleArn: "arn:aws:iam::123456789012:role/bedrock", RoleSessionName: "reactory-bedrock" },
        clientConfig: { region: "eu-central-1" },
      });
    });

    it("shares one client per distinct settings", () => {
      const a = getBedrockRuntimeClient({ region: "eu-central-1", profile: "p" });
      const b = getBedrockRuntimeClient({ region: "eu-central-1", profile: "p" });
      const c = getBedrockRuntimeClient({ region: "eu-west-1", profile: "p" });
      expect(a).toBe(b);
      expect(c).not.toBe(a);
      expect(mockClientConfigs.map((cfg) => cfg.region)).toEqual(["eu-central-1", "eu-west-1"]);
    });
  });

  describe("errors", () => {
    it("recognises credential errors", () => {
      expect(isAwsCredentialError({ name: "CredentialsProviderError", message: "x" })).toBe(true);
      expect(isAwsCredentialError({ name: "Error", message: "The SSO session associated with this profile has expired" })).toBe(true);
      expect(isAwsCredentialError({ name: "ThrottlingException", message: "slow down" })).toBe(false);
    });

    it("names the region and model, and hints at SSO for credential errors", () => {
      const settings = { region: "eu-central-1", profile: "bedrock" };
      expect(describeBedrockError({ name: "CredentialsProviderError", message: "Token is expired" }, settings)).toMatch(
        /Could not load AWS credentials for Amazon Bedrock \(eu-central-1\).*profile 'bedrock'.*aws sso login/,
      );
      expect(describeBedrockError({ name: "AccessDeniedException", message: "no access" }, settings, "m1")).toMatch(
        /refused the request for model m1.*may invoke this model/,
      );
      expect(describeBedrockError({ name: "ValidationException", message: "bad" }, settings, "m1")).toBe(
        "Amazon Bedrock (eu-central-1) request failed for model m1: ValidationException: bad",
      );
    });
  });

  describe("testBedrockConnection", () => {
    const settings = { region: "eu-central-1" };

    it("fails with the credential error when credentials cannot be loaded", async () => {
      mockCredentials.mockRejectedValue(Object.assign(new Error("SSO session expired"), { name: "CredentialsProviderError" }));
      const result = await testBedrockConnection(settings, "m1");
      expect(result.success).toBe(false);
      expect(result.message).toMatch(/Could not load AWS credentials/);
      expect(mockSentCommands).toHaveLength(0);
    });

    it("succeeds on credentials alone when no model is given", async () => {
      mockCredentials.mockResolvedValue({ accessKeyId: "AKIA", secretAccessKey: "s" });
      const result = await testBedrockConnection(settings);
      expect(result.success).toBe(true);
      expect(result.message).toMatch(/AWS credentials loaded/);
      expect(mockSentCommands).toHaveLength(0);
    });

    it("sends the model a short prompt with a small token limit", async () => {
      mockCredentials.mockResolvedValue({ accessKeyId: "AKIA", secretAccessKey: "s" });
      mockSend.mockResolvedValue({ stopReason: "end_turn" });
      const result = await testBedrockConnection(settings, "eu.amazon.nova-micro-v1:0");
      expect(result.success).toBe(true);
      expect(mockSentCommands[0].input).toMatchObject({
        modelId: "eu.amazon.nova-micro-v1:0",
        inferenceConfig: { maxTokens: 16 },
      });
    });

    it("reports a refused model call", async () => {
      mockCredentials.mockResolvedValue({ accessKeyId: "AKIA", secretAccessKey: "s" });
      mockSend.mockRejectedValue(Object.assign(new Error("not allowed"), { name: "AccessDeniedException" }));
      const result = await testBedrockConnection(settings, "m1");
      expect(result.success).toBe(false);
      expect(result.message).toMatch(/refused the request for model m1/);
    });
  });
});
