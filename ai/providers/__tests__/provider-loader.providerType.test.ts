import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadProviders } from '../provider-loader';

/**
 * `providerType` is parsed from the YAML files and flows to `ProviderConfig`
 * (and from there to the DB entity via the seeder). Unknown fields are dropped.
 */

const MODULE_YAML = `
providers:
  - id: openai
    name: OpenAI
`;

const USER_YAML = `
providers:
  - id: gateway
    name: Example Gateway
    providerType: openai
    endpointUrl: "\${LOADER_TEST_GATEWAY_URL:-https://gateway.example.com/v1}"
    credentialEnvVars:
      apiKey: GATEWAY_API_KEY
      endpoint: GATEWAY_URL
    someUnknownField: dropped
  - id: blank-type
    name: Blank type
    providerType: "  "
  - id: non-string-type
    name: Non-string type
    providerType: 42
`;

const removeDir = (dirPath: string): void => {
  for (const name of fs.readdirSync(dirPath)) {
    const entry = path.join(dirPath, name);
    if (fs.statSync(entry).isDirectory()) removeDir(entry);
    else fs.unlinkSync(entry);
  }
  fs.rmdirSync(dirPath);
};

describe('provider-loader: providerType', () => {
  let dir: string;
  let moduleYamlPath: string;
  let savedHome: string | undefined;
  let savedUrl: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-loader-'));
    fs.mkdirSync(path.join(dir, '.reactor'));
    moduleYamlPath = path.join(dir, 'providers.yaml');
    fs.writeFileSync(moduleYamlPath, MODULE_YAML);
    fs.writeFileSync(path.join(dir, '.reactor', 'providers.yaml'), USER_YAML);
    savedHome = process.env.HOME;
    process.env.HOME = dir;
    savedUrl = process.env.LOADER_TEST_GATEWAY_URL;
    delete process.env.LOADER_TEST_GATEWAY_URL;
  });

  afterEach(() => {
    process.env.HOME = savedHome;
    if (savedUrl === undefined) delete process.env.LOADER_TEST_GATEWAY_URL;
    else process.env.LOADER_TEST_GATEWAY_URL = savedUrl;
    removeDir(dir);
  });

  it('parses providerType from the user file and interpolates endpointUrl', () => {
    process.env.LOADER_TEST_GATEWAY_URL = 'https://gw.internal.example.com/v1';
    const gateway = loadProviders(moduleYamlPath).find((p) => p.id === 'gateway');

    expect(gateway?.providerType).toBe('openai');
    expect(gateway?.endpointUrl).toBe('https://gw.internal.example.com/v1');
    expect(gateway?.credentialEnvVars).toEqual({ apiKey: 'GATEWAY_API_KEY', endpoint: 'GATEWAY_URL' });
    expect(gateway).not.toHaveProperty('someUnknownField');
  });

  it('uses the ${VAR:-default} fallback for endpointUrl', () => {
    const gateway = loadProviders(moduleYamlPath).find((p) => p.id === 'gateway');
    expect(gateway?.endpointUrl).toBe('https://gateway.example.com/v1');
  });

  it('omits a blank or non-string providerType', () => {
    const providers = loadProviders(moduleYamlPath);
    expect(providers.find((p) => p.id === 'blank-type')).not.toHaveProperty('providerType');
    expect(providers.find((p) => p.id === 'non-string-type')).not.toHaveProperty('providerType');
    expect(providers.find((p) => p.id === 'openai')).not.toHaveProperty('providerType');
  });
});
