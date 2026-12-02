import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import ReactorProviderService from '../ReactorProviderService';

/**
 * A provider id with no dedicated adapter is routed to OpenAIService by
 * `executeProviderChat`, so `getAdapter` must hand back the OpenAI-compatible
 * adapter for it. Returning undefined made `sendMessage` throw a TypeError on
 * `adapter.adaptResponse` after the model had already answered.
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

/** `fs.rmSync` is missing from the repo's @types/node, so remove the temp tree by hand. */
const removeDir = (dirPath: string): void => {
  for (const name of fs.readdirSync(dirPath)) {
    const entry = path.join(dirPath, name);
    if (fs.statSync(entry).isDirectory()) removeDir(entry);
    else fs.unlinkSync(entry);
  }
  fs.rmdirSync(dirPath);
};

describe('ReactorProviderService.getAdapter fallback', () => {
  let dir: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reactor-adapter-'));
    fs.mkdirSync(path.join(dir, '.reactor'));
    fs.writeFileSync(
      path.join(dir, '.reactor', 'providers.yaml'),
      JSON.stringify({
        providers: [{ id: 'gateway', name: 'Example Gateway', endpointUrl: 'https://gateway.example.com/v1' }],
      })
    );
    savedHome = process.env.HOME;
    process.env.HOME = dir;
  });

  afterEach(() => {
    process.env.HOME = savedHome;
    removeDir(dir);
  });

  it('returns an OpenAI-compatible adapter named after the registry provider', async () => {
    const service = new ReactorProviderService({} as Reactory.Service.IReactoryServiceProps, makeContext());
    const adapter = await service.getAdapter('gateway');

    expect(adapter).toBeDefined();
    expect(adapter.adaptResponse(null)).toMatchObject({
      __typename: 'ReactorErrorResponse',
      message: 'No response from Example Gateway',
    });
    expect(
      adapter.adaptResponse({
        id: 'chatcmpl-1',
        sessionId: 's-1',
        choices: [{ message: { role: 'assistant', content: 'hello', tool_calls: undefined } }],
      })
    ).toMatchObject({ __typename: 'ReactorChatMessage', id: 'chatcmpl-1', role: 'assistant', content: 'hello' });
    expect(adapter.adaptStreamingResponse({ id: 'x', token: 't' }).endpoint).toBe('/api/reactor/stream/gateway');
  });

  it('falls back to the id when the provider is not in the registry', async () => {
    const service = new ReactorProviderService({} as Reactory.Service.IReactoryServiceProps, makeContext());
    const adapter = await service.getAdapter('Unlisted-Gateway');

    expect(adapter.adaptResponse(null).message).toBe('No response from Unlisted-Gateway');
    expect(adapter.adaptStreamingResponse({ id: 'x' }).endpoint).toBe('/api/reactor/stream/unlisted-gateway');
  });

  it('keeps the dedicated adapters unchanged', async () => {
    const service = new ReactorProviderService({} as Reactory.Service.IReactoryServiceProps, makeContext());

    const openai = await service.getAdapter('openai');
    expect(openai.adaptResponse(null).message).toBe('No response from OpenAI');
    expect(openai.adaptStreamingResponse({ id: 'x' }).endpoint).toBe('/api/reactor/stream');

    expect((await service.getAdapter('Ollama')).adaptResponse(null).message).toBe('No response from Ollama');
    expect((await service.getAdapter('anthropic')).adaptStreamingResponse({ id: 'x' }).endpoint)
      .toBe('/api/reactor/stream/anthropic');
    expect((await service.getAdapter('google')).adaptResponse(null).message).toBe('No response from Google');
    expect(await service.getAdapter('anthropic')).toBe(await service.getAdapter('anthropic'));
  });

  it('returns undefined for an empty provider id', async () => {
    const service = new ReactorProviderService({} as Reactory.Service.IReactoryServiceProps, makeContext());
    expect(await service.getAdapter('')).toBeUndefined();
  });
});
