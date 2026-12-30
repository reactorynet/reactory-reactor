# Capability profiles

PR #126 added the thinking controls but no capability data, so every model showed "Thinking controls are not configured for this model". This supersedes the "no backfill" line of `00-contract.md`; the rule against guessing stays.

## Where a model's settings come from
1. The model's own entry: the `thinking` block in `providers.yaml` / `~/.reactor/providers.yaml`, or `thinkingConfig` in the database (AI Models editor, Advanced tab). If it sets `supported` or `control`, it is used as it is.
2. Otherwise `ai/providers/thinking-profiles.yaml` supplies the capabilities for exact, documented model ids. The entry's `effort` and `display` remain the defaults. Applied in memory when the registry loads; no database row is written.
3. Otherwise unknown: no control, and requests are unchanged.

To set a model's default level, set `effort` (or `defaultBudget`). To hide the control, set `supported: false`. A user's choice in the chat (Tools > Model & Provider) is saved for that conversation and model, and wins over persona and model defaults.

## Not covered
- **OpenAI, GPT-5.4 and later:** `/v1/chat/completions` refuses `reasoning_effort` with function tools. Needs the Responses API.
- **Claude Sonnet 5.5 off:** needs `thinking: {type: "between_tools"}`, which no adapter sends.
- **xAI, Ollama, gateway models that are not Claude, GPT on Bedrock:** levels not verified. Configure them in the editor.
