import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import ReactorProviderService from '../ReactorProviderService';
import { ReactorPostgresDataSource, ReactoryAiProvider } from '../../../models';

jest.mock('../../../models', () => {
  const actual = jest.requireActual('../../../models');
  return {
    ...actual,
    ReactorPostgresDataSource: {
      isInitialized: false,
      getRepository: jest.fn(),
    },
  };
});

/**
 * A registry provider whose providerType has a dedicated service (anthropic) is
 * routed to that service whatever its id, so a gateway such as `claude-gateway`
 * reaches AnthropicService and gets the Anthropic response adapter. Every other
 * provider keeps routing by id.
 */

const makeContext = (): Reactory.Server.IReactoryContext =>
  ({
    user: { authentications: [] },
    partner: { auth_config: [] },
    hasRole: () => false,
    error: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    getService: jest.fn(),
  }) as unknown as Reactory.Server.IReactoryContext;

const removeDir = (dirPath: string): void => {
  for (const name of fs.readdirSync(dirPath)) {
    const entry = path.join(dirPath, name);
    if (fs.statSync(entry).isDirectory()) removeDir(entry);
    else fs.unlinkSync(entry);
  }
  fs.rmdirSync(dirPath);
};

describe('ReactorProviderService routing by provider type', () => {
  let dir: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reactor-type-routing-'));
    fs.mkdirSync(path.join(dir, '.reactor'));
    fs.writeFileSync(
      path.join(dir, '.reactor', 'providers.yaml'),
      JSON.stringify({
        providers: [
          {
            id: 'Claude-Gateway',
            name: 'Example Gateway (Claude)',
            providerType: 'anthropic',
            endpointUrl: 'https://gateway.example.com/anthropic',
            models: [{ id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', capabilities: ['text-generation'] }],
          },
          { id: 'gateway', name: 'Example Gateway', providerType: 'custom', endpointUrl: 'https://gateway.example.com/v1' },
          { id: 'openai-gateway', name: 'OpenAI Gateway', providerType: 'openai', endpointUrl: 'https://gateway.example.com/v1' },
        ],
      })
    );
    savedHome = process.env.HOME;
    process.env.HOME = dir;
  });

  afterEach(() => {
    process.env.HOME = savedHome;
    removeDir(dir);
  });

  const newService = () => new ReactorProviderService({} as Reactory.Service.IReactoryServiceProps, makeContext());

  it('routes an anthropic-typed provider to the anthropic service, matching the id case-insensitively', async () => {
    const service = newService();
    expect(await service.resolveServiceType('Claude-Gateway')).toBe('anthropic');
    expect(await service.resolveServiceType('claude-gateway')).toBe('anthropic');
  });

  it('keeps routing every other provider by id', async () => {
    const service = newService();
    expect(await service.resolveServiceType('anthropic')).toBe('anthropic');
    expect(await service.resolveServiceType('google')).toBe('google');
    expect(await service.resolveServiceType('gateway')).toBe('gateway');
    expect(await service.resolveServiceType('openai-gateway')).toBe('openai-gateway');
    expect(await service.resolveServiceType('not-registered')).toBe('not-registered');
  });

  it('gives an anthropic-typed provider the Anthropic response adapter', async () => {
    const service = newService();
    const anthropic = await service.getAdapter('anthropic');
    expect(await service.getAdapter('claude-gateway')).toBe(anthropic);
    expect(await service.getAdapter('gateway')).not.toBe(anthropic);
  });

  it('treats an anthropic-typed provider as wired for structured output', async () => {
    const service = newService();
    expect(await service.modelSupportsStructuredOutput('claude-gateway', 'claude-haiku-5-5')).toBe(true);
    expect(await service.modelSupportsStructuredOutput('gateway')).toBe(false);
  });

  describe('a provider that exists only in PostgreSQL', () => {
    // A provider added through the admin forms is not in any YAML file, so a new
    // service instance only learns its type once the database hydration it starts
    // in its constructor has finished. Type lookups must wait for that.
    const dataSource = ReactorPostgresDataSource as unknown as { isInitialized: boolean; getRepository: jest.Mock };

    beforeEach(() => {
      const dbGateway = Object.assign(new ReactoryAiProvider(), {
        id: 'db-claude-gateway',
        name: 'Admin-added Claude gateway',
        providerType: 'anthropic',
        endpointUrl: 'https://gateway.example.com/anthropic',
        isEnabled: true,
        models: [],
      });
      dataSource.isInitialized = true;
      dataSource.getRepository.mockReturnValue({
        count: jest.fn(async () => 1),
        find: jest.fn(async () => [dbGateway]),
      });
    });

    afterEach(() => {
      dataSource.isInitialized = false;
      dataSource.getRepository.mockReset();
    });

    it('gets the Anthropic adapter from a fresh service instance', async () => {
      const service = newService();
      const gatewayAdapter = await service.getAdapter('db-claude-gateway');
      expect(gatewayAdapter).toBe(await service.getAdapter('anthropic'));
    });

    it('is treated as wired for structured output by a fresh service instance', async () => {
      expect(await newService().modelSupportsStructuredOutput('db-claude-gateway')).toBe(true);
    });
  });
});
