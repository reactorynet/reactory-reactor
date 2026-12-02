import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  deriveCredentialFields,
  isSecretCredentialField,
  normalizeAuthMethod,
  normalizeOAuthConfig,
  resolveProviderAuthSettings,
  validateProviderOAuthConfig,
} from '../provider-auth';
import { loadProviders } from '../provider-loader';

const OAUTH = {
  issuer: 'https://idp.example.com/oauth2/default',
  clientId: 'example-client-id',
  scopes: ['openid', 'email', 'offline_access', 'gateway'],
};

describe('provider auth settings', () => {
  describe('normalizeAuthMethod', () => {
    it('defaults unknown and empty values to API_KEY', () => {
      expect(normalizeAuthMethod(undefined)).toBe('API_KEY');
      expect(normalizeAuthMethod('')).toBe('API_KEY');
      expect(normalizeAuthMethod('magic')).toBe('API_KEY');
      expect(normalizeAuthMethod('oauth_device')).toBe('OAUTH_DEVICE');
      expect(normalizeAuthMethod('NONE')).toBe('NONE');
    });
  });

  describe('normalizeOAuthConfig', () => {
    it('trims, drops a trailing slash and splits scope strings', () => {
      expect(
        normalizeOAuthConfig({
          issuer: ' https://idp.example.com/oauth2/default/ ',
          clientId: ' example-client-id ',
          scopes: ['openid email', 'offline_access,gateway', 'openid'],
          audience: '',
        })
      ).toEqual(OAUTH);
    });

    it('accepts scopes as one string and keeps an audience', () => {
      expect(normalizeOAuthConfig({ ...OAUTH, scopes: 'openid email', audience: 'api://gateway' })).toEqual({
        ...OAUTH,
        scopes: ['openid', 'email'],
        audience: 'api://gateway',
      });
    });

    it('returns undefined for a non-object', () => {
      expect(normalizeOAuthConfig(null)).toBeUndefined();
      expect(normalizeOAuthConfig('https://idp.example.com')).toBeUndefined();
      expect(normalizeOAuthConfig([])).toBeUndefined();
    });
  });

  describe('admin validation', () => {
    it('accepts a complete https config', () => {
      expect(validateProviderOAuthConfig(OAUTH)).toEqual(OAUTH);
    });

    it.each([
      ['http issuer', { ...OAUTH, issuer: 'http://idp.example.com/oauth2/default' }, /https:\/\//],
      ['localhost over http', { ...OAUTH, issuer: 'http://localhost:8080' }, /https:\/\//],
      ['not a URL', { ...OAUTH, issuer: 'idp.example.com' }, /https:\/\//],
      ['missing issuer', { ...OAUTH, issuer: '' }, /https:\/\//],
      ['issuer with credentials', { ...OAUTH, issuer: 'https://user:pw@idp.example.com' }, /without credentials/],
      ['issuer with a query', { ...OAUTH, issuer: 'https://idp.example.com/?a=1' }, /without credentials/],
      ['blank client id', { ...OAUTH, clientId: '  ' }, /client id/],
      ['no scopes', { ...OAUTH, scopes: [] }, /scope/],
      ['blank scopes', { ...OAUTH, scopes: [' ', ''] }, /scope/],
    ])('rejects %s', (_name, config, message) => {
      expect(() => validateProviderOAuthConfig(config)).toThrow(message);
    });

    it('rejects a missing config', () => {
      expect(() => validateProviderOAuthConfig(undefined)).toThrow(/OAuth settings/);
    });

    it('requires OAuth settings when switching a provider to OAUTH_DEVICE', () => {
      expect(() => resolveProviderAuthSettings({ authMethod: 'OAUTH_DEVICE' })).toThrow(/OAuth settings/);
      expect(resolveProviderAuthSettings({ authMethod: 'OAUTH_DEVICE', oauth: OAUTH })).toEqual({
        authMethod: 'OAUTH_DEVICE',
        oauth: OAUTH,
      });
    });

    it('checks a changed method against the stored config, and a changed config against the stored method', () => {
      expect(resolveProviderAuthSettings({ authMethod: 'OAUTH_DEVICE' }, { authMethod: 'API_KEY', oauth: OAUTH })).toEqual({
        authMethod: 'OAUTH_DEVICE',
        oauth: OAUTH,
      });
      expect(() =>
        resolveProviderAuthSettings({ oauth: { ...OAUTH, issuer: 'http://idp.example.com' } }, { authMethod: 'OAUTH_DEVICE' })
      ).toThrow(/https/);
    });

    it('rejects an unknown method and leaves untouched settings alone', () => {
      expect(() => resolveProviderAuthSettings({ authMethod: 'PASSWORD' })).toThrow(/Unknown auth method/);
      expect(resolveProviderAuthSettings({})).toEqual({});
      expect(resolveProviderAuthSettings({ authMethod: 'API_KEY' })).toEqual({ authMethod: 'API_KEY' });
    });
  });

  describe('deriveCredentialFields', () => {
    it('returns nothing for OAUTH_DEVICE and NONE', () => {
      expect(deriveCredentialFields({ authMethod: 'OAUTH_DEVICE', credentialRequirements: ['apiKey'] })).toEqual([]);
      expect(deriveCredentialFields({ authMethod: 'NONE', credentialRequirements: ['apiKey'] })).toEqual([]);
    });

    it('falls back to a required apiKey when nothing is declared', () => {
      expect(deriveCredentialFields({})).toEqual([
        { name: 'apiKey', label: 'API key', secret: true, required: true },
      ]);
    });

    it('lists requirements, then env var keys, with labels, secrecy and the endpoint placeholder', () => {
      const fields = deriveCredentialFields({
        endpointUrl: 'https://gateway.example.com/v1',
        credentialRequirements: ['apiKey', 'deploymentName'],
        credentialEnvVars: { apiKey: 'GATEWAY_API_KEY', endpoint: 'GATEWAY_URL', organization: 'GATEWAY_ORG' },
      });
      expect(fields.map((f) => f.name)).toEqual(['apiKey', 'deploymentName', 'endpoint', 'organization']);
      expect(fields[0]).toEqual({ name: 'apiKey', label: 'API key', secret: true, required: true });
      expect(fields[1]).toMatchObject({ label: 'Deployment name', secret: false, required: true });
      expect(fields[2]).toMatchObject({
        label: 'Endpoint URL',
        secret: false,
        required: false,
        placeholder: 'https://gateway.example.com/v1',
      });
      expect(fields[3]).toMatchObject({ label: 'Organization', secret: false, required: false });
    });

    it('marks AWS keys secret and humanises unknown keys', () => {
      const fields = deriveCredentialFields({
        credentialEnvVars: {
          awsAccessKeyId: 'AWS_ACCESS_KEY_ID',
          awsSecretAccessKey: 'AWS_SECRET_ACCESS_KEY',
          awsRegion: 'AWS_REGION',
          tenantName: 'TENANT',
          serviceToken: 'TOKEN',
        },
      });
      const byName = Object.fromEntries(fields.map((f) => [f.name, f]));
      expect(byName.awsAccessKeyId).toMatchObject({ label: 'AWS access key ID', secret: true });
      expect(byName.awsSecretAccessKey).toMatchObject({ label: 'AWS secret access key', secret: true });
      expect(byName.awsRegion).toMatchObject({ label: 'AWS region', secret: false });
      expect(byName.tenantName).toMatchObject({ label: 'Tenant name', secret: false });
      expect(byName.serviceToken).toMatchObject({ label: 'Service token', secret: true });
      expect(fields.some((f) => f.name === 'apiKey')).toBe(false);
    });

    it('classifies secret field names', () => {
      expect(isSecretCredentialField('apiKey')).toBe(true);
      expect(isSecretCredentialField('clientSecret')).toBe(true);
      expect(isSecretCredentialField('endpoint')).toBe(false);
      expect(isSecretCredentialField('apiVersion')).toBe(false);
    });
  });

  describe('YAML loader', () => {
    let dir: string;
    let savedHome: string | undefined;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-auth-'));
      savedHome = process.env.HOME;
      process.env.HOME = dir;
      fs.writeFileSync(
        path.join(dir, 'providers.yaml'),
        `
providers:
  - id: gateway
    name: Example Gateway
    providerType: openai
    endpointUrl: https://gateway.example.com/v1
    authMethod: OAUTH_DEVICE
    oauth:
      issuer: https://idp.example.com/oauth2/default
      clientId: example-client-id
      scopes: openid email offline_access gateway
  - id: local
    name: Local
    authMethod: none
  - id: plain
    name: Plain
`
      );
    });

    afterEach(() => {
      process.env.HOME = savedHome;
      for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name));
      fs.rmdirSync(dir);
    });

    it('reads authMethod and oauth, and treats a sign-in provider as available', () => {
      const providers = loadProviders(path.join(dir, 'providers.yaml'));
      const gateway = providers.find((p) => p.id === 'gateway');
      expect(gateway?.authMethod).toBe('OAUTH_DEVICE');
      expect(gateway?.oauth).toEqual(OAUTH);
      expect(gateway?.status.available).toBe(true);
      expect(providers.find((p) => p.id === 'local')?.authMethod).toBe('NONE');
      const plain = providers.find((p) => p.id === 'plain');
      expect(plain?.authMethod).toBe('API_KEY');
      expect(plain).not.toHaveProperty('oauth');
    });
  });
});
