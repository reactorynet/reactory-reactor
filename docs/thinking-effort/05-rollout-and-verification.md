# Rollout and verification

## Branches and isolation
Backend module and PWA client each use `feat/thinking-effort-controls` in separate worktrees. Bases: backend `be77818`; client `1c8a7f68`. Existing main-checkout auth/access changes were not copied, staged or modified. Sub-agent delegation failed due to an existing conversation user/ObjectId conversion error; implementation was performed directly against the shared specifications.

## Delivered
- Additive capability metadata, per-pair preferences, typed query/mutation and per-request thinking input.
- Server-side metadata and value validation; model-specific serializers for OpenAI-compatible, Anthropic, Gemini, Ollama and Anthropic-on-Bedrock.
- Chat preferences saved independently of model selection and provider credentials, owner/access checks, atomic Mongo pair updates, busy refusal.
- Database metadata supplied to Anthropic/Bedrock thinking logic instead of a separate YAML-only cache for chat requests. Provider listing and thinking resolution refresh DB metadata.
- Initial-turn snapshot including implied defaults; tool-result continuations and explicit approval resume use that snapshot. Raw request configuration is never persisted.
- Conditional model-editor effort-level/budget fields; default distinguished from permitted range.
- Accessible responsive chat controls, bounds/errors, reset, stale-load fencing, active-turn disabling, default/automatic/off distinction.
- New conversations explicitly create an empty session before editing thinking; this avoids a save/remount race and makes no model request.

## Deployment order and data
Deploy server/module first, then client; old servers use the legacy provider query and show controls as unconfigured. Existing JSONB thinkingConfig and Mongo schema are extended, no destructive SQL schema migration is needed. Back up metadata as usual before rollout.

No live catalogue edits or bulk backfill were performed. Models listed in `thinking-profiles.yaml` show controls without any record change (see `12-capability-profiles.md`); any other record must be configured with endpoint-verified capability metadata before controls appear. Legacy single-effort metadata is not evidence of the full allowed set. Unknown endpoints remain unconfigured. In particular, non-Anthropic Bedrock models (including the Astra/Ergo examples) need a separately verified protocol adapter; admin validation refuses to advertise usable controls for them in this release.

Example only (not automatically applied): a verified adaptive Anthropic endpoint supporting low/medium/high may be configured as `{ supported: true, mode: "adaptive", control: "levels", levels: ["low", "medium", "high"], effort: "high" }`. Set canDisable only when verified; false means mandatory. A verified budget model additionally needs budgetMin, budgetMax, budgetStep and optionally defaultBudget/supportsAutoBudget. Do not infer these values from the provider brand.

## UX deviations / follow-up
- The UI labels inheritance as "Use default" with explanatory text, not a fully resolved source badge. A dedicated effective-settings introspection endpoint and debug source display remain follow-up.
- No composer shortcut; Tools is the primary control.
- No live provider calls or interactive browser review performed. Real endpoint canaries, responsive visual review and model metadata onboarding are rollout gates, not claimed complete.
- Existing non-thinking sampling/output/signed-reasoning history behaviour was not redesigned.

## Verification
- Client: 72 passing tests across ThinkingControls, ModelSelector, both ToolsPanel suites, useProviders, and useGraph.
- Backend expanded regression run: 176 passing tests, one failing Anthropic OpenTelemetry propagation test (177 total). That exact failure was reproduced with the unchanged HEAD AnthropicService implementation using the same harness.
- Backend tests cover metadata validation, serializer mappings, raw conflicts, ownership/busy/reset, pair isolation, source precedence, snapshot defaults, model form schema/GraphQL parsing, Bedrock builder, Anthropic builder, and SSE continuation transport.
- Changed backend TypeScript files passed transpile syntax validation. Full server tsc traverses the host application and reports extensive existing application/dependency errors; inspected changed-line diagnostics were zero, not a clean whole-server build.
- Client tsc reports only five unresolved demographic-form imports from the uninitialized plugin checkout; no diagnostics in changed files. This is not a clean whole-client build.
- `git diff --check` passes in both worktrees.

Backend isolated tests: `REACTORY_SERVER_ROOT=/path/to/reactory-express-server node_modules/.bin/jest --config jest.thinking.config.cjs --runInBand`. The config maps the reactor module to THIS worktree, never the original module checkout. Expanded suites can be selected with --testMatch. The host server dependency installation is required. Client tests use the existing jest.config.ts.

## Remaining merge review
Review alongside concurrent local provider-auth/access work before merging; no deployment or merge was performed. Validate the persistence query/mutation against a staging Mongo instance and run live endpoint canaries after administrator capability profiles are configured.

## PR review operational amendment
Before deployment, follow `10-operations-runbook.md`: inspect scoped lock descriptors, recover only a verified same-host orphan or completed failed unlock, and escalate unavailable pod namespaces through audited platform operations. Drain/complete or explicitly abandon all pre-feature approval/client-tool turns on the old version before backend cutover; never fabricate missing activeThinking snapshots. Startup initialization/seeding must finish before readiness. These procedures do not replace the still-required staging CAS/multiworker tests.
