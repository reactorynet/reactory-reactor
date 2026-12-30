import { addToLatestQuestion, refusesForcedToolChoice, toNativeOutputSchema } from "../claudeStructuredOutput";
import { toAnthropicParams, toBedrockConverseParams } from "../providerConfigTranslators";

const SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};

describe("refusesForcedToolChoice", () => {
  it.each([
    "claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-5", "claude-sonnet-5-6",
    "claude-fable-5-1", "claude-fable-5-2", "claude-mythos-5-2",
    "us.anthropic.claude-opus-5-5", "global.anthropic.claude-sonnet-5-6-20261101-v1:0", "anthropic/claude-opus-5.6",
  ])("is true for %s", (id) => expect(refusesForcedToolChoice(id)).toBe(true));

  it.each([
    "claude-opus-5", "claude-sonnet-5", "claude-fable-5", "claude-opus-4-8", "claude-haiku-5-5", "claude-haiku-4-5",
    "claude-opus-4-20250514", "claude-opus-5-20260401", "claude-sonnet-4-5-20250929", "claude-3-7-sonnet-20250219",
    "us.amazon.nova-pro-v1:0", "gpt-5", undefined,
  ])("is false for %s, which keeps the forced tool", (id) => expect(refusesForcedToolChoice(id)).toBe(false));
});

describe("toNativeOutputSchema", () => {
  it("leaves a schema that is already within the subset as it is", () => {
    expect(toNativeOutputSchema(SCHEMA)).toEqual(SCHEMA);
  });

  it("closes every object, including nested, nullable and referenced ones, without touching the input", () => {
    const schema = {
      type: "object",
      properties: {
        nodes: { type: "array", items: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
        owner: { type: ["object", "null"], properties: { id: { type: "string" } }, additionalProperties: true },
        ref: { $ref: "#/definitions/Item" },
      },
      definitions: { Item: { type: "object", properties: { n: { type: "integer" } } } },
    };
    const before = JSON.parse(JSON.stringify(schema));
    const out = toNativeOutputSchema(schema);
    expect(out.additionalProperties).toBe(false);
    expect(out.properties.nodes.items).toEqual({
      type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false,
    });
    expect(out.properties.owner).toEqual({
      type: ["object", "null"], properties: { id: { type: "string" } }, additionalProperties: false,
    });
    expect(out.properties.ref).toEqual({ $ref: "#/definitions/Item" });
    expect(out.definitions.Item.additionalProperties).toBe(false);
    expect(schema).toEqual(before);
  });

  it("moves constraints the API refuses into the description", () => {
    const out = toNativeOutputSchema({
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        score: { type: "integer", minimum: 1, maximum: 5, description: "Rating." },
        tags: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 4 },
        when: { type: "string", format: "date-time" },
        phone: { type: "string", format: "phone" },
        code: { type: "string", pattern: "^[A-Z]+$" },
        odd: { type: "string", pattern: "^(?!x)" },
      },
    });
    expect(out).not.toHaveProperty("$schema");
    expect(out.properties).toEqual({
      score: { type: "integer", description: 'Rating.\n\nConstraints: {"minimum":1,"maximum":5}' },
      tags: { type: "array", items: { type: "string" }, description: 'Constraints: {"minItems":2,"maxItems":4}' },
      when: { type: "string", format: "date-time" },
      phone: { type: "string", description: 'Constraints: {"format":"phone"}' },
      code: { type: "string", pattern: "^[A-Z]+$" },
      odd: { type: "string", description: 'Constraints: {"pattern":"^(?!x)"}' },
    });
  });

  it("sends oneOf as anyOf, and never a union beside type or properties", () => {
    expect(toNativeOutputSchema({ type: "string", title: "Id", oneOf: [{ type: "string" }, { type: "null" }] })).toEqual({
      title: "Id", anyOf: [{ type: "string" }, { type: "null" }],
    });
    const out = toNativeOutputSchema({ ...SCHEMA, anyOf: [{ required: ["answer"] }] });
    expect(out).not.toHaveProperty("anyOf");
    expect(out.properties).toEqual(SCHEMA.properties);
    expect(out.description).toContain("anyOf");
  });

  it("refuses an object with arbitrary keys, which could only ever come back empty", () => {
    expect(() => toNativeOutputSchema({ type: "object" })).toThrow(/at \$ lists no properties/);
    expect(() => toNativeOutputSchema({
      type: "object", properties: { meta: { type: "object", additionalProperties: { type: "string" } } },
    })).toThrow(/at \$\.meta/);
    expect(toNativeOutputSchema({ type: "object", additionalProperties: false })).toEqual({ type: "object", additionalProperties: false });
  });
});

describe("translators for models that refuse a forced tool", () => {
  it("Anthropic: the schema is an output format, with no tool and no tool choice", () => {
    const out = toAnthropicParams({ structuredOutput: { schema: SCHEMA, name: "extraction" }, maxTokens: 900 }, "claude-opus-5-6");
    expect(out).toEqual({ params: { max_tokens: 900 }, outputFormat: { type: "json_schema", schema: SCHEMA } });
  });

  it("Bedrock: the schema is a JSON string in textFormat, with no tool and no tool choice", () => {
    const out = toBedrockConverseParams({ structuredOutput: { schema: SCHEMA, name: "extraction" } }, "us.anthropic.claude-sonnet-5-5");
    expect(out.tool).toBeUndefined();
    expect(out.toolChoice).toBeUndefined();
    expect(out.structuredToolName).toBeUndefined();
    expect(out.textFormat).toEqual({
      type: "json_schema", structure: { jsonSchema: { schema: JSON.stringify(SCHEMA), name: "extraction" } },
    });
  });

  it("turns a tool choice by name into auto plus an instruction", () => {
    const anthropic = toAnthropicParams({ toolChoice: { name: "search" } }, "claude-sonnet-5-5");
    expect(anthropic.tool_choice).toEqual({ type: "auto" });
    expect(anthropic.toolInstruction).toContain("`search`");
    const bedrock = toBedrockConverseParams({ toolChoice: { name: "search" } }, "eu.anthropic.claude-opus-5-5");
    expect(bedrock.toolChoice).toEqual({ auto: {} });
    expect(bedrock.toolInstruction).toContain("`search`");
  });

  it("leaves auto and none alone", () => {
    expect(toAnthropicParams({ toolChoice: "none" }, "claude-opus-5-6")).toEqual({ params: {}, tool_choice: { type: "none" } });
    expect(toAnthropicParams({ toolChoice: "auto" }, "claude-opus-5-6")).toEqual({ params: {}, tool_choice: { type: "auto" } });
    expect(toBedrockConverseParams({ toolChoice: "none" }, "us.anthropic.claude-opus-5-5").disableTools).toBe(true);
  });

  it.each(["claude-opus-4-8", "claude-sonnet-5", "claude-haiku-5-5"])("keeps the forced tool for %s", (id) => {
    const config = { structuredOutput: { schema: SCHEMA, name: "extraction" } };
    expect(toAnthropicParams(config, id)).toEqual(toAnthropicParams(config));
    expect(toAnthropicParams(config, id).tool_choice).toEqual({ type: "tool", name: "extraction" });
    expect(toBedrockConverseParams(config, `us.anthropic.${id}`).toolChoice).toEqual({ tool: { name: "extraction" } });
  });
});

describe("addToLatestQuestion", () => {
  const isToolResult = (b: any) => b.type === "tool_result";
  const nudge = { type: "text", text: "nudge" };

  it("stays on the question while tool results are added after it", () => {
    const messages: any[] = [
      { role: "user", content: "old" }, { role: "assistant", content: "a" }, { role: "user", content: "new" },
    ];
    const first = addToLatestQuestion(messages, nudge, isToolResult);
    expect(first[2].content).toEqual([{ type: "text", text: "new" }, nudge]);
    expect(messages[2].content).toBe("new");

    const later = addToLatestQuestion(
      [...messages, { role: "assistant", content: [{ type: "tool_use" }] }, { role: "user", content: [{ type: "tool_result" }] }],
      nudge, isToolResult,
    );
    expect(later.slice(0, 3)).toEqual(first);
    expect(later[4].content).toEqual([{ type: "tool_result" }]);
  });
});
