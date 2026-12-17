import { readFileSync } from 'fs';
import path from 'path';
import ArtifactMacros from '../index';
import { SaveArtifact, GetArtifact, PublishArtifact } from '../page.macro';
import { GetArtifactSample, GetContent, GetForm, ListArtifactComponents, SaveForm } from '../parts.macro';
import { ReactorSkills } from '../../../skills';
import { ToolResultProcessor } from '../../runtime/ToolResultProcessor';
import { searchCatalogue } from '@reactory/server-modules/reactory-core/artifacts/catalogue';
import { validateDefinition } from '@reactory/server-modules/reactory-core/artifacts/definition';
import { validateFormDefinition } from '@reactory/server-modules/reactory-core/artifacts/formDefinition';
import { ARTIFACT_SAMPLES } from '@reactory/server-modules/reactory-core/artifacts/samples';

const view = { slug: 'report', title: 'Report', status: 'draft', version: 4, url: '/artifacts/report', definition: { blocks: [] as unknown[] }, createdBy: 'someone' };

const run = async (macro: any, params: unknown, service: Record<string, unknown> = {}) => {
  const context: any = { getService: () => service, error: jest.fn() };
  return macro.component(params, { vars: {}, context } as any, context);
};

describe('artifact tools', () => {
  it('have one tool each, with the name that agents call', () => {
    ArtifactMacros.forEach((macro: any) => {
      expect(macro.tools).toHaveLength(1);
      expect(macro.tools[0].function.name).toBe(macro.alias);
      expect(macro.runat).toBe('server');
    });
  });

  it('run without asking only when they read', () => {
    const automatic = ArtifactMacros.filter((macro: any) => macro.tools[0].safeForAutoExecution).map((macro: any) => macro.name);
    expect(automatic.sort()).toEqual(['getArtifact', 'getArtifactSample', 'getContent', 'getForm', 'listArtifactComponents', 'listArtifacts']);
  });

  it('turn a failure into a result the agent can act on', async () => {
    const service = { getArtifact: jest.fn().mockRejectedValue(new Error('The database is away')) };
    expect(await run(GetArtifact, { slug: 'report' }, service)).toEqual({ success: false, error: 'The database is away' });
  });
});

describe('saveArtifact', () => {
  it('passes the version on and returns a summary without the definition', async () => {
    const service = { saveArtifact: jest.fn().mockResolvedValue({ success: true, message: 'Saved', item: view, errors: [], warnings: [] }) };
    const result = await run(SaveArtifact, { slug: 'report', title: 'Report', definition: { blocks: [] }, baseVersion: 3 }, service);
    expect(service.saveArtifact).toHaveBeenCalledWith({ slug: 'report', title: 'Report', definition: { blocks: [] } }, { baseVersion: 3, dryRun: undefined });
    expect(result.artifact).toMatchObject({ slug: 'report', version: 4 });
    expect(result.artifact).not.toHaveProperty('definition');
    expect(result.next).toContain('core.ReactoryArtifact@1.0.0');
  });

  it('reads a definition that a provider sent as text', async () => {
    const service = { saveArtifact: jest.fn().mockResolvedValue({ success: false, message: '', errors: [], warnings: [] }) };
    await run(SaveArtifact, { slug: 'report', definition: '{"blocks":[]}' }, service);
    expect(service.saveArtifact.mock.calls[0][0].definition).toEqual({ blocks: [] });
  });

  it('hands validation errors to the agent', async () => {
    const errors = [{ path: 'blocks[0].formId', message: 'is required.' }];
    const service = { saveArtifact: jest.fn().mockResolvedValue({ success: false, message: 'Not saved', errors, warnings: [] }) };
    expect(await run(SaveArtifact, { slug: 'report' }, service)).toEqual({ success: false, message: 'Not saved', errors, warnings: [] });
  });
});

describe('publishArtifact', () => {
  const publish = async (params: unknown) => {
    const service = { publishArtifact: jest.fn().mockResolvedValue({ success: true, message: '', item: view, errors: [], warnings: [] }) };
    await run(PublishArtifact, params, service);
    return service.publishArtifact.mock.calls[0];
  };

  it('leaves the route alone, sets it, or removes it', async () => {
    expect(await publish({ slug: 'report' })).toEqual(['report', undefined]);
    expect(await publish({ slug: 'report', route: { path: '/report' } })).toEqual(['report', { path: '/report' }]);
    expect(await publish({ slug: 'report', removeRoute: true })).toEqual(['report', null]);
  });
});

describe('the parts of a page', () => {
  it('lists names first and gives props on request', async () => {
    const service = { listComponents: searchCatalogue };
    const list = await run(ListArtifactComponents, { search: 'chart' }, service);
    expect(list.entries.length).toBeGreaterThan(3);
    expect(list.entries[0]).not.toHaveProperty('props');
    const one = await run(ListArtifactComponents, { fqn: 'core.BarChart' }, service);
    expect(one.entries[0].props.length).toBeGreaterThan(0);
    expect((await run(ListArtifactComponents, { search: 'hologram' }, service)).success).toBe(false);
  });

  it('lists samples and returns one in full', async () => {
    const service = { listSamples: () => ARTIFACT_SAMPLES };
    expect((await run(GetArtifactSample, {}, service)).samples[0]).not.toHaveProperty('artifact');
    expect(JSON.parse((await run(GetArtifactSample, { name: 'feedback' }, service)).content).forms).toHaveLength(1);
    expect((await run(GetArtifactSample, { name: 'nope' }, service)).error).toContain('feedback');
  });

  it('never sends the author of content to the model', async () => {
    // Content that comes from a file carries the whole user record of its author.
    const service = { getContentBySlug: jest.fn().mockResolvedValue({ slug: 'a', content: 'text', createdBy: { password: 'hash' }, updatedBy: { password: 'hash' } }) };
    const result = await run(GetContent, { slug: 'a' }, service);
    expect(result.content.content).toBe('text');
    expect(JSON.stringify(result)).not.toContain('hash');
  });

  it('brings definitions to the agent complete', async () => {
    // Every tool result goes through this step, which cuts off deep objects and
    // removes values by name. What the agent reads is what it later saves.
    const received = async (macro: any, params: unknown, service: Record<string, unknown>) =>
      JSON.parse(ToolResultProcessor.redactSensitive(await run(macro, params, service)).content);

    for (const sample of ARTIFACT_SAMPLES) {
      const { content, forms, artifact } = sample;
      expect(await received(GetArtifactSample, { name: sample.name }, { listSamples: () => ARTIFACT_SAMPLES })).toEqual({ content, forms, artifact });
      const getArtifact = async () => ({ ...view, definition: artifact.definition });
      expect(await received(GetArtifact, { slug: 'x' }, { getArtifact })).toEqual(artifact.definition);
    }
    const form = { id: 'a.Login@1.0.0', schema: { type: 'object', properties: { password: { type: 'string', title: 'Password' } } } };
    expect(await received(GetForm, { id: form.id }, { get: async () => form })).toEqual(form);
  });

  it('returns the id of a saved form', async () => {
    const service = { saveForm: jest.fn().mockResolvedValue({ success: true, message: '', item: { id: 'a.B@1.0.0' }, errors: [], warnings: [] }) };
    expect(await run(SaveForm, { form: '{"name":"B"}', overwrite: true }, service)).toMatchObject({ formId: 'a.B@1.0.0' });
    expect(service.saveForm).toHaveBeenCalledWith({ name: 'B' }, true);
  });
});

describe('the skills', () => {
  const skills = ReactorSkills.filter((skill) => ['buildingArtifacts', 'buildingForms'].includes(skill.name));
  const read = (file: string) => readFileSync(file, 'utf8');
  const examples = skills.flatMap((skill) =>
    (read(skill.filePath).match(/```json\n[\s\S]*?```/g) || []).map((block, index) => [
      `${path.basename(skill.filePath)} example ${index + 1}`,
      JSON.parse(block.replace(/^```json\n|```$/g, '')),
    ] as const));

  it('are both registered and hold examples', () => {
    expect(skills).toHaveLength(2);
    expect(examples.length).toBeGreaterThan(10);
  });

  // An example that the validator refuses would teach agents to fail.
  it.each(examples)('%s is accepted', (_name, example: any) => {
    const result = example.blocks ? validateDefinition(example) : validateFormDefinition(example);
    expect(result).toEqual({ valid: true, errors: [], warnings: [] });
  });

  it('name only tools that exist', () => {
    const names = ArtifactMacros.map((macro: any) => macro.name);
    const mentioned = skills.flatMap((skill) => read(skill.filePath).match(/\b(?:save|get|list|publish|unpublish|delete)(?:Artifact\w*|Content|Form)\b/g) || []);
    expect([...new Set(mentioned)].filter((name) => !names.includes(name))).toEqual([]);
  });

  it('name only components that the catalogue has', () => {
    const text = skills.map((skill) => read(skill.filePath)).join('\n');
    const mentioned = [...new Set(text.match(/\b(?:core|reactor)\.[A-Z]\w+/g) || [])];
    // The page itself, and a component used to show widgetMap.
    const other = ['core.ReactoryArtifact', 'core.ChipArray'];
    expect(mentioned.filter((fqn) => !other.includes(fqn) && searchCatalogue({ fqn }).length === 0)).toEqual([]);
  });
});
