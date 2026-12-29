# Capability profiles

PR #126 added the thinking controls but no capability data, so every model showed "Thinking controls are not configured for this model". This supersedes the "no backfill" line of `00-contract.md`; the rule against guessing stays.

## Where a model's settings come from
1. The model's own entry: the `thinking` block in `providers.yaml` / `~/.reactor/providers.yaml`, or `thinkingConfig` in the database (AI Models editor, Advanced tab). If it sets `supported` or `control`, it is used as it is.
2. Otherwise `ai/providers/thinking-profiles.yaml` supplies the capabilities for exact, documented model ids. The entry's `effort` and `display` remain the defaults. Applied in memory when the registry loads; no database row is written.
3. Otherwise unknown: no control, and requests are unchanged.

To set a model's default level, set `effort` (or `defaultBudget`). To hide the control, set `supported: false`. A user's choice in the chat (Tools > Model & Provider) is saved for that conversation and model, and wins over persona and model defaults.

## GPT-5.4 and later
`/chat/completions` refuses a reasoning effort together with function tools, so the control is offered only where the level can be sent:
- **OpenAI, and Azure at `https://<resource>.openai.azure.com/openai/v1`:** these models use the Responses API for every turn. `providers/openaiEndpoints.ts` decides this from the endpoint and the model; the protocol is `openai-responses`.
- **Amazon Bedrock:** the same `reasoning` field, in Converse's `additionalModelRequestFields`. Forced structured output sends no thinking field.
- **Copilot, Azure with an `api-version`, gateways:** no control. If a user's own credentials point to such an endpoint although the registry's does not, the turn runs without the level and the session log says so.

Off is sent as effort `none`. GPT-5.4 is off by default, as at OpenAI. The others think at medium.

## Not covered
- **Claude Sonnet 5.5 off:** needs `thinking: {type: "between_tools"}`, which no adapter sends.
- **xAI, Ollama, gateway models that are not Claude:** levels not verified. Configure them in the editor.
