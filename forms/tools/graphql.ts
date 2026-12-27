import Reactory from '@reactorynet/reactory-core';

/**
 * GraphQL bindings for the tool configuration admin forms.
 *
 * `ReactorTools` (query) lists every tool/macro with its effective configuration.
 * `ReactorUpdateToolConfiguration` / `ReactorResetToolConfiguration` are ADMIN-only
 * and persist to the `reactor_tool_configurations` collection (which takes
 * precedence over `~/.reactor/tools.yaml`).
 */

const TOOL_CONFIG_FIELDS = `
  name
  kind
  macro
  category
  description
  icon
  runat
  defaultEnvironment
  environment
  defaultRoles
  roles
  defaultEnabled
  enabled
  modes
  safeForAutoExecution
  available
  overriddenFields
  source
`;

const toolsQuery: Reactory.Forms.IReactoryFormQuery = {
  name: 'ReactorTools',
  text: `query ReactorTools($search: String, $environment: ReactorToolEnvironment) {
    ReactorTools(search: $search, environment: $environment) {
      ${TOOL_CONFIG_FIELDS}
    }
  }`,
  variables: {
    'query.search': 'search',
    'query.environment': 'environment',
  },
  resultType: 'array',
  resultMap: {
    tools: 'data',
  },
};

const graphql: Reactory.Forms.IFormGraphDefinition = {
  query: toolsQuery,
  queries: {
    tools: toolsQuery,
  },
  mutation: {
    edit: {
      name: 'ReactorUpdateToolConfiguration',
      text: `mutation ReactorUpdateToolConfiguration($name: String!, $kind: String, $input: ReactorToolConfigurationInput!) {
        ReactorUpdateToolConfiguration(name: $name, kind: $kind, input: $input) {
          ${TOOL_CONFIG_FIELDS}
        }
      }`,
      variables: {
        'formData.name': 'name',
        'formData.kind': 'kind',
        'formData.environment': 'input.environment',
        'formData.enabled': 'input.enabled',
        'formData.roles': 'input.roles',
        'formData.category': 'input.category',
        'formData.alias': 'input.alias',
        'formData.description': 'input.description',
        'formData.icon': 'input.icon',
        'formData.modes': 'input.modes',
        'formData.safeForAutoExecution': 'input.safeForAutoExecution',
      },
      resultType: 'object',
      resultMap: {
        name: 'name',
      },
    },
    reset: {
      name: 'ReactorResetToolConfiguration',
      text: `mutation ReactorResetToolConfiguration($name: String!, $kind: String) {
        ReactorResetToolConfiguration(name: $name, kind: $kind) {
          ${TOOL_CONFIG_FIELDS}
        }
      }`,
      variables: {
        'formData.name': 'name',
        'formData.kind': 'kind',
      },
      resultType: 'object',
      resultMap: {
        name: 'name',
      },
    },
  },
};

export default graphql;
export { toolsQuery };
