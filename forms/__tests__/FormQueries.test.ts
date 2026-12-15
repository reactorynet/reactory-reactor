import fs from 'fs';
import path from 'path';
import { buildASTSchema, parse, validate, type DocumentNode, type GraphQLSchema } from 'graphql';
import { mergeTypeDefs } from '@graphql-tools/merge';
import Forms from '../index';

/**
 * Every GraphQL document in a form has to fit the schema. One that does not is
 * refused whole with a 400, so a single unknown field leaves a panel empty.
 *
 * The schema is put together from the module SDL files the server has, which is
 * what it serves.
 */
const MODULES = path.resolve(__dirname, '../../..');

const sdlFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === '__tests__') return [];
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sdlFiles(file);
    return entry.name.endsWith('.graphql') ? [file] : [];
  });

const buildSchema = (): GraphQLSchema => {
  const roots = ['reactory-core', 'reactory-reactor'].map((name) => path.join(MODULES, name));
  // A worktree of this module has another folder name; use this copy's files.
  roots[1] = path.resolve(__dirname, '../..');
  const documents = roots.flatMap(sdlFiles).map((file) => parse(fs.readFileSync(file, 'utf8')));
  return buildASTSchema(mergeTypeDefs(documents as DocumentNode[]) as DocumentNode, { assumeValid: true, assumeValidSDL: true });
};

const documentsOf = (form: any): Array<[string, string]> => {
  const found: Array<[string, string]> = [];
  const seen = new Set<any>();
  const walk = (value: any, at: string) => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (typeof value.text === 'string' && /^\s*(query|mutation)\b/.test(value.text)) found.push([at, value.text]);
    for (const [key, child] of Object.entries(value)) walk(child, `${at}.${key}`);
  };
  walk(form.graphql, `${form.name}.graphql`);
  walk(form.uiSchema, `${form.name}.uiSchema`);
  return found;
};

describe('form GraphQL documents', () => {
  const schema = buildSchema();
  const documents = (Forms as any[]).flatMap(documentsOf);

  it('finds the documents it checks', () => {
    expect(documents.length).toBeGreaterThan(15);
  });

  it.each(documents)('%s fits the schema', (_at, text) => {
    expect(validate(schema, parse(text)).map((error) => error.message)).toEqual([]);
  });
});
