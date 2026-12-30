import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// The widgets register themselves on `window` when a browser loads them.
(globalThis as any).window = (globalThis as any).window ?? {};
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { withoutEmpty } = require('../aiModels/widgets/reactor.AiModelsToolbar');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const LimitsPanel = require('../aiModels/widgets/reactor.AiModelLimitsPanel').default;

test('the editor gets thinking settings without the nulls GraphQL returns for unset fields', () => {
  expect(withoutEmpty({ __typename: 'ReactorModelThinkingSupport', supported: false, defaultBudget: 0, levels: null, effort: 'high' }))
    .toEqual({ supported: false, defaultBudget: 0, effort: 'high' });
  expect(withoutEmpty(null)).toEqual({});
  expect(withoutEmpty(undefined)).toEqual({});
});

describe('limits panel', () => {
  const box = ({ children }: any) => React.createElement('div', null, children);
  const reactory = { getComponents: () => ({ React, Material: { MaterialCore: { Box: box, Typography: box, Divider: () => null } } }) };
  const render = (thinking: any) => renderToStaticMarkup(React.createElement(LimitsPanel, { reactory, model: { id: 'm', thinking } }));
  const field = (label: string, value: string) => `<div>${label}</div><div>${value}</div>`;

  test('shows an explicit No, and the default budget', () => {
    const html = render({ supported: true, control: 'budget', budgetMin: 1024, budgetMax: 15000, defaultEnabled: false, canDisable: true, defaultBudget: 10000 });
    expect(html).toContain(field('Thinking on by default', 'No'));
    expect(html).toContain(field('Can turn thinking off', 'Yes'));
    expect(html).toContain(field('Default thinking tokens', '10000'));
  });
  test('shows unset values as unset, not as No', () => {
    const html = render({ supported: null, defaultEnabled: null, canDisable: null });
    expect(html).toContain(field('Thinking on by default', '-'));
    expect(html).toContain(field('Can turn thinking off', '-'));
  });
});
