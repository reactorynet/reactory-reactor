const path = require('path');
const server = process.env.REACTORY_SERVER_ROOT || path.resolve(__dirname, '../../..');
module.exports = {
  rootDir: __dirname,
  testEnvironment: 'node',
  transform: { '^.+\\.tsx?$': ['ts-jest', { diagnostics: false, isolatedModules: true, tsconfig: { target: 'ES2020', module: 'commonjs', esModuleInterop: true, experimentalDecorators: true, jsx: 'react' } }] },
  moduleNameMapper: {
    '^\\.\\./\\.\\./\\.\\./database/(.*)$': `${server}/src/database/$1`,
    '^\\.\\./\\.\\./\\.\\./\\.\\./\\.\\./exceptions$': `${server}/src/exceptions`,
    '^@reactory/server-modules/reactory-reactor/(.*)$': '<rootDir>/$1',
    '^@reactory/server-modules/(.*)$': `${server}/src/modules/$1`,
    '^@reactory/server-core/(.*)$': `${server}/src/$1`,
  },
  testMatch: ['**/__tests__/*.thinking.test.ts', '**/__tests__/thinking*.test.ts'],
};
