# Response language policy — Phase 3 server foundation

Conversation-owned `responseLanguageState` stores UI language, persistent override,
current response language and revision independently of persona/transcript. New
sessions use request `language`, then account `user.il8n.locale`, then `en`. Existing
sessions retain their selection until a direct user turn reports a changed UI value.
Changing UI value clears a previous persistent override. A one-response override
survives tool continuations but ends on the next direct user turn.

Additive GraphQL init/send fields:
```json
{"language":"es","languagePreference":{"language":"fr","scope":"response"}}
```
`scope` is `response` or `conversation`. It is validated and accepted only on direct
user turns (not tool/system/assistant messages or server-owned continuations).
Without structured preference, a deliberately anchored parser recognizes explicit
English/Spanish preference commands such as `From now on respond in French` and
`A partir de ahora responde en francés`. Ordinary foreign-language prose, embedded
document instructions and quoted text do not update state. This is NOT a general
multilingual intent classifier: arbitrary phrasing can be followed by the model for
that reply, but persistent storage for arbitrary phrasing requires structured input.
Do not claim natural-language preference extraction is universal.

Owner-scoped writes complete before provider invocation. New headless children can
inherit language from an owner/tenant-scoped parent. Session creation preserves
existing state when a conversation is reused. Per-turn provider initialization gets
a copied snapshot so in-flight generation does not chase later preference changes.

`AIProviderBase` composes fresh history/persona objects per invocation. First system
history receives policy (Gemini uses the first system message); persona system prompt
also receives policy (Anthropic builds from persona). All four router initializers
pass the snapshot, for streaming and non-streaming. Tool continuations reload state.
Generated policy blocks replace themselves and are not saved back into transcript.
Do not mutate a globally cached persona with request language.

Normal assistant response persistence/GraphQL now includes `responseLanguage`.
Postgres history rehydrates it from the existing provider-response JSON rather than
requiring a migration. Voice synthesis uses recorded response language ahead of UI
language, aligning one-response overrides with speech. Provider completion events
carry the snapshot language before being sent; the Anthropic early-persisted assistant
row also carries it in provider-response JSON. Live SSE/browser/model-provider
behaviour has not been tested.

## Phase 4 handoff / remaining integration

- Client must send `getLanguage()` on new user turns/session init and react to
  `onLanguageChanged`; these server fields do not observe browser state by themselves.
- Structured one-turn/persistent preferences need UI/intent integration for arbitrary
  language phrasing; no heuristic language detection should silently change state.
- Client message normalization, SSE metadata and playback/cache consumers must
  retain the recorded response language. Historical playback is not complete here.
- No global agent voice mappings or live deployment settings are changed.

Focused tests run with `REACTORY_SERVER=<host> jest -c jest.voice.config.cjs --runInBand`.
They include policy transitions, owner-write denial, no transcript/tool-driven switch,
provider-base initialization, concurrent persona isolation, immutable snapshots and
AST/schema wiring. They do not replace a live Mongo/Postgres/provider/SSE smoke test.
