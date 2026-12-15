# Project activity: reporting and reading

A project page shows what happened to a project (deployments, incidents, alerts,
errors, commits, pull requests, tasks, other events) and how it stands now
(environments, deployment settings, security, people). Reactor does not go and
fetch this. The systems that know it report it, over GraphQL or REST, and both
store the same thing.

## Who may report

The signed-in user needs an administrative role or `PROJECT_REPORTER`. Give
`PROJECT_REPORTER` to the account a pipeline or an incident tool signs in with,
so it does not have to be an administrator. Reading needs membership of the
application. A caller only reaches projects of their own tenant.

## What a report is

```json
{
  "source": "github-actions",
  "deployments": [
    {
      "externalId": "run-1842",
      "version": "2.3.0",
      "environment": "production",
      "status": "SUCCESS",
      "startedAt": "2026-12-15T09:58:00Z",
      "deployedAt": "2026-12-15T10:02:00Z",
      "ciPipeline": "release",
      "commitHash": "4f1c2ab"
    }
  ],
  "incidents": [{ "externalId": "INC-42", "status": "RESOLVED" }],
  "security": { "riskLevel": "LOW", "encryptionAtRest": true }
}
```

| Section | Identified by | Needed the first time |
| --- | --- | --- |
| `deployments` | `externalId` | `version`, `environment`, `status` |
| `incidents` | `externalId` | `title` |
| `alerts`, `errors` | `externalId` | `message` |
| `commits` | `hash` | `message`, `committedAt` |
| `pullRequests`, `tasks`, `events` | `externalId` | `title` |
| `environments` | `name` | |
| `security`, `deploymentConfig`, `team` | one for each project | |

`graphql/schema/ReactorSystemGraph/report.graphql` lists every field.

- **Sending again is safe.** A record is one (project, kind, source, id).
  Reporting it again updates it.
- **An update can be partial.** `{ "externalId": "INC-42", "status": "RESOLVED" }`
  resolves a known incident. Without `resolvedAt` it is dated now, once.
- **Items are independent.** A bad item comes back in `errors` with its section
  and index, and the rest are stored.
- **At most 1000 records** in one report. Addresses must be http or https.
- **People and teams must exist** to be set with `team` or `securityContactEmail`.
  Nobody is created. An author or assignee is free text and need not be a user.

## GraphQL

```graphql
mutation Report($report: ReactorProjectReportInput!) {
  ReactorReportProjectData(project: "my-service", report: $report) {
    created
    updated
    failed
    errors { section index externalId message }
  }
}
```

Read it back through `ReactorProjectByName` or `ReactorProject`: `deployments`,
`incidents`, `incidentStats`, `alerts`, `errors`, `commits`, `pullRequests`,
`tasks`, `environments`, `deploymentMetrics`, `deploymentPipelines`, `security`,
`history(paging, filter)` and `projectMetrics(interval: DAY)`.

## REST

Send the usual `Authorization: Bearer <token>`, `x-client-key` and
`x-client-pwd` (or `x-client-public-key` from a browser) headers. `:project` is the project's id, FQN or name.

| Request | Does |
| --- | --- |
| `POST /reactor-projects/:project/data` | stores a whole report |
| `POST /reactor-projects/:project/:section?source=...` | stores one section: an item, a list, or `{ "source", "items" }` |
| `GET /reactor-projects/:project/status` | the project at a glance |
| `GET /reactor-projects/:project/:section?limit=&skip=&open=` | the newest records of a kind |

In a path, sections are `deployments`, `incidents`, `alerts`, `errors`,
`commits`, `pull-requests`, `tasks`, `events`, `environments`, `security`,
`deployment-config` and `team`. The last three can only be posted.

```bash
curl -X POST "$REACTORY/reactor-projects/my-service/deployments?source=ci" \
  -H "Authorization: Bearer $TOKEN" -H "x-client-key: $KEY" -H "x-client-pwd: $PWD" \
  -H "Content-Type: application/json" \
  -d '{"externalId":"run-1842","version":"2.3.0","environment":"production","status":"SUCCESS"}'
```

The answer is 200 when anything was stored, 400 when nothing was, 403 without
the role and 404 for a project the caller cannot see.

## Where the figures come from

Counts of a kind nobody has ever reported for a project are null, shown as "none
reported". Once a kind has been reported, a quiet month is 0. Commits come from
the reported ones, else from the project's git checkout. Branches always come
from the checkout. The running version of an environment is that of its newest
successful deployment in the last 90 days.

## Code

- `models/ReactorProjectRecord.ts`: the store, `reactor_project_records`
- `services/projectRecords/`: validation, figures, history, presentation
- `services/ReactorProjectRecordService.ts`: storing and reading
- `graphql/resolvers/ReactorProjectData.ts`, `middleware/project-data/`: the two ways in
