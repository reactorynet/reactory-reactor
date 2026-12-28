import Reactory from '@reactorynet/reactory-core';
import { PROVIDER_TYPE_OPTIONS } from './schema';

/**
 * UI schema for the AI Provider editor.
 *
 * Layout: `ui:field: 'TabbedLayout'` groups the (flat) fields into tabs, and
 * `ui:grid-layout` lays each tab's fields out on the 12-column grid. The schema
 * — and therefore the formData shape and the GraphQL input mapping — is
 * unchanged; only the presentation is grouped.
 *
 * The nested `rateLimits` object (Limits tab) renders as a padded sub-section
 * via `ui:options.variant: 'section'`.
 */
const uiSchema: Reactory.Schema.IFormUISchema = {
  'ui:form': {
    componentType: 'div',
    showSubmit: true,
    showHelp: false,
    showRefresh: false,
    toolbarPosition: 'bottom',
    toolbarStyle: {
      display: 'flex',
      justifyContent: 'flex-end',
      paddingTop: '16px',
    },
    submitProps: {
      titleText: 'Save Provider',
    },
  },
  'ui:field': 'TabbedLayout',
  'ui:tab-layout': [
    {
      title: 'Identity',
      icon: 'badge',
      fields: ['id', 'name', 'providerType', 'description'],
    },
    {
      title: 'Connection',
      icon: 'cloud',
      fields: ['endpointUrl', 'apiVersion', 'authComponentFqn', 'defaultModel'],
    },
    {
      title: 'Access',
      icon: 'key',
      fields: ['authMethod', 'oauth', 'aws', 'credentialEnvVars', 'capabilities', 'roles', 'credentialRequirements', 'isEnabled'],
    },
    {
      title: 'Limits',
      icon: 'speed',
      fields: ['rateLimits'],
    },
  ],
  'ui:grid-layout': [
    // Identity
    {
      id: { xs: 12, sm: 6, md: 4, lg: 4 },
      name: { xs: 12, sm: 6, md: 4, lg: 4 },
      providerType: { xs: 12, sm: 12, md: 4, lg: 4 },
    },
    { description: { xs: 12 } },
    // Connection
    {
      endpointUrl: { xs: 12, sm: 12, md: 8, lg: 8 },
      apiVersion: { xs: 12, sm: 12, md: 4, lg: 4 },
    },
    {
      authComponentFqn: { xs: 12, sm: 12, md: 6, lg: 6 },
      defaultModel: { xs: 12, sm: 12, md: 6, lg: 6 },
    },
    // Access
    { authMethod: { xs: 12, sm: 12, md: 6, lg: 6 } },
    { oauth: { xs: 12 } },
    { aws: { xs: 12 } },
    { credentialEnvVars: { xs: 12 } },
    {
      capabilities: { xs: 12, sm: 12, md: 6, lg: 6 },
      roles: { xs: 12, sm: 12, md: 6, lg: 6 },
    },
    {
      credentialRequirements: { xs: 12, sm: 12, md: 8, lg: 8 },
      isEnabled: { xs: 12, sm: 12, md: 4, lg: 4 },
    },
    // Limits (padded sub-section)
    { rateLimits: { xs: 12 } },
  ],
  id: {
    'ui:widget': 'text',
  },
  name: {
    'ui:placeholder': 'OpenAI',
  },
  providerType: {
    // Reactory's SelectWidget reads its options from selectOptions; it does not
    // fall back to the schema enum, so without these it lists only "None".
    'ui:widget': 'SelectWidget',
    'ui:options': {
      selectOptions: PROVIDER_TYPE_OPTIONS.map(({ value, label }) => ({ value, label })),
      remoteData: false,
    },
  },
  description: {
    'ui:widget': 'textarea',
    'ui:options': {
      rows: 3,
    },
  },
  endpointUrl: {
    'ui:placeholder': 'https://api.openai.com/v1',
  },
  apiVersion: {
    'ui:placeholder': '2024-02-15-preview',
  },
  authComponentFqn: {
    'ui:placeholder': 'reactor.OpenAIAuthComponent@1.0.0',
  },
  defaultModel: {
    'ui:placeholder': 'gpt-4o',
  },
  capabilities: {
    'ui:widget': 'checkboxes',
  },
  roles: {
    'ui:widget': 'ChipArrayWidget',
    // The form already shows the title, so the widget must not repeat it.
    'ui:options': {
      placeholder: 'Add a role and press Enter, e.g. GOOGLE_GEMINI',
      allowAdd: true,
      allowDelete: true,
    },
  },
  credentialRequirements: {
    'ui:widget': 'checkboxes',
  },
  authMethod: {
    // Reactory's SelectWidget reads its options from selectOptions; it does not
    // fall back to the schema enum, so without these it lists only "None".
    'ui:widget': 'SelectWidget',
    'ui:options': {
      selectOptions: [
        { value: 'API_KEY', label: 'API key' },
        { value: 'OAUTH_DEVICE', label: 'OAuth device sign-in (per user)' },
        { value: 'NONE', label: 'None' },
        { value: 'AWS_SIGV4', label: "AWS (server's credentials)" },
      ],
      remoteData: false,
    },
  },
  // Shown only for OAUTH_DEVICE (schema `dependencies`).
  oauth: {
    'ui:options': {
      variant: 'section',
    },
    'ui:grid-layout': [
      {
        issuer: { xs: 12, sm: 12, md: 8, lg: 8 },
        clientId: { xs: 12, sm: 12, md: 4, lg: 4 },
      },
      {
        scopes: { xs: 12, sm: 12, md: 8, lg: 8 },
        audience: { xs: 12, sm: 12, md: 4, lg: 4 },
      },
    ],
    issuer: {
      'ui:placeholder': 'https://idp.example.com/oauth2/default',
    },
    clientId: {
      'ui:placeholder': 'example-client-id',
    },
    audience: {
      'ui:placeholder': 'api://gateway',
    },
  },
  // Shown only for API_KEY (schema `dependencies`). Variable names, never keys: the
  // app-wide key itself is set from the provider's detail panel (Set app key).
  credentialEnvVars: {
    'ui:options': {
      variant: 'section',
      allowAdd: true,
      allowDelete: true,
      allowReorder: false,
    },
    items: {
      'ui:grid-layout': [
        {
          field: { xs: 12, sm: 5, md: 4, lg: 4 },
          envVar: { xs: 12, sm: 7, md: 8, lg: 8 },
        },
      ],
      field: {
        'ui:widget': 'SelectWidget',
        'ui:options': {
          selectOptions: [
            { value: 'apiKey', label: 'API key' },
            { value: 'endpoint', label: 'Endpoint URL' },
            { value: 'apiVersion', label: 'API version' },
            { value: 'organization', label: 'Organization' },
            { value: 'deploymentName', label: 'Deployment name' },
          ],
          remoteData: false,
        },
      },
      envVar: {
        'ui:placeholder': 'OPENAI_API_KEY',
      },
    },
  },
  // Shown only for AWS_SIGV4 (schema `dependencies`).
  aws: {
    'ui:options': {
      variant: 'section',
    },
    'ui:grid-layout': [
      {
        region: { xs: 12, sm: 6, md: 4, lg: 4 },
        profile: { xs: 12, sm: 6, md: 8, lg: 8 },
      },
      {
        roleArn: { xs: 12, sm: 12, md: 8, lg: 8 },
        roleSessionName: { xs: 12, sm: 12, md: 4, lg: 4 },
      },
    ],
    region: {
      'ui:placeholder': 'us-east-1',
    },
    profile: {
      'ui:placeholder': 'bedrock',
    },
    roleArn: {
      'ui:placeholder': 'arn:aws:iam::123456789012:role/bedrock-invoke',
    },
  },
  isEnabled: {
    'ui:widget': 'checkbox',
  },
  rateLimits: {
    'ui:options': {
      variant: 'section',
    },
    'ui:grid-layout': [
      {
        requestsPerMinute: { xs: 12, sm: 4, md: 4, lg: 4 },
        tokensPerMinute: { xs: 12, sm: 4, md: 4, lg: 4 },
        concurrentRequests: { xs: 12, sm: 4, md: 4, lg: 4 },
      },
    ],
  },
};

export default uiSchema;
