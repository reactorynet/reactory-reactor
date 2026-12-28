import AiProvidersGridForm from '../aiProviders';
import { ProviderTableUIOptions } from '../aiProviders/uiSchema';
import AiProviderEditForm from '../aiProviders/edit';
import AiProviderCreateForm from '../aiProviders/create';
import ReactorForms from '../index';

/**
 * Guards the AI Providers admin form wiring.
 *
 * The grid previously referenced `reactor.AiProviderWorkflow@1.0.0` for its
 * add/delete buttons but that component did not exist, so both buttons were
 * inert. These tests assert that every FQN the grid resolves at runtime is
 * actually shipped in the form's `modules` bundle.
 */
/** The parts of the editor JSON schema the tests read. */
interface SchemaNode {
  enum?: string[];
  default?: unknown;
  required?: string[];
  properties?: Record<string, SchemaNode>;
}
interface EditorSchema {
  properties: Record<string, SchemaNode>;
  dependencies?: Record<string, { oneOf?: SchemaNode[] }>;
}

describe('AI provider forms', () => {
  const moduleIds = (AiProvidersGridForm.modules || []).map((m: any) => m.id);

  it('bundles the workflow, detail panel and toolbar client modules', () => {
    expect(moduleIds).toEqual(
      expect.arrayContaining([
        'reactor.AiProviderWorkflow@1.0.0',
        'reactor.AiProviderDetailPanel@1.0.0',
        'reactor.AiProvidersToolbar@1.0.0',
      ])
    );

    (AiProvidersGridForm.modules || []).forEach((module: any) => {
      expect(typeof module.src).toBe('string');
      expect(module.src.length).toBeGreaterThan(0);
    });
  });

  it('wires the detail panel and toolbar through componentMap', () => {
    expect(ProviderTableUIOptions.componentMap).toEqual({
      DetailsPanel: 'reactor.AiProviderDetailPanel@1.0.0',
      Toolbar: 'reactor.AiProvidersToolbar@1.0.0',
    });
  });

  it('maps the expanded row onto the panel `provider` prop', () => {
    expect(ProviderTableUIOptions.detailPanelPropsMap).toEqual({ 'props.rowData': 'provider' });
  });

  it('refreshes the grid when the providers workflow publishes a change', () => {
    expect(ProviderTableUIOptions.refreshEvents).toEqual([{ name: 'reactor.AiProviderChanged' }]);
  });

  it('only references components that are bundled with the form', () => {
    const referenced: string[] = [
      ProviderTableUIOptions.addButtonProps?.onClick,
      ProviderTableUIOptions.deleteButtonProps?.onClick,
      ProviderTableUIOptions.componentMap?.DetailsPanel,
      ProviderTableUIOptions.componentMap?.Toolbar,
    ].filter((value): value is string => typeof value === 'string');

    expect(referenced.length).toBeGreaterThan(0);

    referenced.forEach((reference) => {
      // Handlers are declared as "<componentFqn>/<method>".
      const componentFqn = reference.includes('/') ? reference.split('/')[0] : reference;
      expect(moduleIds).toContain(componentFqn);
    });
  });

  it('registers create and edit editor forms', () => {
    const ids = (ReactorForms as any[]).map((form) => form.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'reactor.AiProvidersGrid@1.0.0',
        'reactor.AiProviderEdit@1.0.0',
        'reactor.AiProviderCreate@1.0.0',
      ])
    );
  });

  it('lays the provider editor out on the 12-column grid', () => {
    const ui: any = AiProviderEditForm.uiSchema;
    expect(ui['ui:field']).toBe('TabbedLayout');
    expect(Array.isArray(ui['ui:grid-layout'])).toBe(true);
    expect(ui['ui:grid-layout'].length).toBeGreaterThan(0);
  });

  it('lists every auth method in the editor dropdown', () => {
    const ui = AiProviderEditForm.uiSchema as Record<string, any>;
    const schema = AiProviderEditForm.schema as Record<string, any>;
    const options: Array<{ value: string }> = ui.authMethod['ui:options'].selectOptions;

    expect(ui.authMethod['ui:widget']).toBe('SelectWidget');
    expect(options.map((option) => option.value)).toEqual(schema.properties.authMethod.enum);
  });

  it('lists every provider type in the editor dropdown, for create and edit', () => {
    [AiProviderEditForm, AiProviderCreateForm].forEach((form) => {
      const ui = form.uiSchema as Record<string, any>;
      const schema = form.schema as Record<string, any>;
      const options: Array<{ value: string; label: string }> =
        ui.providerType['ui:options'].selectOptions;

      expect(ui.providerType['ui:widget']).toBe('SelectWidget');
      expect(options.map((option) => option.value)).toEqual(schema.properties.providerType.enum);
      options.forEach((option) => expect(option.label).toBeTruthy());
    });
  });

  it('offers only the provider types ReactorConversationService can route', () => {
    const schema = AiProviderEditForm.schema as Record<string, any>;
    const types: string[] = schema.properties.providerType.enum;
    // executeProviderChat: ollama, google, bedrock, anthropic, and the
    // OpenAIService default (openai, xai).
    expect([...types].sort()).toEqual(['anthropic', 'bedrock', 'google', 'ollama', 'openai', 'xai']);
    expect(schema.properties.providerType.default).toBe('openai');
  });

  it('filters the grid by the same provider types as the editor', () => {
    const grid = AiProvidersGridForm.schema as Record<string, any>;
    const editor = AiProviderEditForm.schema as Record<string, any>;
    expect(grid.properties.providers.items.properties.providerType.enum).toEqual(
      editor.properties.providerType.enum
    );
  });

  it('groups the provider editor fields into tabs', () => {
    const ui: any = AiProviderEditForm.uiSchema;
    const layout: Array<{ title?: string; fields?: string[] }> = ui['ui:tab-layout'];

    expect(ui['ui:field']).toBe('TabbedLayout');
    expect(layout.map((tab) => tab.title)).toEqual(['Identity', 'Connection', 'Access', 'Limits']);

    // Every field named by a tab must exist in the schema, otherwise the tab
    // (or the field) would silently vanish from the editor. Fields a
    // `dependencies` branch adds (the OAuth settings) count as schema fields.
    const schema = AiProviderEditForm.schema as unknown as EditorSchema;
    const dependencyProperties = Object.values(schema.dependencies || {}).flatMap((dependency) =>
      (dependency.oneOf || []).flatMap((branch) => Object.keys(branch.properties || {}))
    );
    const schemaProperties = Array.from(new Set([...Object.keys(schema.properties), ...dependencyProperties]));
    const tabFields = layout.flatMap((tab) => tab.fields ?? []);
    tabFields.forEach((field) => expect(schemaProperties).toContain(field));

    // No field is left out of the tabs.
    expect(new Set(tabFields)).toEqual(new Set(schemaProperties));
  });

  it('renders the nested rate-limits object as a padded section with its own grid', () => {
    const ui: any = AiProviderEditForm.uiSchema;
    expect(ui.rateLimits['ui:options']).toEqual({ variant: 'section' });
    expect(Array.isArray(ui.rateLimits['ui:grid-layout'])).toBe(true);
  });

  it('groups related fields onto shared grid rows', () => {
    const ui: any = AiProviderEditForm.uiSchema;
    const rows: Array<Record<string, unknown>> = ui['ui:grid-layout'];
    const rowFor = (field: string) => rows.find((row) => Object.prototype.hasOwnProperty.call(row, field));

    // Identity fields share a row; connection fields share a row.
    expect(rowFor('id')).toBe(rowFor('name'));
    expect(rowFor('endpointUrl')).toBe(rowFor('apiVersion'));
    expect(rowFor('capabilities')).toBe(rowFor('roles'));
  });

  it('offers the auth methods and shows OAuth settings only for OAUTH_DEVICE', () => {
    const schema = AiProviderEditForm.schema as unknown as EditorSchema;
    expect(schema.properties.authMethod.enum).toEqual(['API_KEY', 'OAUTH_DEVICE', 'NONE', 'AWS_SIGV4']);
    expect(schema.properties.authMethod.default).toBe('API_KEY');
    expect(schema.properties.oauth).toBeUndefined();

    const branches = schema.dependencies?.authMethod?.oneOf ?? [];
    const oauthBranch = branches.find((branch) => branch.properties?.authMethod?.enum?.includes('OAUTH_DEVICE'));
    const otherBranch = branches.find((branch) => branch.properties?.authMethod?.enum?.includes('API_KEY'));
    expect(otherBranch?.properties?.oauth).toBeUndefined();
    // API_KEY has its own branch (it adds the environment variable list); NONE adds nothing.
    expect(otherBranch?.properties?.authMethod?.enum).toEqual(['API_KEY']);
    const noneBranch = branches.find((branch) => branch.properties?.authMethod?.enum?.includes('NONE'));
    expect(Object.keys(noneBranch?.properties ?? {})).toEqual(['authMethod']);
    expect(oauthBranch?.required).toEqual(['oauth']);
    expect(Object.keys(oauthBranch?.properties?.oauth?.properties ?? {})).toEqual(['issuer', 'clientId', 'scopes', 'audience']);
    expect(oauthBranch?.properties?.oauth?.required).toEqual(['issuer', 'clientId', 'scopes']);
    // A public client: nothing secret is configured on the provider.
    expect(JSON.stringify(oauthBranch?.properties?.oauth)).not.toMatch(/secret/i);

    // Both create and edit forms submit the auth fields.
    const graph = AiProviderEditForm.graphql as unknown as { mutation: { edit: { variables: Record<string, string> } } };
    const variables = graph.mutation.edit.variables;
    expect(variables['formData.authMethod']).toBe('input.authMethod');
    expect(variables['formData.oauth']).toBe('input.oauth');
    expect((AiProviderCreateForm.schema as unknown as EditorSchema).properties.authMethod).toBeDefined();
  });

  it('offers AWS (server credentials) with a region, profile and role, and submits them', () => {
    const schema = AiProviderEditForm.schema as unknown as EditorSchema;
    expect((schema.properties.authMethod as any).enum).toContain('AWS_SIGV4');
    const branches = (schema as any).dependencies.authMethod.oneOf as any[];
    const awsBranch = branches.find((branch) => branch.properties?.authMethod?.enum?.includes('AWS_SIGV4'));
    expect(awsBranch?.required).toEqual(['aws']);
    expect(Object.keys(awsBranch?.properties?.aws?.properties ?? {})).toEqual(['region', 'profile', 'roleArn', 'roleSessionName']);
    expect(awsBranch?.properties?.aws?.required).toEqual(['region']);
    // Nothing secret is configured on the provider: the server's AWS credentials are used.
    expect(Object.keys(awsBranch?.properties?.aws?.properties ?? {}).join(' ')).not.toMatch(/secret|key/i);

    const graph = AiProviderEditForm.graphql as unknown as { mutation: { edit: { variables: Record<string, string> } } };
    expect(graph.mutation.edit.variables['formData.aws']).toBe('input.aws');
  });

  it('locks the provider id in edit mode and requires it when creating', () => {
    const editId = (AiProviderEditForm.schema as any).properties.id;
    const createId = (AiProviderCreateForm.schema as any).properties.id;

    expect(editId.readOnly).toBe(true);
    expect(createId.readOnly).toBe(false);
    expect((AiProviderEditForm.schema as any).required).toEqual(['name']);
    expect((AiProviderCreateForm.schema as any).required).toEqual(['id', 'name']);
  });

  it('lets an administrator type any role, such as GOOGLE_GEMINI', () => {
    // It offered only USER and ADMIN, so no other role could be set.
    const roles = (AiProviderEditForm.schema as any).properties.roles;
    expect(roles.items).toEqual({ type: 'string' });
    expect(roles.default).toEqual(['USER']);
    expect((AiProviderEditForm.uiSchema as any).roles['ui:widget']).toBe('ChipArrayWidget');
    expect(AiProviderEditForm.roles).toEqual(['ADMIN']);
    expect(AiProviderCreateForm.roles).toEqual(['ADMIN']);
  });

  it('can turn a provider off from its detail panel, sending only that', () => {
    const source = (id: string) => (AiProvidersGridForm.modules || []).find((m: any) => m.id === id)?.src as string;
    expect(source('reactor.AiProviderDetailPanel@1.0.0')).toContain('setEnabled');
    expect(source('reactor.AiProviderWorkflow@1.0.0')).toMatch(/input:\s*\{\s*isEnabled:\s*args\.isEnabled\s*\}/);
  });
});
