import { field } from '../projectPanels/ui';

const schema: Reactory.Schema.AnySchema = {
  type: 'object',
  properties: {
    status: {
      type: 'object',
      title: 'Status',
      properties: {
        activeIncidents: field.number('Active incidents'),
        openPullRequests: field.number('Open pull requests'),
        activeTasks: field.number('Open tasks'),
        commits: field.number('Commits, 30 days'),
        // One-entry lists: the form labels a list, not an object shown by a widget.
        lastDeployment: field.list('Last deployment'),
        lastCommit: field.list('Last commit'),
      },
    },
    basicInfo: {
      type: 'object',
      title: 'Project',
      properties: {
        name: field.text('Name'),
        nameSpace: field.text('Namespace'),
        version: field.text('Version'),
        projectStatus: { type: 'string', title: 'Status', enum: ['ACTIVE', 'INACTIVE', 'ARCHIVED', 'DEPRECATED'] },
        description: field.text('Description'),
        projectTypes: { type: 'array', title: 'Built with', items: { type: 'string' } },
      },
    },
    links: {
      type: 'object',
      title: 'Source and tracking',
      properties: {
        repoUrl: field.text('Repository'),
        tasksUrl: field.text('Tasks'),
        activeBranch: field.text('Checked-out branch'),
        lastSync: field.date('Last synced'),
      },
    },
    owner: field.person('Owner'),
    ownerTeam: field.named('Owner team'),
    businessUnit: field.named('Business unit'),
    notes: field.list('Notes'),
  },
};

export default schema;
