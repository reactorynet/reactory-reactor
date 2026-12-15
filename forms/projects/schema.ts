
export const ProjectItemSchema: Reactory.Schema.ISchema = {
  type: 'object', 
  properties: {
    name: {
      type: 'string',
      title: 'Project Name',
    },
    nameSpace: {
      type: 'string',
      title: 'Namespace',
    },
    version: {
      type: 'string',
      title: 'Version',
    },
    system: {
      type: 'object',
      title: 'System',
      properties: {
        id: {
          type: 'string',
          title: 'System ID', 
        },
        name: {
          type: 'string',
          title: 'System Name',
        },
        description: {
          type: 'string',
          title: 'System Description',
        },
      }
    },
    owner: {
      type: 'string',
      title: 'Owner',
    },
    businessUnit: {
      type: 'string',
      title: 'Domain',
    },
    incidentActive: {
      type: 'boolean',
      title: 'Incident Active',
    },
    description: {
      type: 'string',
      title: 'Description',
    },
  },
};

export const ProjectsTableSchema: Reactory.Schema.ISchema = { 
  type: 'object',
  title: 'Projects',
  properties: {
    filters: {
      type: 'object',
      title: 'Filters',
      properties: {        
        ownerTeam: { 
          type: "string",
          title: 'Owner Team',
          description: 'Filter by owner team'
        },
        owner: {
          type: 'string',
          title: 'Owner',
          description: 'Filter by owner'
        },
        status: {
          type: 'string',
          title: 'Status',
          enum: ['ACTIVE', 'INACTIVE', 'ARCHIVED', 'DEPRECATED'],
          description: 'Filter by status'
        },
      }
    },
    projects: {
      type: 'array',
      title: 'All projects',
      items: ProjectItemSchema
    }
  }
}

const schema = {  
  type: "object",
  properties: {
    welcome: {
      type: "string",
      title: "Welcome",
      default: "Welcome to the Reactory Projects Portal!"
    },
    domainInfo: {
      type: "string",
      title: "Domain",      
    },
    avatar: { 
      type: "string",
      title: "Avatar URL",
      format: "uri",
      default: `${process.env.CDN_ROOT}profiles/default/default.png`
    },
    metrics: {
      type: "object",
      title: "Metrics",
      properties: {       
        activeProjects: { type: "number", title: "Active projects" },
        archivedProjects: { type: "number", title: "Archived projects" },
        openPullRequests: { type: "number", title: "Open pull requests" },
        closedPullRequests: { type: "number", title: "Pull requests closed, 30 days" },
        activeIncidents: { type: "number", title: "Active incidents" },
        incidentFreeDays: { type: "number", title: "Days without an incident" },
      }
    },
    projects: ProjectsTableSchema,
  }
};

export default schema;
