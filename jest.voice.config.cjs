// Reactor is a host-server module. For an isolated worktree set REACTORY_SERVER
// to the host checkout; the normal in-server layout needs no override.
const path = require('path');
const server = process.env.REACTORY_SERVER || path.resolve(__dirname, '../../..');
module.exports = {
  rootDir: __dirname,
  testEnvironment: 'node',
  testMatch: [
    '<rootDir>/__tests__/unit/AgentVoice.unit.test.ts',
    '<rootDir>/__tests__/unit/ReactorVoiceService.unit.test.ts',
    '<rootDir>/__tests__/unit/ResponseLanguage.unit.test.ts',
    '<rootDir>/__tests__/unit/ResponseLanguageProvider.unit.test.ts',
    '<rootDir>/__tests__/unit/ResponseLanguageWiring.unit.test.ts',
    '<rootDir>/__tests__/unit/PersonaLoaderPrompts.unit.test.ts',
    '<rootDir>/__tests__/unit/PersonaProfileLayers.unit.test.ts',
  ],
  transform: {
    '^.+\\.tsx?$': [require.resolve('ts-jest'), {
      tsconfig: {
        module: 'commonjs', target: 'es2020', esModuleInterop: true,
        experimentalDecorators: true, emitDecoratorMetadata: true, jsx: 'react',
      },
      diagnostics: false, isolatedModules: true,
    }],
  },
  moduleNameMapper: {
    '^@reactory/server-modules/reactory-reactor/(.*)$': '<rootDir>/$1',
    '^@reactory/server-core/(.*)$': `${server}/src/$1`,
    '^@reactory/server-modules/(.*)$': `${server}/src/modules/$1`,
  },
  modulePaths: [`${server}/src`],
};
