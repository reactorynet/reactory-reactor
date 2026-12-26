/** Production JSON Schema rendered by the client's installed RJSF, without network.
 * Run: REACTORY_CLIENT_ROOT=/path/to/client REACTORY_SERVER_ROOT=/path/to/server node test/thinking/editor-render.cjs
 * This is schema rendering evidence, not a browser/MUI-layout or accessibility audit.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const client = createRequire(path.join(process.env.REACTORY_CLIENT_ROOT, 'package.json'));
const server = createRequire(path.join(process.env.REACTORY_SERVER_ROOT, 'package.json'));
const ts = server('typescript');
const React = client('react');
const { renderToStaticMarkup } = client('react-dom/server');
const Form = client('@rjsf/core').default;
const validator = client('@rjsf/validator-ajv8').default;
const source = fs.readFileSync(path.resolve(__dirname, '../../forms/aiModels/edit/schema.ts'), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const exportsObject = {};
new Function('exports', 'require', js)(exportsObject, server);
for (const schema of [exportsObject.AiModelCreateSchema, exportsObject.AiModelEditSchema]) {
  for (const control of ['levels', 'budget', 'none', 'toggle']) {
    const html = renderToStaticMarkup(React.createElement(Form, { schema, validator,
      formData: { providerId: 'test', modelKey: 'model', name: 'Test model', thinking: { supported: true, control } },
    }));
    assert.equal(html.includes('Allowed effort levels'), control === 'levels');
    assert.equal(html.includes('Default effort'), control === 'levels');
    assert.equal(html.includes('Minimum thinking tokens'), control === 'budget');
    assert.equal(html.includes('Maximum thinking tokens'), control === 'budget');
    assert.equal(html.includes('Default thinking tokens'), control === 'budget');
  }
}
console.log('Create/edit production schemas: 8 control-state render cases passed (40 visibility assertions).');
