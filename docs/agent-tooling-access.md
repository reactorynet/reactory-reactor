# Agent tooling: who may run what

Agents act for a signed-in person. Everything an agent does through this module's
macros and tools is limited to what that person could do themselves. This page
states the rules and where each one is enforced.

## Who is trusted like the operator

The roles `ADMIN`, `DEVELOPER`, `FILE-WRITER-LOCAL`, `SHELL-EXEC` and `MCP_TOOL`, and
the platform roles `SYSADMIN` and `SYSTEM`, are trusted like the server's operator.
Tools for these roles run commands, read and write files on the server (including
this module's own code and workflow files), evaluate expressions, and reach
external MCP servers; the rules below do not confine what such a person does with
them. Grant these roles only to people you would give the server itself.

The rules on this page bind every other role.

## Who may run a macro or tool

One function decides: `authorizeMacroRun` / `decideMacroRun` in
`services/reactor/macroAccess.ts`.

1. The definition is looked up in the server's macro registry (the built-in macros
   plus the macros other modules contribute), never taken from a chat session or a
   request. A name with no registered definition is refused.
2. The administrator's tool configuration (the database layer of
   `reactor.ToolConfigService@1.0.0`) applies on every path and replaces the
   definition's values: a disabled definition is refused, and so is one whose
   execution environment (`LOCAL`, `CLOUD`) is not this server's. An empty roles
   list there on a tool leaves its macro's roles deciding.
3. The caller must hold one of the roles the definition declares: the tool's own
   `roles` when it declares any, otherwise its macro's. **A definition that declares
   no roles runs for nobody.** Give every macro and tool a `roles` list.
4. The tool configuration file (`~/.reactor/tools.yaml` or
   `REACTOR_TOOL_CONFIG_PATH`) is a filter on the result of 1–3, for a tool and for
   its macro: its roles are intersected with the roles decided by, `enabled: false`
   turns the definition off, the narrower environment applies, modes are
   intersected, and `safeForAutoExecution: false` withholds automatic execution.
   It never widens anything, so a file entry on a tool cannot undo an
   administrator's narrowing of its macro. An empty roles list in the file changes
   nothing. The offer to a session (`sessionToolPolicy.ts`) uses the same result
   (`effectiveToolAccess`).
5. What runs is the registry's function, not anything a session or an override
   carries.

The configuration is read like this. Each layer keeps its last good state. The
database layer is read when the service starts and then every 15 seconds by a
timer, so a change saved on one server reaches the others; a failed read keeps
the last good layer and is logged. Runs need one successful database read in the
process: the first run waits for it, at most five seconds, and is refused if it
fails. A tool configuration file that cannot be read or parsed keeps the last good
file layer and shows the warning to administrators; a field with a wrong value or
an unknown key is ignored with a warning and the rest applies. The warnings list
holds at most 50 entries.

Approval modes (`modes`) list the approval modes a tool is offered in; no list
means every mode. An empty list would mean no mode, so none is ever stored or
produced: an empty list from a source is ignored, and a file filter that leaves no
mode turns the tool off.

Every path that runs a server-side macro asks this function:

| Path | Where |
| --- | --- |
| A tool call in a conversation turn, and the GraphQL `ReactorExecuteTool` / `ReactorExecuteMacro` mutations | `ReactorConversationService.executeMacro` |
| MCP `tools/call`, and the provider tool loops (Anthropic, Bedrock) | `ReactorMacroService.executeTool` |
| `ReactorMacroService.getMacro`, `getMacroFromTool`, `executeMacro` | `ReactorMacroService` |
| A step of the `workflow` macro | `ai/macro/workflow/macro.ts` (`resolveMacro`) |
| `getMacro`, `executeMacro`, `handleUserResponse` in `ai/macro/index.ts`, and the command-line chat | `ai/macro/index.ts`, `ai/openai/chat/questions/factory.ts` |
| A macro that runs another (code review) | `ai/macro/develop/review/macro.ts` |

Two tools call a sibling directly because the sibling makes the same decision for
the same caller: the HTTP verb tools call `HttpMacro`, which checks the verb's role
and decides on the verb's own tool (`get`, `post`, ...) with its configuration, and
`addToolsToSession` / `removeToolsFromSession` call `ToolkitMacro`, which has the
same roles. The command-line chat decides on the tool the model called. Listings (`listMacros`, `listMacrosForPersona`) offer only what the same
rule allows. `__tests__/unit/MacroAccessPaths.unit.test.ts` tests each path and scans
the module's source for code that calls a macro's function without the decision.

## Workflows only through the workflow service

Whatever agent tooling does to a workflow (list, read, start, control, read a run,
its history or log, read a schedule) goes through
`core.ReactoryWorkflowService@1.0.0` with the caller's own context, so the workflow
access rules decide what the caller sees and may do. The one read outside it is the
step catalog (`listWorkflowSteps`), a list of step types that the GraphQL
`workflowStepCatalog` field reads the same way.

- `executeYamlWorkflow` runs only a workflow the server already holds and the
  caller may see. With `register: true` it saves the file first through the
  workflow service's save door.
- Catalog jobs (`reactor.CatalogProjectGraph`, `reactor.CatalogProjectFolder`) start
  through the workflow service's start path, as the caller.
- `ReactorCatalogJobStatus` reads the run through the workflow service. It answers
  only for a run the caller may read (its starter, workflow administrators and
  operators of its client, platform roles) and returns `null`, not found, for any
  other id.

### A tool requires at least the roles of its door

A tool that calls a workflow service method requires at least the roles of the
GraphQL field that calls that method (`ai/macro/workflow/workflowDoorRoles.ts`):

| Tool | Service method | Roles |
| --- | --- | --- |
| `saveWorkflowYaml`, `deleteWorkflowDefinition`, `executeYamlWorkflow` with `register: true` | `saveWorkflowYaml`, `deleteWorkflowDefinition`, `saveWorkflowDefinition` | ADMIN, WORKFLOW_ADMIN |
| `getWorkflowStats` metrics and system status, `listWorkflowSchedules` | `getWorkflowMetrics`, `getSystemStatus`, `getWorkflowSchedules`, `getWorkflowSchedulesForWorkflowId` | ADMIN, WORKFLOW_ADMIN, WORKFLOW_OPERATOR |
| `controlWorkflowInstance` | `pauseWorkflowInstance`, `resumeWorkflowInstance`, `cancelWorkflowInstance` | WORKFLOW_ADMIN, WORKFLOW_OPERATOR |
| the other workflow tools, catalog jobs, programme creation | reads, `startWorkflow`, `validateWorkflowDefinition` | any signed-in user; the service applies the workflow access rules |

Three calls are made for a signed-in user although the door of the method is
WORKFLOW_ADMIN or WORKFLOW_OPERATOR. Each acts only on a run the caller started,
and the workflow service limits it to runs the caller may control:

| Call | Made for | Service method |
| --- | --- | --- |
| Cancelling a programme's children when the programme is aborted | the person aborting (its owner, or an administrator) | `cancelWorkflowInstance` |
| Cancelling a child the reconciler started but could not adopt | the programme's owner | `cancelWorkflowInstance` |
| `cancelContinuation` | the continuation's owner | `cancelWorkflowInstance` |

The continuation sweeper also calls `publishWorkflowEvent` to wake waiting runs; it
runs as the sweeper's schedule, not for a person.

A workflow is looked up by id for any user through the `workflows` query's door
(`services/reactor/workflowLookup.ts`), not through `workflowWithId`, which only
workflow administrators and operators may use.

### The `svc` macro

`svc` calls a method of a registered service with the caller's context. A caller
reaches through it only what they could reach through that service's own door
(`ai/macro/workflow/serviceRegisterPolicy.ts`):

- reads of the workflow service listed in `SVC_METHOD_ALLOW_LIST`, each with the
  roles of the GraphQL field that calls the same method;
- the services in `SVC_DOOR_ONLY_SERVICES` (workflows, workflow access, keychain,
  archive, and this module's services that act on workflows, runs, tools or files)
  only through that allow-list, whatever the caller's roles;
- any method of any other service for a platform role (`SVC_PLATFORM_ROLES`:
  `SYSADMIN`, `SYSTEM`) carried on the user record, as the server reads platform
  roles; a membership role of the same name does not count;
- a service is resolved at all only for a caller who may call one of its methods;
- only a service's own methods: never a name starting with `_`, `constructor`, or
  anything inherited from `Object`;
- no service properties from the caller: a service is built as its own door
  builds it.

## Programmes

A programme starts a child workflow for each package
(`services/reactor/WorkflowProgrammeService.ts`).

- When a programme is created, the child workflow id is checked: the caller, who
  becomes the owner, must be allowed to start it (`execute`), as the workflow
  service answers. The id must be a full `nameSpace.name@version`. An unknown id,
  one the caller cannot see and one they may only view are refused alike.
- A programme belongs to a client: it is created only by someone acting in a
  client, and it is read, listed, paused, resumed and aborted only in that client,
  by its owner or an administrator of that client. Administrative roles come only
  from an enabled client-level membership of that client, never from the user
  record. Another client's programme is answered exactly as a missing one, and a
  caller with no user is answered before any lookup.
- A programme acts as its owner: its context is rebuilt from the owner's user id
  and the programme's client key. A programme without either does not act, and a
  rebuilt context that is not the owner's, or not in that client, is refused. A
  programme never acts as the reconciler's own identity.
- Ticking every programme is for the server's system context, which the
  reconciler's schedule runs as: the user of the context the server hands to a
  workflow run without an identity, or the configured system account
  (`SYSTEM_USER_EMAIL` / `SYSTEM_USER_ID`). A platform role on the user record may
  tick every programme too; a membership role named `SYSTEM` does not count. A
  person may tick one programme they may control. A refused tick is an error, so
  the workflow run that asked for it shows why. The tick's clock, stale window and
  lease are the server's own. The system context is recognised for the tick only:
  a package outcome is accepted from the programme's owner or the configured
  system account.
- Each child starts as the owner, through the workflow service's start path, so
  the service checks `execute` again, stamps who the run acts as, and recognises a
  shared run.
- A start that made no child is an attempt: one that failed before it reached the
  workflow service (the owner's context could not be built, the service was
  unavailable), or that the server answered with an error it raises before the
  engine creates an instance (a refused start, a user-owned workflow that may not
  start, an identity that cannot be resolved, a runner that is not ready, a
  definition that does not parse). Any other error counts as a start that may have
  reached the engine. The package is re-armed and tried
  again, up to the programme's `maxAttempts`, and then fails with the error.
- The reconciler looks a child up, reads its status and cancels it as the owner,
  who started it. After a start that may have reached the engine, the dispatch is
  re-armed only when the owner's runs are confirmed listable (a child of the
  programme is readable by id and present in the owner's list) and no run carries
  the dispatch id; then too it counts towards `maxAttempts`. When the reconciler
  cannot tell whether such a start made a child, the package is left as it is with
  the reason recorded and waits for a person; an abort reads and cancels children
  as that person.

## Files

Agent file tools do not write, move, rename, link or delete inside:

- the data folder's `workflows/` tree (`<APP_DATA_ROOT>/workflows` and
  `<REACTORY_DATA>/workflows`), which holds workflow definitions and schedules;
- the tool configuration file.

A target is resolved one component at a time against the file system, as the
operating system resolves it, and the tool writes exactly the resolved path that was
judged (`ai/macro/fs/workflowTreeGuard.ts`); folders are created at the judged path.
A target that is not a non-empty string without surrounding white space, or that
cannot be resolved (including one that climbs out of a folder that does not exist),
is refused. Application keys used as folder names are plain names, checked before
anything is created. This covers
`writeFile`, `safeEditFile`, `insertText`, `mkdir`, `rmdir` (also of a folder that
holds a protected location), `createModuleStructure`, the module and application
configuration writers, and the Playwright screenshot and PDF paths.
`createModuleStructure` asks a service for file content only when that service is
on `CONTENT_GENERATOR_ALLOW_LIST` (empty today).

Tools open to roles below operator level write only inside a fixed folder, judged on
the real path:

| Tool | Roles | Folder |
| --- | --- | --- |
| `chrome_screenshot` | DEVELOPER, ADMIN, CHROME_USER | the caller's own folder (client and user); the caller names the file, the extension is the format's |
| `create_learning_path` | USER, DEVELOPER, ADMIN | the learning paths folder |
| `fetch`, `http` and the HTTP verb tools (response cache) | ADMIN, DEVELOPER, HTTP_TOOL_* | the conversation's cache folder |

Data exports (`file: true` on the database tools) take their file extension from a
fixed list.

## Workflows this module ships

`reactor.AgentGitCommit@1.0.0` and `reactor.AgentGitWorktree@1.0.0` run git
commands. Each declares
`metadata.security.roles: [ADMIN, WORKFLOW_ADMIN, DEVELOPER, SYSADMIN, SYSTEM]`, so
only those roles can see or start them. `SYSTEM` is listed because the system account
holds it as a client membership role.

The worktree step of `reactor.ProcessAIWorkItem@1.0.0` passes its git arguments
as a list.

## Continuations

A continuation belongs to its owner's client: it is registered only by someone
acting in a client; listed, read and cancelled only by its owner in that client
(cancelled also by the configured system account); and delivered only to its owner in
that client. A caller with no user is answered before any lookup, and a
continuation the caller may not cancel is answered as a missing one.

## Identity

Where this module rebuilds a context for a person (the programme owner, the owner
of a continuation whose condition is evaluated), it passes their user id and client
key to `createWorkflowContext`, treats a failure as a failure, and checks that the
context it got is that person's, in that client, and not the system account.
Programmes and continuations are created only with a client key; one recorded
without a client key does not rebuild a context for its owner.
