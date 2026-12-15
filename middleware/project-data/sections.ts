/** The sections of a report as REST names them, and how a request body becomes one. */
import { PAYLOAD_KEYS, type RecordKind } from '../../services/projectRecords/normalize';

const kebab = (key: string): string => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** `pull-requests` in the path is `pullRequests` in a report. */
export const KIND_OF_SECTION = new Map<string, RecordKind>(
  Object.entries(PAYLOAD_KEYS).map(([kind, key]) => [kebab(key), kind as RecordKind]),
);
/** Sections that describe the project now rather than list records. */
const OTHER_SECTIONS = new Map([
  ['environments', 'environments'],
  ['security', 'security'],
  ['deployment-config', 'deploymentConfig'],
  ['team', 'team'],
]);

export class NotFound extends Error {}

/** One report section from a request body: an item, a list, or `{ source, items }`. */
export function sectionReport(section: string, body: any, querySource?: unknown): Record<string, any> {
  const kind = KIND_OF_SECTION.get(section);
  const key = kind ? PAYLOAD_KEYS[kind] : OTHER_SECTIONS.get(section);
  if (!key) throw new NotFound(`There is no section named ${section}`);
  const wrapped = body && !Array.isArray(body) && Array.isArray(body.items);
  const source = querySource ?? (Array.isArray(body) ? undefined : body?.source);
  const content = wrapped ? body.items : body;
  const isList = Boolean(kind) || key === 'environments';
  return { source, [key]: isList && !Array.isArray(content) ? [content] : content };
}
