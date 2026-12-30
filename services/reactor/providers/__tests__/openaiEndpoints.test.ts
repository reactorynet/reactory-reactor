import { isBedrockGptModel, isGptReasoningModel, thinkingTypeFor, usesResponsesApi } from '../openaiEndpoints';

const OPENAI = 'https://api.openai.com/v1';
const AZURE = 'https://res.openai.azure.com';

test.each([
  ['gpt-5.4', true], ['gpt-5.4-mini', true], ['gpt-5.5-2026-04-23', true], ['gpt-6-luna', true], ['gpt-6.1-sol', true],
  ['global.openai.gpt-5.6-sol', true], ['gpt-5.3-codex', false], ['gpt-5', false], ['gpt-4o', false], ['gpt-4.1', false],
  ['openai.gpt-oss-120b-1:0', false], ['o3-mini', false], ['', false], [undefined, false],
])('%s: GPT-5.4 or later is %s', (id, expected) => expect(isGptReasoningModel(id as string)).toBe(expected));

test('GPT on Bedrock is recognised by its vendor prefix', () => {
  expect(isBedrockGptModel('global.openai.gpt-6-luna')).toBe(true);
  expect(isBedrockGptModel('openai.gpt-5.4')).toBe(true);
  expect(isBedrockGptModel('openai.gpt-oss-120b-1:0')).toBe(false);
  expect(isBedrockGptModel('eu.anthropic.claude-opus-5-5')).toBe(false);
});

test.each([
  ['openai', OPENAI, true],
  ['openai', 'https://eu.api.openai.com/v1', true],
  ['my-openai', OPENAI, true],
  ['azure-openai', `${AZURE}/openai/v1`, true],
  ['azure-openai', `${AZURE}/openai/v1/`, true],
  ['azure-openai', 'https://ai.example.com/openai/v1', true],
  ['my-azure', 'https://res.services.ai.azure.com/openai/v1', true],
  // OPENAI_API_BASE_URL can name any server, and a gateway can have the same path as Azure.
  ['openai', 'https://proxy.example.com/v1', false],
  ['gateway', 'https://gateway.example.com/openai/v1', false],
  ['openai', 'https://api.openai.com.example.com/v1', false],
  ['azure-openai', `${AZURE}/openai`, false],
  ['copilot', 'https://models.inference.ai.azure.com', false],
  ['xai', 'https://api.x.ai/v1', false],
  ['openai', undefined, false],
])('%s at %s: Responses API is %s', (provider, url, expected) => {
  expect(usesResponsesApi(provider, url, 'gpt-5.6-sol')).toBe(expected);
  expect(usesResponsesApi(provider, url, 'gpt-4o')).toBe(false);
});

describe('thinkingTypeFor', () => {
  const type = (id: string, endpointUrl?: string, env = {}, service = id, model = 'gpt-5.6-sol') =>
    thinkingTypeFor(service, { id, endpointUrl }, model, env);

  test('keeps the type of the other services', () => {
    for (const service of ['anthropic', 'bedrock', 'google', 'ollama']) expect(type('p', OPENAI, {}, service)).toBe(service);
  });
  test('openai follows OPENAI_API_BASE_URL, as its client does', () => {
    expect(type('openai')).toBe('openai-responses');
    expect(type('openai', undefined, {}, 'openai', 'gpt-4o')).toBe('openai');
    expect(type('openai', undefined, { OPENAI_API_BASE_URL: 'https://proxy.example.com/v1' })).toBe('openai');
  });
  test('azure needs the version 1 endpoint; others are judged by the endpoint in the registry', () => {
    expect(type('azure-openai', undefined, { AZURE_OPENAI_ENDPOINT: AZURE })).toBe('openai');
    expect(type('azure-openai', undefined, { AZURE_OPENAI_ENDPOINT: `${AZURE}/openai/v1` })).toBe('openai-responses');
    expect(type('azure-openai')).toBe('openai');
    expect(type('gateway', 'https://gateway.example.com/v1')).toBe('openai');
    expect(type('second-openai', OPENAI)).toBe('openai-responses');
    expect(type('copilot')).toBe('openai');
  });
});
