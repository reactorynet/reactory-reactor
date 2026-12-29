/**
 * How Claude models that refuse forced tool use get structured output.
 *
 * Structured output on Claude was a forced call of a synthetic schema tool. Claude Opus and
 * Sonnet 5.5+, and Claude Fable and Mythos 5.1+, answer `tool_choice` `tool` or `any` with a 400,
 * on the Claude API and on Amazon Bedrock. They take the schema natively instead, and answer with
 * JSON in a text block. Older models keep the forced tool.
 *
 * https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools#forcing-tool-use
 */

const MODEL_VERSION = /claude-(opus|sonnet|fable|mythos)-(\d{1,2})(?:[-.](\d{1,2}))?(?!\d)/;
/** First 5.x release of each family that refuses a forced tool. */
const FIRST_REFUSING_MINOR: Record<string, number> = { opus: 5, sonnet: 5, fable: 1, mythos: 1 };

/** Reads Claude API ids, Bedrock ids (`us.anthropic.claude-opus-5-5`) and dated ids. */
export function refusesForcedToolChoice(modelId?: string): boolean {
  const match = MODEL_VERSION.exec(modelId ?? "");
  if (!match) return false;
  const major = Number(match[2]);
  return major > 5 || (major === 5 && Number(match[3] ?? 0) >= FIRST_REFUSING_MINOR[match[1]]);
}

const PASSED_THROUGH = ["type", "title", "description", "enum", "const", "default", "required"];
const DROPPED = ["$schema", "$id", "$comment"];
const FORMATS = ["date-time", "time", "date", "duration", "email", "hostname", "uri", "ipv4", "ipv6", "uuid"];
/** Lookaround, word boundaries and backreferences are refused in `pattern`. */
const UNSUPPORTED_PATTERN = /\(\?<?[=!]|\\[bB1-9]/;

const isObject = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/**
 * Rewrites a caller's JSON Schema into the subset native structured output accepts. The forced tool
 * took any schema; the native field refuses open objects, numeric limits, `oneOf` and unknown
 * keywords. Objects are closed, and a constraint that cannot be enforced moves into the
 * description, where the model still reads it.
 *
 * An object that lists no properties is an error: the model could only ever return `{}` for it.
 */
export function toNativeOutputSchema(schema: Record<string, any>, path = "$"): Record<string, any> {
  if (!isObject(schema)) throw new Error(`Structured output schema: expected a schema object at ${path}`);
  if (typeof schema.$ref === "string") {
    return { $ref: schema.$ref, ...convertDefinitions(schema, path) };
  }

  const out: Record<string, any> = convertDefinitions(schema, path);
  const notes: Record<string, any> = {};
  const types = ([] as unknown[]).concat(schema.type ?? []);
  const describesObject = types.includes("object") || isObject(schema.properties);
  const union = schema.anyOf ?? schema.oneOf;
  // A union may not sit beside `type` or `properties`. An object that lists its properties keeps
  // them (the union is then usually a "one of these is required" rule); otherwise the union wins.
  const keepUnion = Array.isArray(union) && !isObject(schema.properties);

  for (const [key, value] of Object.entries(schema)) {
    if (value === undefined || DROPPED.includes(key) || key === "$defs" || key === "definitions") continue;
    if (key === "anyOf" || key === "oneOf") {
      if (!keepUnion) notes[key] = value;
      else if (value === union) out.anyOf = value.map((entry: any, i: number) => toNativeOutputSchema(entry, `${path}.${key}[${i}]`));
    } else if (keepUnion && key !== "title" && key !== "description") {
      if (key !== "type" && key !== "additionalProperties") notes[key] = value;
    } else if (key === "allOf" && Array.isArray(value)) {
      out.allOf = value.map((entry, i) => toNativeOutputSchema(entry, `${path}.allOf[${i}]`));
    } else if (key === "properties" && isObject(value)) {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([name, property]) => [name, toNativeOutputSchema(property, `${path}.${name}`)]),
      );
    } else if (key === "items" && isObject(value)) {
      out.items = toNativeOutputSchema(value, `${path}[]`);
    } else if (
      PASSED_THROUGH.includes(key)
      || (key === "format" && FORMATS.includes(value))
      || (key === "pattern" && !UNSUPPORTED_PATTERN.test(value))
      || (key === "minItems" && (value === 0 || value === 1))
    ) {
      out[key] = value;
    } else if (key !== "additionalProperties") {
      notes[key] = value;
    }
  }

  if (describesObject && !keepUnion) {
    if (schema.additionalProperties !== false && !Object.keys(out.properties ?? {}).length) {
      throw new Error(
        `Structured output schema: the object at ${path} lists no properties, and this model can only return listed ones. `
          + "List its properties, or use an array of key/value objects.",
      );
    }
    out.additionalProperties = false;
  }
  if (Object.keys(notes).length) {
    out.description = [out.description, `Constraints: ${JSON.stringify(notes)}`].filter(Boolean).join("\n\n");
  }
  return out;
}

function convertDefinitions(schema: Record<string, any>, path: string): Record<string, any> {
  const out: Record<string, any> = {};
  for (const key of ["$defs", "definitions"]) {
    if (!isObject(schema[key])) continue;
    out[key] = Object.fromEntries(
      Object.entries(schema[key]).map(([name, entry]) => [name, toNativeOutputSchema(entry as any, `${path}.${key}.${name}`)]),
    );
  }
  return out;
}

/** Stands in for a tool choice by name, which these models refuse. The model can still decline. */
export const namedToolInstruction = (name: string): string => `Call the \`${name}\` tool before you answer this message.`;

/**
 * Adds `block` to the question this turn answers: the last user message that is more than tool
 * results. That place does not move while the tool loop runs. The models that need this refuse a
 * thinking block once anything before it has changed, so neither the system prompt nor the newest
 * message would do. Returns copies; the caller keeps its messages for the next round.
 */
export function addToLatestQuestion<M extends { role?: string; content?: any }>(
  messages: M[],
  block: Record<string, any>,
  isToolResult: (block: any) => boolean,
): M[] {
  const isQuestion = ({ role, content }: M) =>
    role === "user" && (typeof content === "string" || (content ?? []).some((b: any) => !isToolResult(b)));
  let index = messages.length - 1;
  while (index >= 0 && !isQuestion(messages[index])) index--;
  if (index < 0) return messages;
  const { content } = messages[index];
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  return messages.map((message, i) => (i === index ? { ...message, content: [...blocks, block] } : message));
}
