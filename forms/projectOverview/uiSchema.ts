import { ago, grid, link, list, namedCard, personCard, stat, when, width } from '../projectPanels/ui';

const readOnly = { 'ui:readonly': true };

const uiSchema: Reactory.Schema.IFormUISchema = {
  'ui:ai': {
    title: 'Project Overview',
    personaId: 'ReactorAIPersona',
    props: {},
    propsMap: {
      'formContext.props.serviceId': 'projectId',
      'formContext.formData': 'projectData',
    },
    display: 'button',
  },
  'ui:form': {
    showSubmit: true,
    showRefresh: true,
    componentType: 'div',
    style: { display: 'flex', flexDirection: 'column' },
  },
  ...grid({
    status: width(12),
    basicInfo: width(8),
    links: width(4),
    owner: width(4),
    ownerTeam: width(4),
    businessUnit: width(4),
    notes: width(12),
  }),
  status: {
    ...grid({
      activeIncidents: width(3, 6),
      openPullRequests: width(3, 6),
      activeTasks: width(3, 6),
      commits: width(3, 6),
      lastDeployment: width(6),
      lastCommit: width(6),
    }),
    activeIncidents: stat('warning', '${typeof formData === "number" ? formData : "None reported"}'),
    openPullRequests: stat('merge_type'),
    activeTasks: stat('assignment'),
    commits: stat('commit'),
    lastDeployment: list({
      primary: '${item.version} → ${item.environment && item.environment.name}',
      secondary: `\${[item.status, ${ago('item.startedAt')}].join(" · ")}`,
      empty: 'None reported',
      href: '${item.url || ""}',
    }),
    lastCommit: list({
      primary: '${item.message}',
      secondary: `\${[item.author && item.author.name, ${ago('item.committedAt')}].filter(Boolean).join(" · ")}`,
      empty: 'None known',
      icon: 'commit',
      href: '${item.url || ""}',
    }),
  },
  basicInfo: {
    ...grid({
      name: width(6, 6),
      nameSpace: width(6, 6),
      version: width(6, 6),
      projectStatus: width(6, 6),
      description: width(12),
      projectTypes: width(12),
    }),
    name: readOnly,
    nameSpace: readOnly,
    version: readOnly,
    projectStatus: {
      'ui:widget': 'SelectWidget',
      'ui:options': {
        selectOptions: [
          { key: 'ACTIVE', value: 'ACTIVE', label: 'Active' },
          { key: 'INACTIVE', value: 'INACTIVE', label: 'Inactive' },
          { key: 'ARCHIVED', value: 'ARCHIVED', label: 'Archived' },
          { key: 'DEPRECATED', value: 'DEPRECATED', label: 'Deprecated' },
        ],
      },
    },
    projectTypes: {
      'ui:widget': 'LabelWidget',
      'ui:options': { variant: 'body1', format: '${(formData || []).join(", ") || "Not detected yet"}' },
    },
  },
  links: {
    ...grid({ repoUrl: width(12), tasksUrl: width(12), activeBranch: width(12), lastSync: width(12) }),
    repoUrl: link('code', 'Open repository', 'Not known'),
    tasksUrl: link('assignment', 'Open tasks', 'Not set'),
    activeBranch: stat('call_split'),
    lastSync: when('sync', 'Never'),
  },
  owner: personCard('Owner'),
  ownerTeam: namedCard('Owner team'),
  businessUnit: namedCard('Business unit'),
  notes: list({
    primary: '${item.title || "Note"}',
    secondary: `\${[item.content, item.createdBy && item.createdBy.firstName, item.created && ${ago('item.created')}].filter(Boolean).join(" · ")}`,
    empty: 'No notes',
    icon: 'sticky_note_2',
  }),
} as any;

export default uiSchema;
