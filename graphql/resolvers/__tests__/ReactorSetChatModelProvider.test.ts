import { Types } from 'mongoose';
import ReactorChatResolver from '../ReactorChat';
import ReactorConversationModel from '../../../models/ReactorChatState';

/**
 * The service returns a hydrated Mongoose document. The resolver used to spread it, which copies
 * `$__`/`_doc` and none of the fields, so the selection was saved but the client saw no id and
 * reported "The server did not confirm the model selection". A plain-object stub cannot catch that.
 */
const id = new Types.ObjectId().toHexString();
const resolver: any = new (ReactorChatResolver as any)();
const contextWith = (setChatModelProvider: any): any => ({ getService: () => ({ setChatModelProvider }) });

test('confirms the saved selection from a real document', async () => {
  const saved = new ReactorConversationModel({ _id: id, personaId: 'p', modelId: 'eu.anthropic.claude-opus-5-5', providerId: 'amazon-bedrock-eu', maxTokens: 1000000, tokenCount: 12 } as any);
  const context = contextWith(async () => saved);
  const result = await resolver.ReactorSetChatModelProvider(null, { chatSessionId: id, modelId: 'eu.anthropic.claude-opus-5-5', providerId: 'amazon-bedrock-eu' }, context);
  expect(result).toMatchObject({ __typename: 'ReactorChatState', id, modelId: 'eu.anthropic.claude-opus-5-5', providerId: 'amazon-bedrock-eu', maxTokens: 1000000, tokenCount: 12 });
  await expect(resolver.ReactorChatStateId(result, null, context)).resolves.toBe(id);
});

test('a refusal is still returned as an error response', async () => {
  const context = contextWith(async () => { throw new Error('You do not have access to this model'); });
  expect(await resolver.ReactorSetChatModelProvider(null, { chatSessionId: id, modelId: 'm' }, context))
    .toMatchObject({ __typename: 'ReactorErrorResponse', message: 'You do not have access to this model' });
});
