import Reactory from '@reactorynet/reactory-core';
import { CONTENT_SERVICE_ID } from '@reactory/server-modules/reactory-core/types/Content';
import type { IReactoryContentService } from '@reactory/server-modules/reactory-core/types/Content';
import type { ArtifactCatalogueKind } from '@reactory/server-modules/reactory-core/artifacts/catalogue';
import type { ArtifactFormInput } from '@reactory/server-modules/reactory-core/artifacts/formDefinition';
import { asObject, defineArtifactTool, FORM_ROLES, READ_ROLES, verbatim } from './shared';

const FORM_SERVICE_ID = 'core.ReactoryFormService@1.0.0';

/** The parts of a content record an agent needs. The record also holds its author. */
const contentView = (content: any) => ({
  slug: content.slug,
  title: content.title,
  description: content.description,
  format: content.format,
  content: content.content,
  topics: content.topics,
  published: content.published,
  updatedAt: content.updatedAt,
});

export const ListArtifactComponents = defineArtifactTool<{
  kind?: ArtifactCatalogueKind;
  search?: string;
  fqn?: string;
}>({
  name: 'listArtifactComponents',
  icon: 'widgets',
  roles: READ_ROLES,
  readOnly: true,
  description: 'Looks up what a page can be built from: components for component blocks, and widgets and layouts for forms. Without "fqn" it lists names and descriptions. With "fqn" it returns every prop and a working example, so call it with "fqn" before you use an entry for the first time.',
  parameters: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: ['component', 'widget', 'field'],
        description: 'component: for a component block. widget: for "ui:widget" in a form. field: layouts for "ui:field" in a form.',
      },
      search: { type: 'string', description: 'Words to look for, such as "chart" or "dropdown".' },
      fqn: { type: 'string', description: 'The exact name of one entry, such as "core.BarChart" or "SelectWidget".' },
    },
    required: [],
  },
  run: ({ kind, search, fqn }, { service }) => {
    const entries = service.listComponents({ kind, search, fqn });
    if (entries.length === 0) {
      return {
        success: false,
        error: 'Nothing in the catalogue matches. Try another word, or list a whole kind.',
      };
    }
    return {
      success: true,
      count: entries.length,
      entries: fqn
        ? entries
        : entries.map((entry) => ({ kind: entry.kind, fqn: entry.fqn, title: entry.title, description: entry.description })),
    };
  },
});

export const GetArtifactSample = defineArtifactTool<{ name?: string }>({
  name: 'getArtifactSample',
  icon: 'school',
  roles: READ_ROLES,
  readOnly: true,
  description: 'Returns a complete working page to copy from, as JSON text in "content": { content, forms, artifact }. Without a name it lists the samples and what each one shows.',
  parameters: {
    type: 'object',
    properties: { name: { type: 'string', description: 'The name of a sample.' } },
    required: [],
  },
  run: ({ name }, { service }) => {
    const samples = service.listSamples();
    if (!name) {
      return { success: true, samples: samples.map(({ name: sample, title, shows }) => ({ name: sample, title, shows })) };
    }
    const sample = samples.find((candidate) => candidate.name === name);
    return sample
      ? { success: true, name, ...verbatim({ content: sample.content, forms: sample.forms, artifact: sample.artifact }) }
      : { success: false, error: `There is no sample named "${name}". Choose from ${samples.map((item) => item.name).join(', ')}.` };
  },
});

export const GetContent = defineArtifactTool<{ slug: string }>({
  name: 'getContent',
  icon: 'article',
  roles: READ_ROLES,
  readOnly: true,
  description: 'Reads one managed content item by its slug.',
  parameters: {
    type: 'object',
    properties: { slug: { type: 'string', description: 'The slug of the content.' } },
    required: ['slug'],
  },
  run: async ({ slug }, { context }) => {
    const content = await context.getService<IReactoryContentService>(CONTENT_SERVICE_ID).getContentBySlug(slug, { raw: true });
    return content
      ? { success: true, content: contentView(content) }
      : { success: false, error: `No content exists with the slug "${slug}".` };
  },
});

export const SaveContent = defineArtifactTool<{
  slug: string;
  title: string;
  content: string;
  description?: string;
  format?: 'markdown' | 'html' | 'text';
  topics?: string[];
  overwrite?: boolean;
}>({
  name: 'saveContent',
  icon: 'edit_note',
  roles: READ_ROLES,
  description: 'Saves managed content: text that people can later edit on the page itself, translate, and reuse on several pages. It shows at once on every page that refers to its slug. For a short text that belongs to one page, put it in a content block instead.',
  parameters: {
    type: 'object',
    properties: {
      slug: { type: 'string', description: 'Lower case letters and digits separated by "-", such as "travel-policy".' },
      title: { type: 'string', description: 'The title, for people who manage content. A page does not show it.' },
      content: { type: 'string', description: 'The text. Templates are not filled in here.' },
      description: { type: 'string', description: 'One line about the content.' },
      format: { type: 'string', enum: ['markdown', 'html', 'text'], description: 'Default markdown.' },
      topics: { type: 'array', items: { type: 'string' }, description: 'Labels for finding the content.' },
      overwrite: { type: 'boolean', description: 'Set true to replace content that already has this slug. Read it first.' },
    },
    required: ['slug', 'title', 'content'],
  },
  run: async ({ overwrite, ...input }, { service }) => {
    const { item, ...outcome } = await service.saveContent(input as any, overwrite === true);
    return { ...outcome, ...(item ? { slug: item.slug } : {}) };
  },
});

export const GetForm = defineArtifactTool<{ id: string }>({
  name: 'getForm',
  icon: 'dynamic_form',
  roles: FORM_ROLES,
  readOnly: true,
  description: 'Reads the definition of one form by its id. The definition is JSON text in "content".',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string', description: 'The id, such as "acme.Feedback@1.0.0".' } },
    required: ['id'],
  },
  run: async ({ id }, { context }) => {
    const form: any = await context.getService<Reactory.Service.IReactoryFormService>(FORM_SERVICE_ID).get(id);
    if (!form) return { success: false, error: `No form exists with the id "${id}".` };
    return { success: true, id, ...verbatim(form) };
  },
});

export const SaveForm = defineArtifactTool<{ form: ArtifactFormInput | string; overwrite?: boolean }>({
  name: 'saveForm',
  icon: 'post_add',
  roles: FORM_ROLES,
  description: 'Saves a form so that a form block can show it. The form is checked first, and the result lists every problem. Read the skill reactory.buildingForms@1.0.0 before you write one.',
  parameters: {
    type: 'object',
    properties: {
      form: {
        type: 'object',
        description: 'The definition: { nameSpace, name, version, title, description, roles, schema, uiSchema, graphql, submission }. Use a nameSpace of your own, such as "artifacts". The id becomes "nameSpace.name@version".',
      },
      overwrite: { type: 'boolean', description: 'Set true to replace a form that already has this id. Read it first.' },
    },
    required: ['form'],
  },
  run: async ({ form, overwrite }, { service }) => {
    const { item, ...outcome } = await service.saveForm(asObject<ArtifactFormInput>(form), overwrite === true);
    return { ...outcome, ...(item ? { formId: item.id } : {}) };
  },
});

export default [ListArtifactComponents, GetArtifactSample, GetContent, SaveContent, GetForm, SaveForm];
