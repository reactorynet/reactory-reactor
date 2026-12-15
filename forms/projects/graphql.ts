import Reactory from '@reactorynet/reactory-core';

const graphql: Reactory.Forms.IFormGraphDefinition = {
  // The figures at the top of the page. The table runs `openProjects` itself.
  query: {
    name: 'ReactorProjectsSummary',
    text: `query ReactorProjectsSummary {
      ReactorProjectsSummary {
        activeProjects
        archivedProjects
        openPullRequests
        closedPullRequests
        activeIncidents
        incidentFreeDays
      }
    }`,
    options: { fetchPolicy: 'network-only' },
    resultType: 'object',
    resultMap: {
      activeProjects: 'metrics.activeProjects',
      archivedProjects: 'metrics.archivedProjects',
      openPullRequests: 'metrics.openPullRequests',
      closedPullRequests: 'metrics.closedPullRequests',
      activeIncidents: 'metrics.activeIncidents',
      incidentFreeDays: 'metrics.incidentFreeDays',
    },
  } as any,
  queries: {
    openProjects: {
      name: 'ReactorProjects',
      text: `query ReactorProjects($filter: ReactorProjectFilter) {
        ReactorProjects(filter: $filter) {
          paging {
            page
            pageSize
            hasNext
            total
          }
          projects {
            id
            name
            nameSpace
            version
            ownerTeam {
              id
              name
              avatar
            }
            system {
              id
              nameSpace
              name
              version
              description
            }
            owner {
              id
              firstName
              lastName
              email
            }
            businessUnit {
              id
              name
            }
            projectStatus
            incidentActive
          }
        }
      }`,
      resultType: 'object',
      resultMap: {
        'paging': 'paging',
        'projects': 'data',
      },
    },          
  },
};

export default graphql;
