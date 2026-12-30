import { assertNoThinkingRawConflict } from '../thinking';
import { ReactorProviderConfig } from "../../../types/model.types";
import { namedToolInstruction, refusesForcedToolChoice, toNativeOutputSchema } from "./claudeStructuredOutput";

/**
 * Pure translation functions that convert the normalized {@link ReactorProviderConfig}
 * into each provider's native SDK payload fragment.
 *
 * These are intentionally free of SDK/network dependencies so they can be unit
 * tested in isolation. Each provider service calls its translator and merges the
 * returned fragment into the request it sends to the underlying SDK.
 */

const DEFAULT_SCHEMA_NAME = "response";

function rejectRawRouting(config: ReactorProviderConfig): void {
  if (config.raw && ['model', 'modelId', 'model_id', 'messages'].some(key => key in config.raw!)) {
    throw new Error('Raw fields cannot change authorized model routing or transcript');
  }
}


/**
 * Parse a structured-output response body into a plain object.
 *
 * Returns `undefined` when structured output was not requested, the content is
 * absent, or the content is a string that does not parse as JSON (the raw string
 * remains available on the message's `content`). If the content is already an
 * object it is returned as-is.
 */
export function parseStructuredContent(
  content: any,
  config?: ReactorProviderConfig,
): any | undefined {
  if (!config?.structuredOutput) return undefined;
  if (content == null) return undefined;
  if (typeof content === "object") return content;
  if (typeof content !== "string") return undefined;
  try {
    return JSON.parse(content);
  } catch {
    return undefined;
  }
}

/**
 * Structured output is mutually exclusive with function-calling tools on Gemini,
 * and collides with the server-side AUTO tool-execution loop on Anthropic. When a
 * caller requests structured output we disable tools for the turn unless they have
 * explicitly asked for a tool via `toolChoice`.
 */
export function structuredOutputDisablesTools(
  config?: ReactorProviderConfig,
): boolean {
  if (!config?.structuredOutput) return false;
  // An explicit tool choice overrides the default suppression.
  if (config.toolChoice && typeof config.toolChoice === "object") return false;
  return true;
}

/**
 * OpenAI-compatible (openai / x-ai / copilot / azure-openai).
 * Produces a partial of `ChatCompletionCreateParams`.
 * Requires openai SDK >= 4.55 for `response_format.json_schema`.
 */
export function toOpenAIParams(
  config?: ReactorProviderConfig,
): Record<string, any> {
  const out: Record<string, any> = {};
  if (!config) return out;
  rejectRawRouting(config);
  if (config.thinking && Object.keys(config.thinking).length && !config.resolvedThinking) throw new Error('Thinking preferences require conversation-level resolution');
  if (config.resolvedThinking) assertNoThinkingRawConflict(config.raw);

  if (config.structuredOutput) {
    const { schema, name, strict } = config.structuredOutput;
    out.response_format = {
      type: "json_schema",
      json_schema: {
        name: name || DEFAULT_SCHEMA_NAME,
        strict: strict !== false,
        schema,
      },
    };
  }

  if (typeof config.temperature === "number") out.temperature = config.temperature;
  if (typeof config.topP === "number") out.top_p = config.topP;
  if (typeof config.maxTokens === "number") out.max_tokens = config.maxTokens;
  if (config.stopSequences?.length) out.stop = config.stopSequences;
  if (config.reasoningEffort) out.reasoning_effort = config.reasoningEffort;

  if (config.toolChoice === "none") out.tool_choice = "none";
  else if (config.toolChoice === "auto") out.tool_choice = "auto";
  else if (config.toolChoice && typeof config.toolChoice === "object") {
    out.tool_choice = {
      type: "function",
      function: { name: config.toolChoice.name },
    };
  }

  if (config.raw) Object.assign(out, config.raw);
  if (config.resolvedThinking) Object.assign(out, config.resolvedThinking);
  return out;
}

/**
 * Ollama. Produces `{ format?, options? }` fragment for `ollama.chat(...)`.
 * `format` accepts a JSON schema object (structured output) in ollama >= 0.5.
 */
export function toOllamaParams(
  config?: ReactorProviderConfig,
): { format?: any; options?: Record<string, any> } {
  const out: { format?: any; options?: Record<string, any> } = {};
  if (!config) return out;
  rejectRawRouting(config);
  if (config.thinking && Object.keys(config.thinking).length && !config.resolvedThinking) throw new Error('Thinking preferences require conversation-level resolution');
  if (config.resolvedThinking) assertNoThinkingRawConflict(config.raw);

  if (config.structuredOutput) {
    out.format = config.structuredOutput.schema;
  }

  const options: Record<string, any> = {};
  if (typeof config.temperature === "number") options.temperature = config.temperature;
  if (typeof config.topP === "number") options.top_p = config.topP;
  if (typeof config.maxTokens === "number") options.num_predict = config.maxTokens;
  if (config.stopSequences?.length) options.stop = config.stopSequences;
  if (Object.keys(options).length > 0) out.options = options;

  if (config.raw) Object.assign(out, config.raw);
  if (config.resolvedThinking) Object.assign(out, config.resolvedThinking);
  return out;
}

/**
 * Gemini (@google/genai). Produces a partial of `GenerateContentConfig` to merge
 * into the session `chatConfig`. Uses `responseJsonSchema` (raw JSON Schema) which
 * avoids converting to a Gemini `Schema` and the property-less-object downgrade
 * that the function-calling Schema converters apply.
 */
export function toGeminiConfig(
  config?: ReactorProviderConfig,
): Record<string, any> {
  const out: Record<string, any> = {};
  if (!config) return out;
  rejectRawRouting(config);
  if (config.thinking && Object.keys(config.thinking).length && !config.resolvedThinking) throw new Error('Thinking preferences require conversation-level resolution');
  if (config.resolvedThinking) assertNoThinkingRawConflict(config.raw);

  if (config.structuredOutput) {
    out.responseMimeType = "application/json";
    out.responseJsonSchema = config.structuredOutput.schema;
  }

  if (typeof config.temperature === "number") out.temperature = config.temperature;
  if (typeof config.topP === "number") out.topP = config.topP;
  if (typeof config.maxTokens === "number") out.maxOutputTokens = config.maxTokens;
  if (config.stopSequences?.length) out.stopSequences = config.stopSequences;
  if (config.responseModalities?.length) {
    out.responseModalities = config.responseModalities.map((m) => m.toUpperCase());
  }

  if (config.raw) Object.assign(out, config.raw);
  if (config.resolvedThinking) Object.assign(out, config.resolvedThinking);
  return out;
}

/**
 * Anthropic. Structured output is a forced tool call: a synthetic tool whose
 * `input_schema` is the caller's schema, selected via `tool_choice`. Models that
 * refuse a forced tool (see claudeStructuredOutput.ts) get the schema as
 * `outputFormat` instead, for `output_config.format`, and answer in text.
 *
 * Returns the synthetic tool (if any), the `tool_choice`, and sampling params.
 * The service is responsible for (a) adding `tool` to the request `tools` array,
 * (b) treating the resulting `tool_use` block as the structured result rather
 * than dispatching it to the macro executor, and (c) sending `outputFormat` and
 * `toolInstruction`, which stands in for a tool choice by name on those models.
 */
export function toAnthropicParams(config?: ReactorProviderConfig, modelId?: string): {
  tool?: { name: string; description: string; input_schema: any };
  tool_choice?: any;
  params: Record<string, any>;
  structuredToolName?: string;
  outputFormat?: { type: "json_schema"; schema: Record<string, any> };
  toolInstruction?: string;
} {
  const params: Record<string, any> = {};
  if (!config) return { params };
  rejectRawRouting(config);
  if (config.thinking && Object.keys(config.thinking).length && !config.resolvedThinking) throw new Error('Thinking preferences require conversation-level resolution');
  if (config.resolvedThinking) assertNoThinkingRawConflict(config.raw);

  if (typeof config.temperature === "number") params.temperature = config.temperature;
  if (typeof config.topP === "number") params.top_p = config.topP;
  if (typeof config.maxTokens === "number") params.max_tokens = config.maxTokens;
  if (config.stopSequences?.length) params.stop_sequences = config.stopSequences;

  if (refusesForcedToolChoice(modelId)) {
    const named = typeof config.toolChoice === "object" ? config.toolChoice?.name : undefined;
    if (config.raw) Object.assign(params, config.raw);
    return {
      params,
      ...(named ? { tool_choice: { type: "auto" }, toolInstruction: namedToolInstruction(named) } : {}),
      ...(typeof config.toolChoice === "string" ? { tool_choice: { type: config.toolChoice } } : {}),
      ...(config.structuredOutput
        ? { outputFormat: { type: "json_schema" as const, schema: toNativeOutputSchema(config.structuredOutput.schema) } }
        : {}),
    };
  }

  let tool;
  let tool_choice;
  let structuredToolName;
  if (config.structuredOutput) {
    structuredToolName = config.structuredOutput.name || DEFAULT_SCHEMA_NAME;
    tool = {
      name: structuredToolName,
      description:
        "Return the response as structured data matching the provided JSON schema.",
      input_schema: config.structuredOutput.schema,
    };
    tool_choice = { type: "tool", name: structuredToolName };
  } else if (config.toolChoice === "none") {
    tool_choice = { type: "none" };
  } else if (config.toolChoice === "auto") {
    tool_choice = { type: "auto" };
  } else if (config.toolChoice && typeof config.toolChoice === "object") {
    tool_choice = { type: "tool", name: config.toolChoice.name };
  }

  if (config.raw) Object.assign(params, config.raw);
  return { tool, tool_choice, params, structuredToolName };
}

/**
 * Amazon Bedrock Converse API. Like Anthropic, structured output is a forced
 * tool call: a synthetic tool whose `inputSchema` is the caller's schema,
 * selected through `toolChoice`. Claude models that refuse a forced tool get
 * `textFormat` (for `outputConfig`) and `toolInstruction` instead. Converse has no "none" tool choice, so
 * `toolChoice: "none"` is reported as `disableTools` and the service sends no
 * tools for the turn.
 *
 * Returns the synthetic tool (if any), the Converse `toolChoice`, the
 * `inferenceConfig` overrides, and `additionalModelRequestFields` (from `raw`,
 * which Converse passes through to the model unchanged).
 */
export function toBedrockConverseParams(config?: ReactorProviderConfig, modelId?: string): {
  tool?: { toolSpec: { name: string; description: string; inputSchema: { json: any } } };
  toolChoice?: { auto: {} } | { any: {} } | { tool: { name: string } };
  disableTools: boolean;
  inferenceConfig: { temperature?: number; topP?: number; maxTokens?: number; stopSequences?: string[] };
  additionalModelRequestFields?: Record<string, any>;
  structuredToolName?: string;
  textFormat?: { type: "json_schema"; structure: { jsonSchema: { schema: string; name: string } } };
  toolInstruction?: string;
} {
  const inferenceConfig: { temperature?: number; topP?: number; maxTokens?: number; stopSequences?: string[] } = {};
  if (!config) return { inferenceConfig, disableTools: false };
  rejectRawRouting(config);
  if (config.thinking && Object.keys(config.thinking).length && !config.resolvedThinking) throw new Error('Thinking preferences require conversation-level resolution');
  if (config.resolvedThinking) assertNoThinkingRawConflict(config.raw);

  if (typeof config.temperature === "number") inferenceConfig.temperature = config.temperature;
  if (typeof config.topP === "number") inferenceConfig.topP = config.topP;
  if (typeof config.maxTokens === "number") inferenceConfig.maxTokens = config.maxTokens;
  if (config.stopSequences?.length) inferenceConfig.stopSequences = config.stopSequences;

  let tool;
  let toolChoice;
  let structuredToolName;
  let textFormat;
  let toolInstruction;
  let disableTools = false;
  const refusesForced = refusesForcedToolChoice(modelId);
  if (config.structuredOutput && refusesForced) {
    textFormat = {
      type: "json_schema" as const,
      structure: {
        // Converse takes the schema as a JSON string.
        jsonSchema: {
          schema: JSON.stringify(toNativeOutputSchema(config.structuredOutput.schema)),
          name: config.structuredOutput.name || DEFAULT_SCHEMA_NAME,
        },
      },
    };
  }
  if (config.structuredOutput && !refusesForced) {
    structuredToolName = config.structuredOutput.name || DEFAULT_SCHEMA_NAME;
    tool = {
      toolSpec: {
        name: structuredToolName,
        description: "Return the response as structured data matching the provided JSON schema.",
        inputSchema: { json: config.structuredOutput.schema },
      },
    };
    toolChoice = { tool: { name: structuredToolName } };
  } else if (config.toolChoice === "none") {
    disableTools = true;
  } else if (config.toolChoice === "auto") {
    toolChoice = { auto: {} };
  } else if (config.toolChoice && typeof config.toolChoice === "object") {
    if (refusesForced) {
      toolChoice = { auto: {} };
      toolInstruction = namedToolInstruction(config.toolChoice.name);
    } else {
      toolChoice = { tool: { name: config.toolChoice.name } };
    }
  }

  const additionalModelRequestFields = config.raw ? { ...config.raw } : undefined;
  return {
    tool, toolChoice, disableTools, inferenceConfig, additionalModelRequestFields, structuredToolName,
    ...(textFormat ? { textFormat } : {}),
    ...(toolInstruction ? { toolInstruction } : {}),
  };
}
