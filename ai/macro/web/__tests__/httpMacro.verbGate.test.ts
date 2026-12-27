import { HttpMacro, authoriseHttpVerb, normaliseHttpMethod, HTTP_ALLOWED_METHODS } from '../macro';
import { createMockState } from '../../runtime/__tests__/support/mockState';

/**
 * The per-verb HTTP role gate.
 *
 * Three bypasses existed before these tests:
 *  - `options.method` was merged into the request INIT AFTER the role check, so a
 *    GET-only caller could issue a DELETE;
 *  - any method outside the five verbs (HEAD, a typo, a trailing space) produced
 *    no role and skipped the check entirely;
 *  - the check was conditional on `state.context` existing.
 */

const contextWith = (roles: string[]) => ({
  hasAnyRole: (required: string[]): boolean => required.some((role) => roles.includes(role)),
}) as any;

const stateWith = (roles?: string[]) => createMockState({
  vars: {},
  user: { id: 'user-1' },
  ...(roles ? { context: contextWith(roles) } : {}),
});

describe('HTTP verb role gate', () => {
  const globalAny = global as any;
  const originalFetch = globalAny.fetch;

  beforeEach(() => {
    globalAny.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: { get: () => 'text/plain', forEach: () => undefined },
      text: async () => 'ok',
    }) as any;
  });

  afterEach(() => {
    globalAny.fetch = originalFetch;
  });

  it('refuses POST when the caller only holds HTTP_TOOL_GET (baseline)', async () => {
    const result = await HttpMacro(
      { url: 'https://example.com/', method: 'POST', returnFormat: 'text', cacheToWorkspace: false },
      stateWith(['HTTP_TOOL_GET']),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('HTTP_TOOL_POST');
    expect(globalAny.fetch).not.toHaveBeenCalled();
  });

  it('refuses a method changed through options (GET role, options.method DELETE)', async () => {
    const result = await HttpMacro(
      {
        url: 'https://example.com/',
        method: 'GET',
        options: { method: 'DELETE' },
        returnFormat: 'text',
        cacheToWorkspace: false,
      },
      stateWith(['HTTP_TOOL_GET']),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('may not change the HTTP method');
    expect(globalAny.fetch).not.toHaveBeenCalled();
  });

  it('refuses a method changed through a string options value', async () => {
    const result = await HttpMacro(
      {
        url: 'https://example.com/',
        method: 'GET',
        options: 'method=PUT',
        returnFormat: 'text',
        cacheToWorkspace: false,
      },
      stateWith(['HTTP_TOOL_GET']),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('may not change the HTTP method');
    expect(globalAny.fetch).not.toHaveBeenCalled();
  });

  it('refuses a method changed through a function options result', async () => {
    const result = await HttpMacro(
      {
        url: 'https://example.com/',
        method: 'GET',
        options: async () => ({ method: 'PATCH' }),
        returnFormat: 'text',
        cacheToWorkspace: false,
      },
      stateWith(['HTTP_TOOL_GET']),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('may not change the HTTP method');
    expect(globalAny.fetch).not.toHaveBeenCalled();
  });

  it('refuses a method outside the allowed verbs (HEAD) even with every HTTP role', async () => {
    const result = await HttpMacro(
      { url: 'https://example.com/', method: 'HEAD', returnFormat: 'text', cacheToWorkspace: false },
      stateWith(['ADMIN', 'DEVELOPER', 'HTTP_TOOL_GET', 'HTTP_TOOL_POST', 'HTTP_TOOL_PUT', 'HTTP_TOOL_PATCH', 'HTTP_TOOL_DELETE']),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('Unsupported HTTP method');
    expect(globalAny.fetch).not.toHaveBeenCalled();
  });

  it('normalises a padded/lowercase verb ("post ") and still enforces its role', async () => {
    const denied = await HttpMacro(
      { url: 'https://example.com/', method: 'post ', returnFormat: 'text', cacheToWorkspace: false },
      stateWith(['HTTP_TOOL_GET']),
    );
    expect(denied.success).toBe(false);
    expect(denied.error).toContain('HTTP_TOOL_POST');

    const allowed = await HttpMacro(
      { url: 'https://example.com/', method: 'post ', returnFormat: 'text', cacheToWorkspace: false },
      stateWith(['HTTP_TOOL_POST']),
    );
    expect(allowed.success).toBe(true);
    expect(globalAny.fetch).toHaveBeenCalledWith(
      'https://example.com/',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('fails closed when there is no role-checking context', async () => {
    const result = await HttpMacro(
      { url: 'https://example.com/', method: 'GET', returnFormat: 'text', cacheToWorkspace: false },
      stateWith(),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('role-checking context');
    expect(globalAny.fetch).not.toHaveBeenCalled();
  });

  it('accepts the context passed as the third argument when state.context is absent', async () => {
    const result = await HttpMacro(
      { url: 'https://example.com/', method: 'DELETE', returnFormat: 'text', cacheToWorkspace: false },
      stateWith(),
      contextWith(['ADMIN']),
    );

    expect(result.success).toBe(true);
    expect(globalAny.fetch).toHaveBeenCalledWith(
      'https://example.com/',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('allows ADMIN/DEVELOPER on every verb', async () => {
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      globalAny.fetch.mockClear();
      const result = await HttpMacro(
        { url: 'https://example.com/', method, returnFormat: 'text', cacheToWorkspace: false },
        stateWith(['DEVELOPER']),
      );
      expect(result.success).toBe(true);
    }
  });

  it('keeps the options payload intact when the method is not touched', async () => {
    const result = await HttpMacro(
      {
        url: 'https://example.com/',
        method: 'GET',
        options: { method: 'get', headers: { 'x-test': '1' } },
        returnFormat: 'text',
        cacheToWorkspace: false,
      },
      stateWith(['HTTP_TOOL_GET']),
    );

    expect(result.success).toBe(true);
    expect(globalAny.fetch).toHaveBeenCalledWith(
      'https://example.com/',
      expect.objectContaining({ method: 'GET', headers: { 'x-test': '1' } }),
    );
  });
});

describe('HTTP verb helpers', () => {
  it('exposes exactly the five allowed verbs', () => {
    expect([...HTTP_ALLOWED_METHODS]).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
  });

  it('normalises case and whitespace and rejects unknown verbs', () => {
    expect(normaliseHttpMethod(' get ')).toBe('GET');
    expect(normaliseHttpMethod('post')).toBe('POST');
    expect(normaliseHttpMethod('HEAD')).toBeNull();
    expect(normaliseHttpMethod('TRACE')).toBeNull();
    expect(normaliseHttpMethod(undefined)).toBe('GET');
  });

  it('authoriseHttpVerb fails closed for a missing or throwing checker', () => {
    expect(authoriseHttpVerb('GET', null).allowed).toBe(false);
    expect(authoriseHttpVerb('GET', {}).allowed).toBe(false);
    expect(authoriseHttpVerb('GET', { hasAnyRole: () => { throw new Error('anon'); } }).allowed).toBe(false);
    expect(authoriseHttpVerb('GET', { hasAnyRole: () => false }).allowed).toBe(false);
    expect(authoriseHttpVerb('GET', { hasAnyRole: () => true }).allowed).toBe(true);
  });
});
