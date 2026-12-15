// One property for each tab. A tab is a panel that loads its own data, so the
// shape of that data belongs to the panel's form (projectOverview, ...).
const tab = (): Reactory.Schema.AnySchema => ({ type: "object", properties: {} }) as any;

const projectHomeSchema: Reactory.Schema.ISchema = {
  title: "Project Home",
  type: "object",
  properties: {
    overview: tab(),
    activity: tab(),
    incidents: tab(),
    metrics: tab(),
    deployments: tab(),
    documentation: tab(),
    team: tab(),
    security: tab(),
    history: tab(),
  },
};

export default projectHomeSchema;
