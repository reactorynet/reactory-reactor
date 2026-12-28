import Reactory from '@reactorynet/reactory-core';
import { toolsGridSchema, toolEditSchema } from './schema';
import { gridUiSchema, editUiSchema } from './uiSchema';
import graphql from './graphql';

/**
 * Tool configuration admin forms.
 *
 * - `reactor.ToolsGrid@1.0.0`  — grid of every tool and macro with its effective
 *   configuration (environment, roles, enabled, override source). The grid is
 *   read-only; the edit form below is opened for one item.
 * - `reactor.ToolEdit@1.0.0`   — edit the overridable properties of one tool or
 *   macro. Saving writes a database override (which takes precedence over
 *   `~/.reactor/tools.yaml`) and repopulates the registries.
 *
 * ADMIN-only: an override decides who may use a tool and whether it exists.
 */
const ToolsGridForm: Reactory.Forms.IReactoryForm = {
  id: 'reactor.ToolsGrid@1.0.0',
  nameSpace: 'reactor',
  name: 'ToolsGrid',
  version: '1.0.0',
  uiFramework: 'material',
  uiSupport: ['material'],
  title: 'Tool Configuration',
  description: 'Manage tool execution environment, roles, descriptions and other overridable properties.',
  icon: 'handyman',
  tags: ['reactor', 'tools', 'admin', 'configuration', 'grid'],
  registerAsComponent: true,
  schema: toolsGridSchema,
  uiSchema: gridUiSchema,
  graphql,
  roles: ['ADMIN', 'SUPERADMIN'],
};

const ToolEditForm: Reactory.Forms.IReactoryForm = {
  id: 'reactor.ToolEdit@1.0.0',
  nameSpace: 'reactor',
  name: 'ToolEdit',
  version: '1.0.0',
  uiFramework: 'material',
  uiSupport: ['material'],
  title: 'Edit Tool Configuration',
  description: 'Override the environment, roles, description and other properties for one tool or macro.',
  icon: 'tune',
  registerAsComponent: true,
  schema: toolEditSchema,
  uiSchema: editUiSchema,
  graphql,
  backButton: false,
  roles: ['ADMIN', 'SUPERADMIN'],
};

export { ToolsGridForm, ToolEditForm };
export default ToolsGridForm;
