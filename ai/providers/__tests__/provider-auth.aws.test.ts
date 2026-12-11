import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  deriveCredentialFields,
  isProviderAuthMethod,
  normalizeAuthMethod,
  normalizeAwsConfig,
  resolveProviderAuthSettings,
  validateProviderAwsConfig,
} from '../provider-auth';
import { loadProviders } from '../provider-loader';

/**
 * AWS_SIGV4 (Amazon Bedrock): the server signs requests with its own AWS
 * credentials, so a provider carries only non-secret settings: a region and,
 * optionally, a profile and a role to assume.
 */
describe('provider auth: AWS_SIGV4', () => {
  const ROLE = 'arn:aws:iam::123456789012:role/platform/bedrock-invoke';

  it('is a known auth method, case-insensitively', () => {
    expect(isProviderAuthMethod('aws_sigv4')).toBe(true);
    expect(normalizeAuthMethod(' AWS_SIGV4 ')).toBe('AWS_SIGV4');
  });

  it('normalises the AWS settings, dropping blank optional values', () => {
    expect(
      normalizeAwsConfig({ region: ' EU-Central-1 ', profile: ' bedrock ', roleArn: '', roleSessionName: '   ' })
    ).toEqual({ region: 'eu-central-1', profile: 'bedrock' });
    expect(normalizeAwsConfig(null)).toBeUndefined();
    expect(normalizeAwsConfig(['eu-central-1'])).toBeUndefined();
  });

  it('accepts a region, profile, role and session name', () => {
    expect(
      validateProviderAwsConfig({ region: 'eu-central-1', profile: 'bedrock', roleArn: ROLE, roleSessionName: 'reactory' })
    ).toEqual({ region: 'eu-central-1', profile: 'bedrock', roleArn: ROLE, roleSessionName: 'reactory' });
    expect(validateProviderAwsConfig({ region: 'us-gov-west-1' }).region).toBe('us-gov-west-1');
  });

  it.each([
    [undefined, /at least a region/],
    [{}, /region is required/],
    [{ region: 'Frankfurt' }, /region is required/],
    [{ region: 'eu-central-1', profile: 'has space' }, /profile/],
    [{ region: 'eu-central-1', roleArn: 'bedrock-role' }, /role ARN/],
    [{ region: 'eu-central-1', roleArn: 'arn:aws:iam::12345:role/x' }, /role ARN/],
    [{ region: 'eu-central-1', roleSessionName: 'a' }, /session name/],
  ])('rejects %j', (value, message) => {
    expect(() => validateProviderAwsConfig(value)).toThrow(message);
  });

  it('validates the AWS settings when the method is AWS_SIGV4', () => {
    expect(resolveProviderAuthSettings({ authMethod: 'AWS_SIGV4', aws: { region: 'eu-central-1' } })).toEqual({
      authMethod: 'AWS_SIGV4',
      aws: { region: 'eu-central-1' },
    });
    expect(() => resolveProviderAuthSettings({ authMethod: 'AWS_SIGV4' })).toThrow(/AWS settings/);
  });

  it('checks a method change against the stored AWS settings, and keeps them for other methods', () => {
    // Switching to AWS_SIGV4 with settings already stored.
    expect(
      resolveProviderAuthSettings({ authMethod: 'AWS_SIGV4' }, { authMethod: 'API_KEY', aws: { region: 'us-east-1' } })
    ).toEqual({ authMethod: 'AWS_SIGV4', aws: { region: 'us-east-1' } });
    // Changing only the settings of an AWS provider.
    expect(
      resolveProviderAuthSettings({ aws: { region: 'eu-west-1', profile: 'p' } }, { authMethod: 'AWS_SIGV4', aws: { region: 'us-east-1' } })
    ).toEqual({ aws: { region: 'eu-west-1', profile: 'p' } });
    // Another method keeps half-filled settings without validating them.
    expect(resolveProviderAuthSettings({ authMethod: 'API_KEY', aws: { region: '' } })).toEqual({
      authMethod: 'API_KEY',
      aws: { region: '' },
    });
  });

  it('asks users for no credentials', () => {
    expect(deriveCredentialFields({ authMethod: 'AWS_SIGV4', credentialRequirements: ['awsAccessKeyId'] })).toEqual([]);
  });
});

describe('provider-loader: aws settings', () => {
  let dir: string;
  let savedHome: string | undefined;
  const saved: Record<string, string | undefined> = {};

  const removeDir = (dirPath: string): void => {
    for (const name of fs.readdirSync(dirPath)) {
      const entry = path.join(dirPath, name);
      if (fs.statSync(entry).isDirectory()) removeDir(entry);
      else fs.unlinkSync(entry);
    }
    fs.rmdirSync(dirPath);
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-loader-aws-'));
    fs.mkdirSync(path.join(dir, '.reactor'));
    fs.writeFileSync(
      path.join(dir, 'providers.yaml'),
      `
providers:
  - id: bedrock-us
    name: Bedrock US
    providerType: bedrock
    authMethod: AWS_SIGV4
    aws:
      region: "\${LOADER_TEST_BEDROCK_REGION:-us-east-1}"
      profile: "\${LOADER_TEST_BEDROCK_PROFILE:-}"
  - id: bedrock-unset
    name: Bedrock without a region
    providerType: bedrock
    authMethod: AWS_SIGV4
`
    );
    savedHome = process.env.HOME;
    process.env.HOME = dir;
    for (const name of ['LOADER_TEST_BEDROCK_REGION', 'LOADER_TEST_BEDROCK_PROFILE']) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });

  afterEach(() => {
    process.env.HOME = savedHome;
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    removeDir(dir);
  });

  it('reads the aws block with environment fallbacks and drops a blank profile', () => {
    const provider = loadProviders(path.join(dir, 'providers.yaml')).find((p) => p.id === 'bedrock-us');
    expect(provider?.authMethod).toBe('AWS_SIGV4');
    expect(provider?.aws).toEqual({ region: 'us-east-1' });
  });

  it('interpolates the region and profile from the environment', () => {
    process.env.LOADER_TEST_BEDROCK_REGION = 'eu-central-1';
    process.env.LOADER_TEST_BEDROCK_PROFILE = 'bedrock';
    const provider = loadProviders(path.join(dir, 'providers.yaml')).find((p) => p.id === 'bedrock-us');
    expect(provider?.aws).toEqual({ region: 'eu-central-1', profile: 'bedrock' });
  });

  it('marks a provider with a region available and one without unavailable', () => {
    const providers = loadProviders(path.join(dir, 'providers.yaml'));
    expect(providers.find((p) => p.id === 'bedrock-us')?.status.available).toBe(true);
    expect(providers.find((p) => p.id === 'bedrock-unset')?.status.available).toBe(false);
  });
});
