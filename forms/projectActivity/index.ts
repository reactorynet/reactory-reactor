import { ago, field, list, panel, projectQuery, same, width } from '../projectPanels/ui';

const schema: Reactory.Schema.AnySchema = {
  type: 'object',
  properties: {
    commits: field.list('Recent commits'),
    pullRequests: field.list('Pull requests'),
    tasks: field.list('Tasks'),
  },
};

const uiSchema = panel(
  { commits: width(12), pullRequests: width(6), tasks: width(6) },
  {
    commits: list({
      primary: '${item.message}',
      secondary: `\${[item.shortHash, item.author && item.author.name, ${ago('item.committedAt')}, item.branch].filter(Boolean).join(" · ")}`,
      empty: 'No commits: none were reported and the project has no git checkout on this server',
      icon: 'commit',
      href: '${item.url || ""}',
    }),
    pullRequests: list({
      primary: '${item.number || ""} ${item.title}',
      secondary: `\${[item.status, item.author && item.author.name, "opened " + ${ago('item.openedAt')}, item.branch].filter(Boolean).join(" · ")}`,
      empty: 'No pull requests reported for this project',
      href: '${item.url || ""}',
    }),
    tasks: list({
      primary: '${item.reference || ""} ${item.title}',
      secondary: `\${[item.statusName, item.priority, item.assignee && item.assignee.name, "opened " + ${ago('item.openedAt')}].filter(Boolean).join(" · ")}`,
      empty: 'No tasks reported for this project',
      icon: 'assignment',
      href: '${item.url || ""}',
    }),
  },
);

const graphql: Reactory.Forms.IFormGraphDefinition = {
  query: projectQuery(
    `commits(limit: 50) { id shortHash message branch url author { name } committedAt }
      pullRequests(limit: 25) { id number title status url branch author { name } openedAt }
      tasks(limit: 25) { id reference title statusName: status priority url assignee { name } openedAt }`,
    same('commits', 'pullRequests', 'tasks'),
  ),
};

const ReactorProjectActivityForm: Reactory.Forms.IReactoryForm = {
  id: 'reactor.ProjectActivityPanel@1.0.0',
  name: 'ProjectActivityPanel',
  nameSpace: 'reactor',
  version: '1.0.0',
  schema,
  uiSchema,
  uiSchemas: [],
  graphql,
  modules: [],
  description: 'The work on a project: its recent commits, pull requests and tasks.',
  uiFramework: 'material',
  uiSupport: ['material'],
  widgetMap: [],
  title: 'Reactor Project Activity',
  registerAsComponent: true,
};

export default ReactorProjectActivityForm;
