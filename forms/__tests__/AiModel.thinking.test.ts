import { AiModelCreateSchema, AiModelEditSchema } from '../aiModels/edit/schema';
import { validateThinkingSupport } from '../../services/reactor/thinking';
import fs from 'fs';
import path from 'path';
import { parse } from 'graphql';
test.each([AiModelCreateSchema, AiModelEditSchema])('model editor separates range from defaults', (schema: any) => {
  const thinking = schema.properties.thinking;
  expect(thinking.properties.supported.default).toBeUndefined();
  const variants = thinking.dependencies.control.oneOf;
  expect(variants[1].properties.levels.uniqueItems).toBe(true);
  expect(variants[1].properties.effort.enum).toBeUndefined();
  expect(variants[2].required).toEqual(['budgetMin', 'budgetMax']);
});
test('level and budget definitions are round-trip JSON compatible', () => {
  for (const value of [ { supported: true, control: 'levels', levels: ['low', 'high'], effort: 'low' }, { supported: true, control: 'budget', budgetMin: 1024, budgetMax: 8192, defaultBudget: 4096 } ]) {
    const restored = JSON.parse(JSON.stringify(value)); expect(restored).toEqual(value); expect(() => validateThinkingSupport(restored)).not.toThrow();
  }
});
test('extended GraphQL schema parses with typed preference API', () => {
  const text = fs.readFileSync(path.resolve(__dirname, '../../graphql/schema/ReactorProviders.graphql'), 'utf8');
  expect(() => parse(text)).not.toThrow(); expect(text).toContain('preference: ReactorThinkingPreferenceInput!');
});
