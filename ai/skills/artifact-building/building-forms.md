# Building forms

A form is one JSON object. `schema` says what the fields are, `uiSchema` says how they look, and `graphql` or `submission` says what happens on submit. Save it with `saveForm({ form })`, then show it on a page with a form block. See the skill `reactory.buildingArtifacts@1.0.0` for pages.

`saveForm` checks the form first and lists every problem. It also selects the v5 forms engine, which this skill describes, and adds a dropdown to each field that has `enum` and no widget.

## A complete form

```json
{
  "nameSpace": "artifacts",
  "name": "ContactRequest",
  "version": "1.0.0",
  "title": "Contact request",
  "roles": ["USER"],
  "schema": {
    "type": "object",
    "required": ["name", "message"],
    "properties": {
      "name": { "type": "string", "title": "Your name" },
      "topic": { "type": "string", "title": "Topic", "enum": ["sales", "support"] },
      "message": { "type": "string", "title": "Message", "minLength": 10 }
    }
  },
  "uiSchema": {
    "ui:form": { "submitProps": { "titleText": "Send" }, "submitIcon": "send", "showRefresh": false },
    "ui:field": "GridLayout",
    "ui:grid-layout": [
      { "name": { "xs": 12, "md": 6 }, "topic": { "xs": 12, "md": 6 } },
      { "message": { "xs": 12 } }
    ],
    "message": { "ui:widget": "textarea", "ui:options": { "rows": 4 } }
  },
  "submission": { "enabled": true, "successMessage": "Thank you, we will answer within a day" }
}
```

| Key | Meaning |
|---|---|
| `nameSpace`, `name`, `version` | Together the id: `artifacts.ContactRequest@1.0.0`. Use a nameSpace of your own. A form that belongs to a module cannot be replaced. |
| `title` | Plain text without templates. |
| `roles` | Who may open the form. Left out: everyone. |
| `schema` | The fields, as JSON schema. |
| `uiSchema` | Layout and widgets. |
| `defaultFormValue` | Values the form starts with. It wins over `formData` of a form block. |
| `graphql` | Queries and mutations. The key is `graphql`, not `graphDefinition`. |
| `submission` | Stores the answers without a mutation. |
| `widgetMap` | Names for components used as widgets. |

## schema

The root is always `"type": "object"` with `properties`.

| Field | Schema |
|---|---|
| Text | `{ "type": "string", "title": "..." }` |
| Email | add `"format": "email"` |
| Date | `{ "type": "string", "format": "date" }` |
| Number | `{ "type": "number" }` or `"integer"`, with `minimum` and `maximum` |
| Yes or no | `{ "type": "boolean" }` |
| One choice | `{ "type": "string", "enum": ["a", "b"], "enumNames": ["First", "Second"] }` |
| Several choices | `{ "type": "array", "uniqueItems": true, "items": { "type": "string", "enum": ["a", "b"] } }` with the widget `checkboxes` |
| List of texts | `{ "type": "array", "items": { "type": "string" } }` with the widget `ChipArrayWidget` |
| Rows | `{ "type": "array", "items": { "type": "object", "properties": { } } }` with the widget `EditableTableWidget` |
| Group | `{ "type": "object", "title": "Address", "properties": { } }` |

Give every field a `title`, and a `description` when the title does not say enough. An array needs `items`. On a page, the values are checked against the schema before they are sent, so use `required`, `minLength`, `pattern`, `minimum` and `maximum`. Check important rules on the server as well.

### A field that depends on another

```json
{
  "nameSpace": "artifacts",
  "name": "Visit",
  "schema": {
    "type": "object",
    "properties": { "guest": { "type": "string", "title": "Do you bring a guest?", "enum": ["no", "yes"] } },
    "dependencies": {
      "guest": {
        "oneOf": [
          { "properties": { "guest": { "enum": ["no"] } } },
          { "properties": { "guest": { "enum": ["yes"] }, "guestName": { "type": "string", "title": "Name of your guest" } }, "required": ["guestName"] }
        ]
      }
    }
  }
}
```

Without a grid layout the extra field appears by itself.

## uiSchema

The keys of `uiSchema` are field names, plus keys that start with `ui:` for the object itself. Nested objects repeat the same structure.

| Key on a field | Meaning |
|---|---|
| `ui:widget` | The widget. Text, number, boolean and date fields need none. |
| `ui:options` | Options of the widget. |
| `ui:placeholder` | Example text in an empty field. |
| `ui:help` | A line under the field. |
| `ui:readonly`, `ui:disabled` | `true` or `false`. |

`listArtifactComponents({ kind: "widget" })` lists the widgets, and `listArtifactComponents({ fqn: "SelectWidget" })` gives the options of one. A name that is not in the list breaks the form, so `saveForm` refuses it.

| Need | Widget |
|---|---|
| Several lines of text | `textarea` |
| Dropdown with fixed choices | `SelectWidget` with `selectOptions`, or only `enum` in the schema |
| Dropdown filled by a query | `SelectWithDataWidget` |
| All choices visible | `radio`, `checkboxes` |
| Date | `DateWidget` |
| Number on a scale | `SliderWidget` |
| Tags | `ChipArrayWidget` |
| Rows to edit | `EditableTableWidget` |
| Formatted text | `RichEditorWidget` |
| Rows from the server | `MaterialTableWidget` |
| Read-only value | `LabelWidget`, `StatusBadgeWidget`, `RelativeTimeWidget` |
| Keep but hide | `HiddenWidget` |

### Layout

`GridLayout` places fields on 12 columns. Rows follow the order of the schema. Give `xs` for each field, and name every field: one that is left out is not shown.

`TabbedLayout` puts fields in tabs:

```json
{
  "nameSpace": "artifacts",
  "name": "Profile",
  "schema": {
    "type": "object",
    "properties": {
      "name": { "type": "string", "title": "Name" },
      "email": { "type": "string", "title": "Email", "format": "email" },
      "address": { "type": "object", "title": "Address", "properties": { "city": { "type": "string", "title": "City" } } }
    }
  },
  "uiSchema": {
    "ui:field": "TabbedLayout",
    "ui:tab-layout": [
      { "fields": ["name", "email"], "title": "Details", "icon": "person" },
      { "field": "address", "title": "Address", "icon": "home" }
    ]
  }
}
```

### The form around the fields

Options for the whole form go in `ui:form`.

| Key | Meaning |
|---|---|
| `showSubmit`, `showRefresh` | Default `true`. |
| `submitProps.titleText` | The text of the button. |
| `submitProps.requireDirty` | Default `true`: the button works after something changed. |
| `submitIcon` | A Material icon name, or `"$none"`. |
| `toolbarPosition` | `bottom` (default), `top`, `both` or `none`. |

A form that only controls a page needs no button: `{ "showSubmit": false, "showRefresh": false, "toolbarPosition": "none" }`.

## Saving the answers

### Without a mutation of your own

`"submission": { "enabled": true }` stores each answer on the server.

| Key | Meaning |
|---|---|
| `submitRoles` | Who may send. Default: the roles of the form, otherwise USER. |
| `readRoles` | Who may read the answers. Default ADMIN. |
| `allowAnonymous` | `true` lets people send without signing in. |
| `successMessage` | Shown after sending. |
| `onSuccessUrl` | Where to go after sending. |

Read the answers with the query `ReactoryFormSubmissions(fqn: "artifacts.ContactRequest@1.0.0")`. The sample `feedback` shows them in a table.

### With a mutation

```json
{
  "nameSpace": "artifacts",
  "name": "RenameTeam",
  "schema": { "type": "object", "required": ["name"], "properties": { "id": { "type": "string" }, "name": { "type": "string", "title": "Name" } } },
  "uiSchema": { "id": { "ui:widget": "HiddenWidget" } },
  "graphql": {
    "mutation": {
      "new": {
        "name": "renameTeam",
        "text": "mutation RenameTeam($id: String!, $name: String!) { renameTeam(id: $id, name: $name) { id name } }",
        "variables": { "formData.id": "id", "formData.name": "name" },
        "onSuccessMethod": ["notification", "event"],
        "notification": { "title": "Saved ${formData.name}" },
        "onSuccessEvent": { "name": "team.renamed" },
        "onError": { "onErrorMethod": ["notification"] }
      }
    }
  }
}
```

- The key under `mutation` is the `mode` of the form block. Its default is `new`. Without a match, the button does nothing.
- `name` is the field of the response that holds the result. It is required.
- `variables` maps from the left to the right: `"formData.name": "input.name"`. `::toInt` and similar convert, as in `"formData.age": "age::toInt"`.
- `onSuccessMethod` is a list of `notification`, `redirect` (to `onSuccessUrl`, which takes no template) and `event`.
- In `notification.title`, `${formData.x}` is the **result** of the mutation.
- A data source on the page with `"refreshOn": ["team.renamed"]` loads again after the save.

## Filling a form from the server

`graphql.query` runs when the form opens and fills in the fields: `{ name, text, variables, resultMap }`. Inside it, `props` holds the props of the form. On a page it is usually simpler to use a data source and pass `formData: "${data.customer}"` in the form block.

`graphql.queries` holds named queries for widgets such as `MaterialTableWidget`. The form does not run them by itself.

## Templates

`${...}` in a form may only name a value, such as `${formData.name}` or `${rowData.email}`. Anything else is refused, because the form would run it as code.

## Components as widgets

Declare the component in `widgetMap`, then use its short name. Do not reuse the name of a built-in widget.

```json
{
  "nameSpace": "artifacts",
  "name": "WithTags",
  "schema": { "type": "object", "properties": { "tags": { "type": "array", "title": "Tags", "items": { "type": "string" } } } },
  "uiSchema": { "tags": { "ui:widget": "ArtifactTags" } },
  "widgetMap": [{ "widget": "ArtifactTags", "componentFqn": "core.ChipArray@1.0.0" }]
}
```
