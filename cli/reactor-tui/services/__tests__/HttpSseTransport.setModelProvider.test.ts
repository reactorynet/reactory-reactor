import fs from 'fs';
import http from 'http';
import path from 'path';
import type { AddressInfo } from 'net';
import { parse } from 'graphql';
import { HttpSseTransport } from '../HttpSseTransport';

/** Runs the real request path against a local server, so GraphQL errors resolve as they do in production. */
let reply: any;
let request: any;
let server: http.Server;
let transport: HttpSseTransport;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => { request = JSON.parse(body); res.end(JSON.stringify(reply)); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  transport = new HttpSseTransport({ apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, authToken: 'test' });
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

const select = () => transport.setModelProvider('session-1', 'claude-opus-5-5', 'anthropic');

test('sends arguments the schema has, and selects fields from the union', async () => {
  reply = { data: { ReactorSetChatModelProvider: { __typename: 'ReactorChatState', id: 'session-1' } } };
  await expect(select()).resolves.toBeUndefined();
  expect(request.variables).toEqual({ sessionId: 'session-1', modelId: 'claude-opus-5-5', providerId: 'anthropic' });

  const field: any = (parse(request.query).definitions[0] as any).selectionSet.selections[0];
  const schema = parse(fs.readFileSync(path.join(__dirname, '../../../../graphql/schema/ReactorChat.graphql'), 'utf8'));
  const declared: any = schema.definitions.flatMap((d: any) => d.fields ?? []).find((f: any) => f.name.value === 'ReactorSetChatModelProvider');
  expect(field.arguments.map((a: any) => a.name.value).sort()).toEqual(declared.arguments.map((a: any) => a.name.value).sort());
  expect(field.selectionSet.selections.length).toBeGreaterThan(0);
});

test('an error response is thrown with its message', async () => {
  reply = { data: { ReactorSetChatModelProvider: { __typename: 'ReactorErrorResponse', message: 'You do not have access to this model' } } };
  await expect(select()).rejects.toThrow('You do not have access to this model');
});

test('a GraphQL error is thrown, although the request itself succeeded', async () => {
  reply = { errors: [{ message: 'Unknown argument "sessionId"' }] };
  await expect(select()).rejects.toThrow('Unknown argument "sessionId"');
});

test('a reply that confirms nothing is not a success', async () => {
  reply = { data: { ReactorSetChatModelProvider: null } };
  await expect(select()).rejects.toThrow('Model selection was not saved.');
});
