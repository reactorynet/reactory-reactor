import { loadGraphQLTypeDefinitions } from '@reactory/server-core/graph/graphql-loader';

const ReactorTypeDefinitions = loadGraphQLTypeDefinitions(
  [
    'ReactorPersona',
    'ReactorChat',
    'ReactorProviders',
    'ReactorCapabilities',
    'ReactorMessageProcessing',
    'ReactorAIUsage',
    'ReactorContinuation',
    'ReactorProgramme',
    'ReactorTools',
    // Instead of a single file, load all files in the new ReactorSystemGraph directory
    'ReactorSystemGraph/types',
    'ReactorSystemGraph/project',
    'ReactorSystemGraph/report',
    'ReactorSystemGraph/platform',
    'ReactorSystemGraph/ui',
    'ReactorSystemGraph/links',
    'ReactorSystemGraph/graph',
    'ReactorSystemGraph/perspective',
    'ReactorSystemGraph/inputs',
    'ReactorSystemGraph/mutations',
    '../mcp/mcp',

    'ReactorSystemGraph/queries',
  ],
  __dirname,
  'REACTOR'
);

export default ReactorTypeDefinitions;
