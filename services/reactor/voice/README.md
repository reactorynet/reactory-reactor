# Language-aware agent voice configuration (Phase 1)

`IAIAppearance.voiceMappings` is additive. Existing `voice: string[]` remains valid.
Both YAML loader and TypeScript resolver normalize mappings with the same validator.

```yaml
appearance:
  voice: [am_adam]
  voiceMappings:
    - language: es
      providerId: local
      engine: kokoro
      voiceId: ef_dora
      speed: 1.0
```

`providerId` is a **speech adapter**, not the agent's LLM provider. Engine IDs
identify the speech backend within that adapter. Configuration contains identifiers
only: credentials, endpoint URLs and unknown mapping fields are rejected. Speed is
optional (0.5–2). Locale tags are canonical BCP47; duplicate normalized languages
are errors. The engine's phonemizer locale is catalogue metadata, not a UI language.

## Layering and round-trip

Loading, saving, converting and overriding personas preserve appearance. Omitted
appearance/mappings inherit. An empty mapping array clears mappings; it does not
clear legacy voices. Each supplied locale replaces that locale while retaining
other mappings. Legacy voice arrays and other appearance properties use shallow
replacement when explicitly supplied. Inputs are not mutated. Restricted user
layers cannot bypass later per-principal catalogue permission checks.

## Resolver contract

`resolveAgentVoice` is pure and performs no I/O. Its caller supplies an authoritative
catalogue projection with providerId, engine, voiceId, BCP47 language, optional engine
locale, and explicit `available`/`allowed` flags evaluated for the current principal.
Missing flags fail closed. Provider/engine outages, disabled voices, consent and
access restrictions must be reflected in these flags. Never trust a client-supplied
catalogue. Duplicate provider/engine/voice identities are rejected as ambiguous.

Order: compatible explicit selection → exact agent locale → base agent language →
compatible legacy voice array → exact/base application default → compatible catalogue
voice. Generic catalogue selection prefers an exact locale only when the request names
a region or script (`es-MX`, `en-GB`); then the configured engine preference
(`REACTOR_SPEECH_ENGINE_PREFERENCE`, comma-separated, default `kokoro`); then lexical
identity order (independent of catalogue ordering). A bare request such as `es` gives
no bonus to rows labelled `es`, so an engine that labels voices with bare tags cannot
win every fallback just because its id sorts first. Accent fallback is permitted;
different base languages or writing systems are not (`nb` is treated as `no`). Language
tags must start with a 2–3 letter ISO 639 code. A bad mapping cannot relabel an English voice
as Spanish. Invalid configuration throws; a valid configuration without usable speech
returns `available: false` with a reason. Text response language must remain unchanged.

Successful resolution includes requested language, actual catalogue voice language
(`effectiveLanguage`), provider/engine/voice, optional engineLocale/speed, selection
source and fallback diagnostics. `effectiveLanguage` here describes the **voice**, not
an instruction to change the response language. Empty fallback diagnostics mean no
higher-priority attempted candidate was rejected. Language matching does not infer
capabilities from the voice ID.

## Boundaries / next phases

This does not yet replace the Node speech adapter's allow-list, call Python, expose
new GraphQL fields, update client playback/cache keys, inject language prompts or
change any live agent voice. Phase 2 must project the real speech catalogue and
capability/access decisions into this resolver and forward its result end-to-end.
Do not cache user access decisions on shared persona objects.

## Tests

`__tests__/unit/AgentVoice.unit.test.ts` covers YAML/TS parity, file round-trip,
layering, restricted layers, validation, explicit/exact/base/legacy/app/catalogue
precedence, availability/access, engine collisions, script compatibility and no
wrong-language fallback. Existing persona loader/profile suites provide regressions.
The Reactor module normally runs within the host server's Jest configuration;
standalone worktrees need module aliases pointing `@reactory/server-modules/reactory-reactor`
to the worktree and `@reactory/server-core` to the host server source.

Focused reproducible run (ts-jest disables diagnostics; typechecking is separate):
```sh
REACTORY_SERVER=/path/to/reactory-express-server npx jest -c jest.voice.config.cjs --runInBand
```

## Phase 2 Reactor orchestration

`reactor.ReactorVoiceService@1.0.0` now resolves the current persona and authorized
`speech.SpeechService.getVoiceCatalogue()` for each request. Voice-session start
and response synthesis use this path. GraphQL voice requests accept additive
language/providerId/engine fields; generated text survives speech failure.
Standalone persona-aware synthesis is delegated by the companion speech-module
PR. Deploy both PRs together (speech contract first); old speech modules do not
provide the required catalogue and are rejected rather than silently using English.
Account `user.il8n.locale` is the language fallback until Phase 3 propagates active
response language. No prompt policy or client integration is included here.

Speech problems never block a voice session: if resolution fails (catalogue or
speech module unavailable, missing persona, unknown legacy voice), the session still
starts with `speechAvailable: false` and speech-to-text keeps working. A stored account
locale that is not a valid tag (for example `en_ZA` from before locale validation)
falls back to `en` instead of failing; client-supplied languages are still validated
strictly. GraphQL `null` for `language` or `speed` means "not set".
