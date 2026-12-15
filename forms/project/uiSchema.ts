import Reactory from "@reactorynet/reactory-core";

const uiSchema: Reactory.Schema.IFormUISchema = {
  "ui:form": {
    showSubmit: false,
    showHelp: false,
    showRefresh: false,
  },
  "ui:field": "TabbedLayout",
  "ui:tab-layout": [
    {
      field: "overview",
      icon: "info",
      title: "Overview",
    },
    {
      field: "activity",
      icon: "commit",
      title: "Activity",
    },
    {
      field: "incidents",
      icon: "warning",
      title: "Incidents",
    },
    {
      field: "metrics",
      icon: "bar_chart",
      title: "Metrics",
    },
    {
      field: "deployments",
      icon: "cloud_upload",
      title: "Deployments",
    },
    {
      field: "documentation",
      icon: "description",
      title: "Documentation",
    },
    {
      field: "team",
      icon: "people",
      title: "Team",
    },
    {
      field: "security",
      icon: "security",
      title: "Security",
    },
    {
      field: "history",
      icon: "history",
      title: "History",
    },    
  ],
  "ui:options": {
    activeTab: "query",
    activeTabKey: "tab",
  },
  "ui:tab-options": {
    useRouter: true,
    path: "/reactor/project/${formContext.props.serviceId}?tab=${tab_id}",
  },
  overview: {
    "ui:widget": "ProjectOverviewPanel",
    // A form is in `view` mode unless told otherwise, and its submit then does nothing.
    "ui:props": { mode: "edit" },
    "ui:props-map": {
      'formContext.props.serviceId': 'serviceId',
      'formContext.props.mode': 'mode',
    },
  },
  activity: {
    "ui:widget": "ProjectActivityPanel",
    "ui:props-map": {
      'formContext.props.serviceId': 'serviceId',
      'formContext.props.mode': 'mode',
    },
  },
  metrics: {
    "ui:widget": "ProjectMetricsPanel",
    "ui:props-map": {
      'formContext.props.serviceId': 'serviceId',
      'formContext.props.mode': 'mode',
    },
  },
  incidents: {
    "ui:widget": "ProjectIncidentsPanel",
    "ui:props-map": {
      'formContext.props.serviceId': 'serviceId',
      'formContext.props.mode': 'mode',
    },
  },
  deployments: {
    "ui:widget": "ProjectDeploymentsPanel",
    "ui:props-map": {
      'formContext.props.serviceId': 'serviceId',
      'formContext.props.mode': 'mode',
    },
  },
  documentation: {
    "ui:widget": "ProjectDocumentationPanel",
    "ui:props-map": {
      'formContext.props.serviceId': 'serviceId',
      'formContext.props.mode': 'mode',
    },
  },
  team: {
    "ui:widget": "ProjectTeamPanel",
    "ui:props-map": {
      'formContext.props.serviceId': 'serviceId',
      'formContext.props.mode': 'mode',
    },    
  },
  history: {
    "ui:widget": "ProjectHistoryPanel",
    "ui:props-map": {
      'formContext.props.serviceId': 'serviceId',
      'formContext.props.mode': 'mode',
    },
  },
  security: {
    "ui:widget": "ProjectSecurityPanel",
    "ui:props-map": {
      'formContext.props.serviceId': 'serviceId',
      'formContext.props.mode': 'mode',
    },
  },
};

export default uiSchema;
