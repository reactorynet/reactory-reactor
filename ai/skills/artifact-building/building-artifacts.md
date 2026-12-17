# Building artifacts

An artifact is a page in the application. You describe it as JSON, and people open it at `/artifacts/<slug>` or at a route of its own. A page is built from three things:

- **Content**: text in markdown, either in the page itself or managed, so that people can edit it in place.
- **Forms**: saved forms that collect answers, change data, or filter what the page shows.
- **Components**: charts, tables, diagrams, images and others from the catalogue.

Use an artifact when people will come back to something: a report, a dashboard, a guide, a request form, a landing page. For a quick answer in the conversation, use chat, or show a chart or form in the side panel.

## How to work

1. Ask who the page is for and what they should be able to do there, if you cannot tell.
2. Look at a sample that is close to it: `getArtifactSample()` lists them, `getArtifactSample({ name })` returns one in full, as JSON text.
3. Look up each component before you use it for the first time: `listArtifactComponents({ search: "chart" })`, then `listArtifactComponents({ fqn: "core.BarChart" })` for its props and an example. Do not guess prop names.
4. Save the parts the page refers to: `saveContent` for managed content, `saveForm` for forms. Read the skill `reactory.buildingForms@1.0.0` before you write a form.
5. Save the page: `saveArtifact({ slug, title, definition })`. Correct the errors it reports and read its warnings. `dryRun: true` checks without saving.
6. Show the draft to the person with the `component` tool: fqn `core.ReactoryArtifact@1.0.0`, props `{ "slug": "...", "preview": true }`.
7. Publish when they agree: `publishArtifact({ slug })`.

To change a page, read it with `getArtifact`. Its `content` is the definition as JSON text. Change that, and send **all of it** back as `definition`, with `baseVersion` set to the version you read. The change is a draft until the page is published again.

| Tool | What it does | Who may use it |
|---|---|---|
| `listArtifactComponents` | Finds components, widgets and layouts | everyone |
| `getArtifactSample` | Returns a complete page to copy from | everyone |
| `getContent`, `saveContent` | Reads and saves managed content | everyone |
| `getForm`, `saveForm` | Reads and saves forms | ADMIN, DEVELOPER |
| `saveArtifact`, `getArtifact`, `listArtifacts`, `deleteArtifact` | Works with pages | everyone, for their own pages |
| `publishArtifact`, `unpublishArtifact` | Shows a page to readers, or hides it | ADMIN, DEVELOPER, CONTENT-EDITOR |
| `publishArtifact` with `route` | Gives a page an address of its own | ADMIN |
| `addApplicationRoute`, `removeApplicationRoute` | Adds or removes a route for any component | ADMIN |

Never use `updateApplicationRoutes` to add a page. It replaces every route of the application.

## The definition

```json
{
  "maxWidth": "lg",
  "data": { "target": 500 },
  "dataSources": [],
  "blocks": [
    { "type": "content", "content": "The target is **${data.target}** orders." }
  ]
}
```

| Key | Meaning |
|---|---|
| `blocks` | The parts of the page, in order. Required. |
| `data` | Values the page starts with. |
| `dataSources` | GraphQL queries whose results become data. |
| `maxWidth` | `sm`, `md`, `lg` (default), `xl` or `full`. Use `md` for reading, `xl` for dashboards. |
| `spacing` | Space between blocks, 0 to 10. Default 2. |
| `hideHeader` | `true` leaves out the title and description at the top. |

## Layout

Blocks sit on a grid of 12 columns and wrap when a row is full. `size` says how many columns a block takes from each screen width up: `xs` phones, `sm` tablets, `md` laptops, `lg` and `xl` large screens. Without `size` a block takes the full width.

```json
{
  "blocks": [
    { "type": "content", "content": "Left, two thirds on a laptop", "size": { "xs": 12, "md": 8 } },
    { "type": "content", "content": "Right, one third on a laptop", "size": { "xs": 12, "md": 4 } }
  ]
}
```

Every block can have:

| Key | Meaning |
|---|---|
| `id` | A name that is unique on the page. Filled in when you leave it out. |
| `type` | `content`, `form`, `component`, `section`, `tabs` or `accordion`. |
| `title`, `description` | A heading and a line above the block. |
| `size` | Columns per screen width. |
| `surface` | `none` (default), `paper`, `outlined` or `card`. |
| `when` | Shows the block only while a value matches. See Binding. |
| `roles` | Shows the block only to these roles. It hides the block and does not protect the data, which the server does. |

### section

A grid inside a block. Use it to keep several blocks in one column.

```json
{
  "blocks": [
    { "type": "content", "content": "A long text", "size": { "xs": 12, "md": 8 } },
    {
      "type": "section",
      "size": { "xs": 12, "md": 4 },
      "blocks": [
        { "type": "content", "content": "First on the side" },
        { "type": "content", "content": "Second on the side" }
      ]
    }
  ]
}
```

### tabs and accordion

Both hold `panels`, each with a `title`, an optional `icon`, and `blocks` of its own.

```json
{
  "blocks": [
    {
      "type": "tabs",
      "panels": [
        { "title": "Summary", "icon": "summarize", "blocks": [{ "type": "content", "content": "The short version" }] },
        { "title": "Details", "icon": "list", "blocks": [{ "type": "content", "content": "The long version" }] }
      ]
    }
  ]
}
```

## Content blocks

There are two kinds. Choose by who will change the text.

- `"content": "..."` holds text in the page. Use it for a line or a paragraph, and for text with values in it. `format` is `markdown` (default) or `text`.
- `"slug": "..."` shows managed content that you saved with `saveContent`. Editors can change it on the page, translate it and reuse it. Use it for anything longer. Templates are not filled in.

Markdown has headings, lists, tables with a `|` at both ends of each row, links, code, and Mermaid diagrams in a `mermaid` fence. HTML works only in managed content with `"format": "html"`. The page already shows its title, so start headings in content at `##`.

## Form blocks

```json
{ "blocks": [{ "type": "form", "formId": "artifacts.SampleFeedback@1.0.0", "surface": "paper" }] }
```

| Key | Meaning |
|---|---|
| `formId` | The id of a saved form. Required. |
| `formData` | Values the form starts with. May hold templates. |
| `bindTo` | Where the values go in the page data, without `data.` in front, such as `"filter"`. |
| `bindOn` | `change` (default) updates the data while someone types. `submit` waits for the button. |
| `mode` | Which mutation of the form runs on submit. Default `new`. |

A form does one of two things:

- **It saves something.** Leave `bindTo` out. The form submits with its own mutation, or stores the answers when it has `"submission": { "enabled": true }`.
- **It controls the page.** Set `bindTo`. The values become page data and the form's own mutation does not run on submit.

## Component blocks

```json
{
  "data": { "sales": [{ "month": "Jan", "total": 40 }, { "month": "Feb", "total": 55 }] },
  "blocks": [
    {
      "type": "component",
      "title": "Sales per month",
      "surface": "outlined",
      "componentFqn": "core.BarChart@1.0.0",
      "props": {
        "xAxisKey": "month",
        "data": "${data.sales}",
        "bars": [{ "dataKey": "total", "name": "Total", "fill": "#4e79a7" }]
      }
    }
  ]
}
```

Components you will use most. Each has an entry in the catalogue with every prop.

| Need | Component |
|---|---|
| A table | `core.ArtifactTable` |
| One headline number | `core.ArtifactStat` |
| Comparison | `core.BarChart` |
| Change over time | `core.LineChart` |
| Parts of a whole | `core.PieChart` |
| Bars and lines together | `core.ComposedChart` |
| Steps that lose volume | `core.FunnelChart` |
| Scatter, histogram, tree, network | `core.D3Chart` |
| Flowchart, sequence, timeline, gantt | `core.MermaidDiagram` |
| Image or gallery | `core.ImageComponent` |
| Discussion | `core.Comments` |
| Link | `core.Link` |
| Start a workflow | `core.WorkflowLaunch` |
| Ask an assistant about the page | `reactor.ReactorChatButton` |

Other registered components work too when JSON props are enough for them. Saving then gives a warning, so check the page. The `component` tool with action `search` lists what the client has registered.

## Binding

`${...}` puts a value into the page. It may only name a value. Expressions such as `${data.total * 2}` are refused, so let the query do the calculation.

| Starts with | Holds |
|---|---|
| `data` | Values from `data`, results of `dataSources`, and values of forms with `bindTo` |
| `params` | Parts of the route. `/customers/:id` gives `${params.id}` |
| `query` | The query string. `?tab=open` gives `${query.tab}` |
| `user` | The reader: `id`, `firstName`, `lastName`, `email` |
| `artifact` | The page: `slug`, `title`, `version` |

- A string that is **only** a template takes the value itself. `"rows": "${data.orders}"` passes the list.
- A template **inside** other text becomes text. `"Hello ${user.firstName}"`.
- List items are reached with an index: `${data.orders[0].total}`.
- A value that is missing gives nothing. Put a default in `data`.

### Data sources

A query runs as the reader, with their rights, and its result becomes `data.<id>`.

```json
{
  "data": { "filter": { "search": "" } },
  "dataSources": [
    {
      "id": "pages",
      "query": "query Pages($search: String) { ReactoryArtifacts(search: $search) { artifacts { id title url } } }",
      "variables": { "search": "${data.filter.search}" },
      "resultPath": "ReactoryArtifacts.artifacts"
    }
  ],
  "blocks": [
    {
      "type": "component",
      "componentFqn": "core.ArtifactTable@1.0.0",
      "props": { "rows": "${data.pages}", "columns": [{ "field": "title", "title": "Title", "linkField": "url" }] }
    }
  ]
}
```

| Key | Meaning |
|---|---|
| `id` | The name under `data`. Letters, digits and `_`. |
| `query` | One GraphQL query. Mutations are refused. |
| `variables` | Values for the query. When one changes, the query runs again. |
| `resultPath` | The part of the response to keep, such as `"orders.items"`. |
| `requires` | Paths that need a value before the query runs, such as `["data.filter.region"]`. Until then the blocks that use it ask for a selection. |
| `roles` | Runs the query only for these roles. Give the blocks that use it the same roles. |
| `refreshSeconds` | Runs the query again on a timer. 10 or more. |
| `refreshOn` | Client events that run it again, such as the `onSuccessEvent` of a form. |

Find queries with `schemaGQL` and try them with `queryGQL` before you put them in a page. Blocks show a placeholder while their data loads, and an error with a button to try again when it fails.

### A filter

Bind a form to page data, and use that data in the variables of a query. The sample `directory` is a complete example. Use `"bindOn": "submit"` when the form has a text field, so that the query does not run on every key.

### Showing a block only sometimes

```json
{
  "data": { "view": { "show": "chart" } },
  "blocks": [
    { "type": "content", "content": "The chart", "when": { "path": "data.view.show", "equals": "chart" } },
    { "type": "content", "content": "The table", "when": { "path": "data.view.show", "equals": "table" } }
  ]
}
```

`when` takes a `path` and one or more of `exists` (true or false), `equals`, `notEquals` and `in` (a list).

## Who can see a page

- A draft is visible to its author and to people who may publish.
- A published page is visible to the roles in `roles`. An empty list means every signed-in user.
- For people who are not signed in, include `"ANON"` in `roles` and publish with a `route`. The generic address needs a sign-in. Their queries and forms must allow ANON as well.
- Changing `roles` takes effect when you publish.

## Routes

`publishArtifact({ slug, route: { path: "/reports/sales" } })` gives the page its own address. Use `:name` for a part that varies: with `/customers/:id` one page serves every customer, and a data source uses `${params.id}`. A path that is already in use is refused. Unpublishing removes the route.

## What makes a good page

- Put the answer first: the headline numbers or the conclusion, then the detail.
- Give each block one job and a title that says what it shows.
- Use `surface` for blocks that stand apart, such as numbers and filters. Not for every block.
- Check the page at phone width. Give `xs` in every `size`, usually 12.
- Use the same colour for the same thing in every chart.
- Say where figures come from and when they were taken, above all when you typed them into `data`.
- Never invent figures. When you use sample data, say so on the page.

## When something is wrong

| What you see | Why |
|---|---|
| "is required by core.…" when you save | A prop is missing. Look the component up. |
| `refers to "…"`, but nothing provides it | The path has a typo, or the data source has another `id`. |
| A block says its data could not be loaded | The query failed. Try it with `queryGQL` as the same user. |
| A table is empty | `resultPath` does not point at the list. |
| A chart is empty | `dataKey` or `xAxisKey` does not match a field in the rows. |
| Submit does nothing | The form has no mutation for its `mode`, or no `submission`. |
| The new route shows "No route matched" | Reload the application. Another server process can take up to five minutes. |
