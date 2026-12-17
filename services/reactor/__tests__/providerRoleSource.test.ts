import { registerProviderRoleSource } from '../providerRoleSource';

describe('registerProviderRoleSource', () => {
  it("reports the provider service's access roles to the role catalogue", async () => {
    const registerRoleSource = jest.fn();
    registerProviderRoleSource({ registerRoleSource });
    const [source] = registerRoleSource.mock.calls[0];
    const context: any = { getService: () => ({ getAccessRoles: async () => ['GOOGLE_GEMINI'] }) };
    expect(source.id).toBe('reactor.ai-provider-access');
    expect(await source.roles(context)).toEqual(['GOOGLE_GEMINI']);
    expect(await source.roles({ getService: () => undefined } as any)).toEqual([]);
  });

  it('does nothing on a server that has no role sources yet', () => {
    expect(() => registerProviderRoleSource({})).not.toThrow();
  });
});
