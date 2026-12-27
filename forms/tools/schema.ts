import Reactory from '@reactorynet/reactory-core';

/** Grid schema: the list of registered tools and macros with effective config. */
export const toolsGridSchema: Reactory.Schema.AnySchema = {
  type: 'object',
  title: 'Tool Configuration',
  properties: {
    tools: {
      type: 'array',
      title: 'Tools & Macros',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', title: 'Name' },
          kind: { type: 'string', title: 'Kind' },
          macro: { type: 'string', title: 'Macro' },
          category: { type: 'string', title: 'Category' },
          description: { type: 'string', title: 'Description' },
          icon: { type: 'string', title: 'Icon' },
          runat: { type: 'string', title: 'Run at' },
          defaultEnvironment: { type: 'string', title: 'Default environment' },
          environment: { type: 'string', title: 'Environment' },
          defaultRoles: { type: 'array', title: 'Default roles', items: { type: 'string' } },
          roles: { type: 'array', title: 'Roles', items: { type: 'string' } },
          defaultEnabled: { type: 'boolean', title: 'Default enabled' },
          enabled: { type: 'boolean', title: 'Enabled' },
          modes: { type: 'array', title: 'Approval modes', items: { type: 'string' } },
          safeForAutoExecution: { type: 'boolean', title: 'Safe for auto execution' },
          available: { type: 'boolean', title: 'Available here' },
          overriddenFields: { type: 'array', title: 'Overridden fields', items: { type: 'string' } },
          source: { type: 'string', title: 'Source' },
        },
      },
    },
  },
};

/**
 * Edit schema: the overridable properties only. `name` and `kind` identify the
 * target and are read-only. Fields left empty fall back to the code definition.
 */
export const toolEditSchema: Reactory.Schema.AnySchema = {
  type: 'object',
  title: 'Tool Configuration Override',
  required: ['name'],
  properties: {
    name: { type: 'string', title: 'Tool / Macro name', readOnly: true },
    kind: { type: 'string', title: 'Kind', readOnly: true, enum: ['tool', 'macro'] },
    defaultEnvironment: { type: 'string', title: 'Default environment', readOnly: true },
    available: { type: 'boolean', title: 'Available in this environment', readOnly: true },
    overriddenFields: { type: 'array', title: 'Overridden fields', readOnly: true, items: { type: 'string' } },
    source: { type: 'string', title: 'Override source', readOnly: true },
    environment: {
      type: 'string',
      title: 'Environment',
      enum: ['LOCAL', 'CLOUD', 'BOTH'],
      description: 'LOCAL only on a local/desktop install, CLOUD only on a hosted deployment, BOTH everywhere.',
    },
    enabled: { type: 'boolean', title: 'Enabled', description: 'False removes the tool from every session.' },
    roles: {
      type: 'array',
      title: 'Roles',
      uniqueItems: true,
      items: { type: 'string' },
      description: 'Caller must hold at least one of these. Empty = no role restriction.',
    },
    category: { type: 'string', title: 'Category' },
    alias: { type: 'string', title: 'Alias', description: 'Macro only: an alternative name for the macro.' },
    description: { type: 'string', title: 'Description', description: 'What the model reads about the tool.' },
    icon: { type: 'string', title: 'Icon' },
    modes: {
      type: 'array',
      title: 'Approval modes',
      uniqueItems: true,
      items: { type: 'string', enum: ['auto', 'safe_auto', 'prompt', 'plan'] },
    },
    safeForAutoExecution: { type: 'boolean', title: 'Safe for auto execution' },
  },
};

export default toolsGridSchema;
