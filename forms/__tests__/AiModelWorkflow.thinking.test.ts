import { buildASTSchema, graphql, Kind, parse, type DefinitionNode } from 'graphql';
import fs from 'fs';
import path from 'path';
import AiModelWorkflow, { AI_MODEL_CHANGED_EVENT } from '../aiModels/widgets/reactor.AiModelWorkflow';
import { validateThinkingSupport } from '../../services/reactor/thinking';

/** Execute the actual workflow-generated mutations against production GraphQL types.
 * Repository storage here is in-memory, NOT proof of PostgreSQL/Mongo persistence.
 * This proves input coercion, returned metadata, event payloads and re-edit round trips.
 */
const definitions = parse(fs.readFileSync(path.join(__dirname, '../../graphql/schema/ReactorProviders.graphql'), 'utf8')).definitions;
function schema() {
  const selected = new Map<string, DefinitionNode>();
  const collect = (name: string) => {
    if (selected.has(name)) return;
    const definition = definitions.find(d => 'name' in d && d.name?.value === name && !d.kind.endsWith('Extension'));
    if (!definition) return;
    selected.set(name, definition);
    const scan = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (node.kind === Kind.NAMED_TYPE) collect(node.name.value);
      for (const [key, value] of Object.entries(node)) if (key !== 'loc') {
        if (Array.isArray(value)) value.forEach(scan); else if (value && typeof value === 'object') scan(value);
      }
    };
    scan(definition);
  };
  ['ReactorModelDefinition', 'ReactorCreateAiModelInput', 'ReactorUpdateAiModelInput'].forEach(collect);
  return buildASTSchema({ kind: Kind.DOCUMENT, definitions: [...selected.values(), ...parse(`
    type Query { model(providerId: String!, id: String!): ReactorModelDefinition }
    type Mutation {
      ReactorCreateAiModel(input: ReactorCreateAiModelInput!): ReactorModelDefinition
      ReactorUpdateAiModel(id: String!, input: ReactorUpdateAiModelInput!, providerId: String): ReactorModelDefinition
    }
  `).definitions] });
}
const level = { supported: true, control: 'levels', levels: ['low', 'high'], effort: 'high', canDisable: false, defaultEnabled: true };
const budget = { supported: true, control: 'budget', mode: 'budget', budgetMin: 1024, budgetMax: 8192, budgetStep: 1024, defaultBudget: 4096, supportsAutoBudget: false };
function fixture() {
  const records = new Map<string, any>();
  const executable = schema();
  const rootValue = {
    model: ({ providerId, id }: any) => records.get(`${providerId}/${id}`),
    ReactorCreateAiModel: ({ input }: any) => {
      validateThinkingSupport(input.thinking);
      const saved = { ...input, id: input.modelKey, capabilities: input.capabilities ?? [] };
      records.set(`${input.providerId}/${input.modelKey}`, saved);
      return saved;
    },
    ReactorUpdateAiModel: ({ id, input, providerId }: any) => {
      validateThinkingSupport(input.thinking);
      const key = `${providerId}/${id}`;
      if (!records.has(key)) throw new Error('Model unavailable');
      const saved = { ...records.get(key), ...input };
      records.set(key, saved);
      return saved;
    },
  };
  const reactory: any = {
    graphqlMutation: jest.fn(async (source: string, variableValues: any) => graphql({ schema: executable, source, variableValues, rootValue })),
    createNotification: jest.fn(), emit: jest.fn(), log: jest.fn(),
  };
  const reload = async (providerId = 'p', id = 'm') => graphql({ schema: executable, rootValue, variableValues: { providerId, id }, source: `query Reload($providerId:String!,$id:String!) { model(providerId:$providerId,id:$id) { id providerId name capabilities thinking { supported control levels effort canDisable defaultEnabled budgetMin budgetMax budgetStep defaultBudget supportsAutoBudget mode } } }` });
  return { api: AiModelWorkflow({ reactory }), reactory, records, reload };
}

describe('AI model workflow thinking GraphQL round trip', () => {
  test('create/update/reload return full thinking metadata and emit authoritative saved data', async () => {
    const { api, reactory, reload } = fixture();
    const created = await api.saveModel({ mode: 'create', values: { providerId: 'p', modelKey: 'm', name: 'Example', thinking: level } });
    expect(created.thinking).toMatchObject(level);
    expect(reactory.emit).toHaveBeenLastCalledWith(AI_MODEL_CHANGED_EVENT, expect.objectContaining({ action: 'created', model: created }));
    const edited = await api.saveModel({ mode: 'edit', model: created, values: { ...created, thinking: { ...budget, __typename: 'ReactorModelThinkingSupport' } } });
    expect(edited.thinking).toMatchObject(budget);
    expect(edited.thinking.levels).toBeNull();
    expect(reactory.emit).toHaveBeenLastCalledWith(AI_MODEL_CHANGED_EVENT, expect.objectContaining({ action: 'updated', model: edited }));
    const read = await reload();
    expect(read.errors).toBeUndefined();
    expect((read.data as any).model.thinking).toMatchObject(budget);
    const reopened = await api.saveModel({ mode: 'edit', model: edited, values: { ...edited, thinking: { ...edited.thinking, defaultBudget: 2048 } } });
    expect(reopened.thinking.defaultBudget).toBe(2048);
  });
  test('exact provider/model identity isolates edits to duplicate model IDs', async () => {
    const { api, reload } = fixture();
    const first = await api.saveModel({ mode: 'create', values: { providerId: 'p', modelKey: 'm', name: 'A', thinking: level } });
    await api.saveModel({ mode: 'create', values: { providerId: 'other', modelKey: 'm', name: 'B', thinking: budget } });
    await api.saveModel({ mode: 'edit', model: first, values: { ...first, thinking: { ...level, effort: 'low' } } });
    expect(((await reload()).data as any).model.thinking.effort).toBe('low');
    expect(((await reload('other')).data as any).model.thinking).toMatchObject(budget);
  });
  test('explicit null clears metadata; false is preserved; omitted metadata is unchanged', async () => {
    const { api, reload } = fixture();
    const created = await api.saveModel({ mode: 'create', values: { providerId: 'p', modelKey: 'm', name: 'A', thinking: { supported: false, control: 'none', defaultEnabled: false } } });
    expect(created.thinking.supported).toBe(false);
    await api.saveModel({ mode: 'edit', model: created, values: { name: 'Renamed' } });
    expect(((await reload()).data as any).model.thinking.supported).toBe(false);
    const cleared = await api.saveModel({ mode: 'edit', model: created, values: { name: 'Renamed', thinking: null } });
    expect(cleared.thinking).toBeNull();
    expect(((await reload()).data as any).model.thinking).toBeNull();
  });
  test('server validation failure leaves editor open without a false success/change event', async () => {
    const { api, reactory, records } = fixture();
    const result = await api.saveModel({ mode: 'create', values: { providerId: 'p', modelKey: 'm', name: 'A', thinking: { ...level, effort: 'invalid' } } });
    expect(result).toBeNull();
    expect(records.size).toBe(0);
    expect(reactory.emit).not.toHaveBeenCalled();
    expect(reactory.createNotification).toHaveBeenLastCalledWith(expect.stringMatching(/allowed level/), { type: 'error' });
  });
  test('transport failure does not emit success and retains retryable return', async () => {
    const { api, reactory } = fixture();
    reactory.graphqlMutation.mockRejectedValue(new Error('transport unavailable'));
    expect(await api.saveModel({ mode: 'create', values: { providerId: 'p', modelKey: 'm', name: 'A', thinking: level } })).toBeNull();
    expect(reactory.emit).not.toHaveBeenCalled();
    expect(reactory.createNotification).toHaveBeenLastCalledWith('Error creating model', { type: 'error' });
  });
  test('changing the control drops the fields the form now hides', async () => {
    const { api, records } = fixture();
    const created = await api.saveModel({ mode: 'create', values: { providerId: 'p', modelKey: 'm', name: 'A', thinking: level } });
    await api.saveModel({ mode: 'edit', model: created, values: { ...created, thinking: { ...created.thinking, ...budget } } });
    expect({ ...records.get('p/m').thinking }).toEqual({ ...budget, canDisable: false, defaultEnabled: true });
  });
  test('shows why the server refused the change when Apollo rejects', async () => {
    const { api, reactory } = fixture();
    reactory.graphqlMutation.mockRejectedValue(Object.assign(new Error('x'), { graphQLErrors: [{ message: 'Thinking configuration: default effort is not an allowed level' }] }));
    expect(await api.saveModel({ mode: 'edit', model: { id: 'm', providerId: 'p' }, values: { name: 'A', thinking: level } })).toBeNull();
    expect(reactory.createNotification).toHaveBeenLastCalledWith(expect.stringMatching(/not an allowed level/), { type: 'error' });
  });
});
