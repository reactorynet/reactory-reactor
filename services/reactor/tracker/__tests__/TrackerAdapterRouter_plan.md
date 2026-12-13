# TrackerAdapterRouter — test plan

Subject: `services/reactor/tracker/TrackerAdapterRouter.ts`
(`reactor.TrackerAdapterRouter@1.0.0`, reactory-atlassian spec §12.0/§12.1).

The router is a security boundary: it is the only thing that turns workflow
input into a service id. The tests prove it cannot be steered and never throws.

| # | Behaviour | Why |
|---|---|---|
| 1 | The prototype carries exactly `addRunComment`, `transitionRun`, `recordRunState`, `resolveTaskAssignee`, `completeRun` (plus the constructor) | §12.0 "exposes exactly the §12.1 methods"; no helper is callable through `service_invoke` |
| 2 | The static map is frozen and holds `jira → atlassian.JiraWorkflowService@1.0.0` and `support → reactor.SupportTrackerAdapter@1.0.0` only | the map is code-reviewed, not configurable |
| 3 | Each method forwards ONE object to the same-named adapter method, with `tracker` parsed and every other key unchanged, and returns the adapter result as-is | §12.0 "forwards the single params object unchanged and returns the adapter's result" |
| 4 | A `tracker` given as JSON text (how `service_invoke` delivers `${input.tracker}`) is parsed into an object before forwarding | ServiceInvokeStep stringifies object params |
| 5 | Unknown kinds (`generic`, `github`, empty) and prototype keys (`__proto__`, `constructor`, `toString`, `hasOwnProperty`) return `{ ok: false, error: 'unknown_tracker' }` and resolve no service | allowlist, no prototype lookups |
| 6 | A descriptor with a `serviceId` key, even `undefined` or the correct adapter id, returns `tracker_service_id_forbidden` and resolves no service | old-shaped input must fail loudly |
| 7 | Missing / unresolved-template / malformed-JSON / array / scalar tracker, and non-object params, return `invalid_tracker` / `invalid_params` | the child must not reach an adapter with garbage |
| 8 | Adapter not registered, or missing the method, returns `adapter_unavailable` | Jira module absent → clean refusal |
| 9 | An adapter that throws returns `{ ok: false, error: 'adapter_error', message }` with a bounded message; `getService` throwing is `adapter_unavailable` | the router never throws, so YAML gates on `.ok` are reliable |
| 10 | A non-object adapter result returns `adapter_invalid_result` | `.result.ok` must exist |
| 11 | Refusal logs never include descriptor contents | the descriptor is workflow input |
