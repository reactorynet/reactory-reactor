import type {
  ArtifactDefinition,
  ArtifactRouteInput,
  ReactoryArtifactView,
} from '@reactory/server-modules/reactory-core/types/Artifact';
import { asObject, defineArtifactTool, PUBLISH_ROLES, READ_ROLES, verbatim } from './shared';

/** What an agent needs to know about an artifact, without its definition. */
const summaryOf = (artifact: ReactoryArtifactView) => ({
  slug: artifact.slug,
  title: artifact.title,
  description: artifact.description,
  status: artifact.status,
  version: artifact.version,
  publishedVersion: artifact.publishedVersion,
  hasUnpublishedChanges: artifact.hasUnpublishedChanges,
  roles: artifact.roles,
  tags: artifact.tags,
  url: artifact.url,
  canPublish: artifact.canPublish,
});

/** How to show a draft next to the conversation. */
const previewHint = (slug: string) =>
  `To show it next to this chat, call the "component" tool with fqn "core.ReactoryArtifact@1.0.0" and props { "slug": "${slug}", "preview": true }.`;

export const SaveArtifact = defineArtifactTool<{
  slug: string;
  title?: string;
  description?: string;
  icon?: string;
  tags?: string[];
  roles?: string[];
  definition?: ArtifactDefinition | string;
  baseVersion?: number;
  dryRun?: boolean;
}>({
  name: 'saveArtifact',
  icon: 'web',
  roles: READ_ROLES,
  description: 'Creates a page, or changes the draft of one. Nothing becomes visible to readers until publishArtifact. The definition is checked first, and the result lists every problem with its place. Read the skill reactory.buildingArtifacts@1.0.0 before you write one.',
  parameters: {
    type: 'object',
    properties: {
      slug: { type: 'string', description: 'The name of the page in its address: lower case letters and digits separated by "-".' },
      title: { type: 'string', description: 'The heading of the page. Required for a new page.' },
      description: { type: 'string', description: 'One line under the heading.' },
      icon: { type: 'string', description: 'A Material icon name, such as "query_stats".' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Labels for finding the page.' },
      roles: { type: 'array', items: { type: 'string' }, description: 'Who may read the page. Empty: every signed-in user. Include "ANON" to let people read it without signing in.' },
      definition: {
        type: 'object',
        description: 'The page: { maxWidth, spacing, hideHeader, data, dataSources, blocks }. A change replaces the whole definition, so send all of it.',
      },
      baseVersion: { type: 'number', description: 'Required for a change: the version you read with getArtifact.' },
      dryRun: { type: 'boolean', description: 'Set true to check the page without saving it.' },
    },
    required: ['slug'],
  },
  run: async ({ baseVersion, dryRun, ...input }, { service, state }) => {
    const { item, ...outcome } = await service.saveArtifact(
      { ...input, definition: asObject<ArtifactDefinition>(input.definition) },
      { baseVersion, dryRun },
    );
    if (!item) return outcome;
    if (state.vars) state.vars.lastArtifact = { slug: item.slug, version: item.version };
    return { ...outcome, artifact: summaryOf(item), next: previewHint(item.slug) };
  },
});

export const GetArtifact = defineArtifactTool<{ slug: string; published?: boolean }>({
  name: 'getArtifact',
  icon: 'web',
  roles: READ_ROLES,
  readOnly: true,
  description: 'Reads a page. Its definition is JSON text in "content". Returns the draft when you may edit the page. Call it before you change a page.',
  parameters: {
    type: 'object',
    properties: {
      slug: { type: 'string', description: 'The slug of the page.' },
      published: { type: 'boolean', description: 'Set true to read what readers see instead of the draft.' },
    },
    required: ['slug'],
  },
  run: async ({ slug, published }, { service }) => {
    const artifact = await service.getArtifact(slug, published !== true);
    return artifact
      ? { success: true, artifact: summaryOf(artifact), ...verbatim(artifact.definition) }
      : { success: false, error: `There is no page "${slug}" that you may read.` };
  },
});

export const ListArtifacts = defineArtifactTool<{ search?: string; status?: 'draft' | 'published'; page?: number }>({
  name: 'listArtifacts',
  icon: 'list_alt',
  roles: READ_ROLES,
  readOnly: true,
  description: 'Lists the pages that you may read, the most recently changed first.',
  parameters: {
    type: 'object',
    properties: {
      search: { type: 'string', description: 'Part of a title, slug, description or tag.' },
      status: { type: 'string', enum: ['draft', 'published'] },
      page: { type: 'number', description: 'Default 1. A page holds 25.' },
    },
    required: [],
  },
  run: async ({ search, status, page }, { service }) => {
    const result = await service.listArtifacts({ search, status, paging: { page } });
    return { success: true, paging: result.paging, artifacts: result.artifacts.map(summaryOf) };
  },
});

export const PublishArtifact = defineArtifactTool<{
  slug: string;
  route?: ArtifactRouteInput | string;
  removeRoute?: boolean;
}>({
  name: 'publishArtifact',
  icon: 'publish',
  roles: PUBLISH_ROLES,
  description: 'Shows the current draft of a page to its readers, at /artifacts/<slug> or at a route of its own. Ask the person before you publish, unless they already asked for it.',
  parameters: {
    type: 'object',
    properties: {
      slug: { type: 'string', description: 'The slug of the page.' },
      route: {
        type: 'object',
        description: 'Gives the page an address of its own. Needs ADMIN. Leave it out to keep the address as it is.',
        properties: {
          path: { type: 'string', description: 'A path that is not in use, such as "/reports/sales" or "/customers/:id". A part with ":" is available as ${params.id}.' },
          title: { type: 'string', description: 'Default: the title of the page.' },
        },
        required: ['path'],
      },
      removeRoute: { type: 'boolean', description: 'Set true to go back to /artifacts/<slug>. Needs ADMIN.' },
    },
    required: ['slug'],
  },
  run: async ({ slug, route, removeRoute }, { service }) => {
    const { item, ...outcome } = await service.publishArtifact(
      slug,
      removeRoute === true ? null : asObject<ArtifactRouteInput>(route),
    );
    if (!item) return outcome;
    return {
      ...outcome,
      artifact: summaryOf(item),
      ...(item.route
        ? { note: 'The application picks up a new route when it next refreshes its status. Reloading the page is the quickest way. Other server processes can take up to five minutes.' }
        : {}),
    };
  },
});

export const UnpublishArtifact = defineArtifactTool<{ slug: string }>({
  name: 'unpublishArtifact',
  icon: 'unpublished',
  roles: PUBLISH_ROLES,
  description: 'Hides a page from its readers and removes its route. The draft stays.',
  parameters: {
    type: 'object',
    properties: { slug: { type: 'string', description: 'The slug of the page.' } },
    required: ['slug'],
  },
  run: async ({ slug }, { service }) => {
    const { item, ...outcome } = await service.unpublishArtifact(slug);
    return { ...outcome, ...(item ? { artifact: summaryOf(item) } : {}) };
  },
});

export const DeleteArtifact = defineArtifactTool<{ slug: string }>({
  name: 'deleteArtifact',
  icon: 'delete',
  roles: READ_ROLES,
  description: 'Deletes a page for good. The content and forms it shows are kept. Ask the person first.',
  parameters: {
    type: 'object',
    properties: { slug: { type: 'string', description: 'The slug of the page.' } },
    required: ['slug'],
  },
  run: async ({ slug }, { service }) => {
    const { item: _item, ...outcome } = await service.deleteArtifact(slug);
    return outcome;
  },
});

export default [SaveArtifact, GetArtifact, ListArtifacts, PublishArtifact, UnpublishArtifact, DeleteArtifact];
