import { projectQuery } from '../projectPanels/ui';

const save: any = {
  name: 'ReactorUpdateProject',
  text: `
    mutation ReactorUpdateProject($projectId: String!, $updates: ReactorProjectInput!) {
      ReactorUpdateProject(projectId: $projectId, updates: $updates) {
        ... on ReactorProjectUpdateSuccess {
          id
          message
        }
        ... on ReactorProjectUpdateFailure {
          id
          error
        }
      }
    }`,
  // Only what this panel edits. The rest is shown, not sent back.
  variables: {
    'formData.id': 'projectId',
    'formData.basicInfo.description': 'updates.description',
    'formData.basicInfo.projectStatus': 'updates.projectStatus',
  },
  onSuccessMethod: 'notification',
  // A refused update is an ordinary answer with an `error`, so say which it was.
  notification: { title: '${formData.error || "Project saved"}', type: 'success' },
};

const graphql: Reactory.Forms.IFormGraphDefinition = {
  query: projectQuery(
    `name
      nameSpace
      version
      description
      projectStatus
      projectTypes
      activeBranch
      repoUrl
      tasksUrl
      lastSync
      businessUnit { id name description }
      ownerTeam { id name description avatar }
      owner { id firstName lastName email avatar }
      incidentStats { active lastIncidentAt }
      lastDeployment: deployments(limit: 1) { id version status environment { name } startedAt url }
      lastCommit: commits(limit: 1) { id message url author { name } committedAt }
      month: projectMetrics { commits openPullRequests activeTasks }
      notes { id title content created createdBy { firstName lastName } }`,
    {
      name: 'basicInfo.name',
      nameSpace: 'basicInfo.nameSpace',
      version: 'basicInfo.version',
      description: 'basicInfo.description',
      projectStatus: 'basicInfo.projectStatus',
      projectTypes: 'basicInfo.projectTypes',
      'incidentStats.active': 'status.activeIncidents',
      lastDeployment: 'status.lastDeployment',
      lastCommit: 'status.lastCommit',
      'month[0].commits': 'status.commits',
      'month[0].openPullRequests': 'status.openPullRequests',
      'month[0].activeTasks': 'status.activeTasks',
      activeBranch: 'links.activeBranch',
      repoUrl: 'links.repoUrl',
      tasksUrl: 'links.tasksUrl',
      lastSync: 'links.lastSync',
      businessUnit: 'businessUnit',
      ownerTeam: 'ownerTeam',
      owner: 'owner',
      notes: 'notes',
    },
  ),
  // Runs only in `edit` mode; the project page sets it (forms/project/uiSchema.ts).
  mutation: { edit: save },
} as any;

export default graphql;
