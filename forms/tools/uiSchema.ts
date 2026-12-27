import Reactory from '@reactorynet/reactory-core';

/** Table columns for the tool configuration grid. */
const toolsTableUIOptions: any = {
  showLabel: false,
  allowAdd: false,
  allowDelete: false,
  search: true,
  dense: true,
  remoteData: true,
  query: 'tools',
  resultMap: { tools: 'data' },
  variables: { 'query.search': 'search', 'query.environment': 'environment' },
  options: {
    search: true,
    pageSize: 50,
    pageSizeOptions: [10, 25, 50, 100],
  },
  columns: [
    {
      title: 'Name', field: 'name', component: 'core.LabelComponent@1.0.0',
      props: { uiSchema: { 'ui:options': { variant: 'body2', format: '<strong>${rowData.name}</strong>' } } },
    },
    {
      title: 'Kind', field: 'kind', width: '80px', component: 'core.LabelComponent@1.0.0',
      props: { uiSchema: { 'ui:options': { variant: 'caption', format: '${rowData.kind}' } } },
    },
    {
      title: 'Macro', field: 'macro', width: '120px', component: 'core.LabelComponent@1.0.0',
      props: { uiSchema: { 'ui:options': { variant: 'caption', format: '${rowData.macro || "-"}' } } },
    },
    {
      title: 'Environment', field: 'environment', width: '120px', component: 'core.LabelComponent@1.0.0',
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'body2',
            format: '${rowData.environment}${rowData.environment !== rowData.defaultEnvironment ? " (default " + rowData.defaultEnvironment + ")" : ""}',
          },
        },
      },
    },
    {
      title: 'Roles', field: 'roles', component: 'core.LabelComponent@1.0.0',
      props: {
        uiSchema: {
          'ui:options': {
            variant: 'caption',
            format: '${(rowData.roles || []).join(", ") || "Everyone"}',
          },
        },
      },
    },
    {
      title: 'Enabled', field: 'enabled', width: '90px', component: 'core.LabelComponent@1.0.0',
      props: { uiSchema: { 'ui:options': { variant: 'caption', format: '${rowData.enabled ? "Yes" : "No"}' } } },
    },
    {
      title: 'Available here', field: 'available', width: '130px', component: 'core.LabelComponent@1.0.0',
      props: { uiSchema: { 'ui:options': { variant: 'caption', format: '${rowData.available ? "Yes" : "No"}' } } },
    },
    {
      title: 'Override', field: 'source', width: '110px', component: 'core.LabelComponent@1.0.0',
      props: { uiSchema: { 'ui:options': { variant: 'caption', format: '${rowData.source}' } } },
    },
  ],
  headerStyle: { fontWeight: 600, fontSize: '0.875rem' },
};

const gridUiSchema: any = {
  'ui:options': {
    componentType: 'div',
    containerType: 'form',
    showSubmit: false,
    showHelp: false,
  },
  tools: {
    'ui:widget': 'MaterialTableWidget',
    'ui:options': toolsTableUIOptions,
  },
};

const editUiSchema: Reactory.Schema.IFormUISchema = {
  'ui:form': {
    componentType: 'div',
    showSubmit: true,
    showHelp: false,
    submitProps: { titleText: 'Save Override' },
  },
  'ui:order': [
    'name', 'kind', 'defaultEnvironment', 'available', 'source', 'overriddenFields',
    'environment', 'enabled', 'roles', 'category', 'alias', 'description', 'icon', 'modes', 'safeForAutoExecution',
  ],
  description: { 'ui:widget': 'textarea', 'ui:options': { rows: 3 } },
};

export { gridUiSchema, editUiSchema, toolsTableUIOptions };
export default gridUiSchema;
