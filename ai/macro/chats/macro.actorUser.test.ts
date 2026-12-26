// Identity/delegation tests do not initialize persona prompts. Keep the entire
// macro registry (and its host-runtime side effects) out of these unit tests.
jest.mock('@reactory/server-modules/reactory-reactor/ai/openai/chat/questions/factory', () => ({
  getInitializerMessage: jest.fn(),
}));

import { ChatsMacro } from './macro';
import ReactorConversationModel from '@reactory/server-modules/reactory-reactor/models/ReactorChatState';
import { ObjectId } from 'mongodb';

/**
 * Data isolation for the `chats` tool (review finding F2).
 *
 * The macro used to pass `state.context.user` - a full User document - into query
 * filters and `ReactorConversationModel.create()`. It now passes the acting user's id.
 * The failure mode this suite pins is the one that made the change dangerous:
 * `actorUserId()` returning `undefined`, because Mongoose **drops** an undefined
 * predicate when casting, so `find({ user: undefined })` matches every conversation
 * rather than failing. A missing user must therefore fail closed.
 */

const thenable = (value: any) => ({ then: (resolve: any) => Promise.resolve(value).then(resolve) });

describe('ChatsMacro — acting user', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('fails closed and queries nothing when no acting user id can be resolved', async () => {
    const findSpy = jest.spyOn(ReactorConversationModel, 'find');

    const state: any = {
      id: new ObjectId().toString(),
      personaId: 'ReactorAIPersona',
      history: [],
      vars: {},
      // No state.user and no context.user: nothing to scope the query by.
      context: {
        getService: jest.fn(() => null),
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
    };

    const result: any = await ChatsMacro({ action: 'list' }, state);

    expect(result.success).toBe(false);
    expect(result.error).toContain('No acting user');
    // The decisive assertion: an unscoped find() would have read every user's chats.
    expect(findSpy).not.toHaveBeenCalled();
  });

  it('queries by the acting user id string, never by the User document', async () => {
    const userId = new ObjectId();
    const findSpy = jest
      .spyOn(ReactorConversationModel, 'find')
      .mockReturnValue(thenable([]) as any);

    const state: any = {
      id: new ObjectId().toString(),
      personaId: 'ReactorAIPersona',
      history: [],
      vars: {},
      // A document-bearing context is the interesting case: it carries the PBKDF2 hash
      // and session material, and used to be handed to Mongoose whole.
      context: {
        user: {
          _id: userId,
          firstName: 'Ada',
          lastName: 'Lovelace',
          email: 'ada@example.com',
          password: 'pbkdf2$10000$abcdef$0123456789abcdef',
          salt: 'c0ffee-c0ffee-c0ffee',
          sessionInfo: [{ refresh: 'refresh-token-value' }],
        },
        getService: jest.fn(() => null),
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
    };

    const result: any = await ChatsMacro({ action: 'list' }, state);

    expect(result.success).toBe(true);
    expect(findSpy).toHaveBeenCalledTimes(1);

    const filter: any = (findSpy.mock.calls as any[])[0][0];
    expect(typeof filter.user).toBe('string');
    expect(filter.user).toBe(userId.toString());
  });
});

/** Exercise the public macro with the runtime's unpopulated owner shape. */
describe('ChatsMacro — ObjectId normalization', () => {
  const id = new ObjectId('0123456789abcdef01234567');
  const context = (user?: any) => ({
    user, getService: jest.fn(() => null), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(),
  });
  const state = (user: any, authenticatedUser?: any): any => ({
    id: new ObjectId().toHexString(), personaId: 'ReactorAIPersona', history: [], vars: {}, user,
    context: context(authenticatedUser),
  });
  afterEach(() => jest.restoreAllMocks());

  it('does not decode an unpopulated ObjectId.id Buffer as UTF-8', async () => {
    const find = jest.spyOn(ReactorConversationModel, 'find').mockReturnValue(thenable([]) as any);
    expect(Buffer.isBuffer(id.id)).toBe(true);
    const result: any = await ChatsMacro({ action: 'list' }, state(id, { _id: id }));
    expect(result.success).toBe(true);
    expect((find.mock.calls as unknown as Array<[{ user: string }]>)[0][0].user).toBe(id.toHexString());
  });

  it.each([
    ['ObjectId', id], ['hex string', id.toHexString()], ['uppercase hex', id.toHexString().toUpperCase()],
    ['document _id', { _id: id }], ['document virtual id', { id: id.toHexString() }],
  ])('supports validated legacy state-only %s', async (_label, user) => {
    const find = jest.spyOn(ReactorConversationModel, 'find').mockReturnValue(thenable([]) as any);
    const result: any = await ChatsMacro({ action: 'list' }, state(user));
    expect(result.success).toBe(true);
    expect((find.mock.calls as unknown as Array<[{ user: string }]>)[0][0].user).toBe(id.toHexString());
  });

  it('authenticated context wins over a different stored conversation owner', async () => {
    const find = jest.spyOn(ReactorConversationModel, 'find').mockReturnValue(thenable([]) as any);
    const result: any = await ChatsMacro({ action: 'list' }, state({ id: new ObjectId().toHexString() }, { _id: id }));
    expect(result.success).toBe(true);
    expect((find.mock.calls as unknown as Array<[{ user: string }]>)[0][0].user).toBe(id.toHexString());
  });

  it.each([
    ['buffer', Buffer.from(id.id)], ['byte array', new Uint8Array(id.id)], ['malformed', 'invalid'],
    ['empty', ''], ['plain object', {}], ['invalid document', { _id: 'invalid', id: id.toHexString() }],
    ['throwing ObjectId-like', { toHexString: () => { throw new Error('invalid'); } }],
  ])('refuses malformed authenticated %s even when state has a valid owner', async (_label, user) => {
    const find = jest.spyOn(ReactorConversationModel, 'find');
    const result: any = await ChatsMacro({ action: 'list' }, state(id, user));
    expect(result.success).toBe(false);
    expect(result.error).toContain('No acting user');
    expect(find).not.toHaveBeenCalled();
  });

  it.each([Buffer.from(id.id), { id: Buffer.from(id.id) }, 'not-an-id'])('refuses malformed state-only identity %p', async user => {
    const find = jest.spyOn(ReactorConversationModel, 'find');
    const result: any = await ChatsMacro({ action: 'list' }, state(user));
    expect(result.success).toBe(false);
    expect(find).not.toHaveBeenCalled();
  });
});
