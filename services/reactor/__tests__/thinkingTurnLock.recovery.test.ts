/**
 * Orphaned `thinkingTurnLock` recovery — the 2026-12-28 incident.
 *
 * Ticket REACTORY-302016408/20261228/1920528857. A worker was killed between the
 * user's Stop (which clears `processing` on purpose, expecting the running turn to
 * release the lock) and the turn's `finally`. The conversation then refused every
 * send ("Conversation is busy or unavailable; wait for the active turn to finish")
 * and every settings edit, and the only repair was the admin-only
 * `ReactorRecoverThinkingTurn` mutation.
 *
 * What is asserted here, per recommended fix:
 *   1. startup orphan sweep — clears only this host's descriptor for another worker
 *      whose pid is provably gone (ESRCH), with the exact same CAS an operator gets,
 *      and never by age;
 *   2. owner self-service recovery — a send that finds a provably orphaned lock
 *      clears it and proceeds, with no admin involved; a live turn is still refused;
 *   3. interrupt path — `releaseLeakedThinkingTurn` releases a lock this worker owns
 *      but no turn holds, and never one a turn is still holding;
 *   4. the refusal distinguishes CONVERSATION_LOCKED_ORPHANED from a live turn and
 *      carries an action instead of "wait".
 *
 * The death proof is mocked at `process.kill` (the single OS boundary) and the
 * database at the model — nothing here reaches Mongo.
 */
import os from 'os';
import Model from '../../../models/ReactorChatState';
import Service from '../ReactorConversationService';
import { setThinkingPreference } from '../thinkingPreferences';
import {
  acquireThinkingTurn,
  thinkingLockDescriptor,
  releaseThinkingTurn,
  releaseLeakedThinkingTurn,
  sweepOrphanedThinkingTurns,
  orphanProof,
  isThinkingTurnLockError,
  CONVERSATION_TURN_BUSY,
  CONVERSATION_LOCKED_ORPHANED,
} from '../thinkingTurnLock';

jest.mock('../../../models/ReactorChatState', () => ({
  __esModule: true,
  default: { updateOne: jest.fn(), findOne: jest.fn(), find: jest.fn() },
}));

const update = Model.updateOne as jest.Mock;
const find = Model.findOne as jest.Mock;
const findRows = Model.find as jest.Mock;

const id = '0123456789abcdef01234567';
const context: any = {
  user: { _id: 'abcdef0123456789abcdef01' },
  partner: { key: 'tenant-a' },
  getService: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
};

/** A descriptor written by a worker on this host, by default one that is dead. */
const foreignLock = (over: Record<string, any> = {}) => ({
  token: '6b32244cd7d81ce3ae4127ac',
  acquiredAt: new Date(),
  host: os.hostname(),
  pid: 57324,
  workerInstance: '6b32226bd7d81ce3ae4122bc',
  ...over,
});

/** The only OS boundary: pid 57324 exits with ESRCH, everything else is alive. */
const killMock = (handler: (pid: number) => void = (pid) => {
  if (pid === 57324) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
}) => jest.spyOn(process, 'kill').mockImplementation(((pid: number) => handler(pid)) as any);

const exists = (value: any) => ({
  lean: () => ({ exec: async () => value }),
});

beforeEach(() => {
  jest.clearAllMocks();
  update.mockReset();
  find.mockReset();
  findRows.mockReset();
  update.mockReturnValue({ exec: async () => ({ matchedCount: 1 }) });
});

afterEach(() => jest.restoreAllMocks());

describe('orphanProof', () => {
  test('a same-host pid that no longer exists is proof of death', () => {
    killMock();
    expect(orphanProof(foreignLock())).toBe('dead-worker');
  });

  test('a live pid is never proof, however old the lock is', () => {
    killMock(() => undefined);
    expect(orphanProof(foreignLock({ pid: process.pid, acquiredAt: new Date('2020-01-01T00:00:00.000Z') }))).toBeNull();
  });

  test.each([
    ['remote host', { host: 'some-other-host' }],
    ['missing pid', { pid: undefined }],
    ['invalid pid', { pid: 0 }],
    ['missing worker instance', { workerInstance: undefined }],
    ['missing token', { token: '' }],
    ['no descriptor', null],
  ])('cannot prove death from a %s descriptor', (_label, over) => {
    killMock();
    const lock = over === null ? null : foreignLock(over as any);
    expect(orphanProof(lock)).toBeNull();
  });

  test('EPERM is not proof of death', () => {
    jest.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });
    expect(orphanProof(foreignLock())).toBeNull();
  });

  test('a token this process still holds is live; a released one is provable', async () => {
    const own = thinkingLockDescriptor('own-live-token');
    expect(orphanProof(own)).toBeNull();

    // The unlock write fails: the row is left behind, and this process recorded the
    // completed turn. That is the case recovery may clear.
    update.mockReturnValueOnce({ exec: async () => { throw new Error('temporary write failure'); } });
    await expect(releaseThinkingTurn(context, id, own.token)).rejects.toThrow('temporary write failure');
    expect(orphanProof(own)).toBe('released-locally');
  });
});

describe('startup orphan sweep', () => {
  const rows = (value: any[]) => findRows.mockReturnValue({
    limit: () => ({ lean: () => ({ exec: async () => value }) }),
  });

  test('clears a this-host lock whose worker pid is dead, with the exact descriptor', async () => {
    killMock();
    rows([{ _id: id, thinkingTurnLock: foreignLock() }]);

    const result = await sweepOrphanedThinkingTurns();

    expect(result.cleared).toEqual([id]);
    expect(result.scanned).toBe(1);
    expect(result.failed).toEqual([]);

    // Only this host's locks, and never this process's own worker instance.
    const [filter] = findRows.mock.calls[0];
    expect(filter['thinkingTurnLock.host']).toBe(os.hostname());
    expect(filter['thinkingTurnLock.workerInstance'].$exists).toBe(true);
    expect(filter['thinkingTurnLock.workerInstance'].$ne).toEqual(expect.any(String));
    expect(filter['thinkingTurnLock.workerInstance'].$ne).not.toBe('6b32226bd7d81ce3ae4122bc');

    // The clear is the same exact-descriptor CAS an administrator gets.
    expect(update.mock.calls[0][0]).toMatchObject({
      _id: id,
      'thinkingTurnLock.token': '6b32244cd7d81ce3ae4127ac',
      'thinkingTurnLock.host': os.hostname(),
      'thinkingTurnLock.pid': 57324,
      'thinkingTurnLock.workerInstance': '6b32226bd7d81ce3ae4122bc',
    });
    expect(update.mock.calls[0][1]).toEqual({ $unset: { thinkingTurnLock: '' }, $set: { processing: false } });
  });

  test('never clears by age: a fresh orphan is cleared and an old live lock is kept', async () => {
    killMock((pid) => { if (pid === 57324) throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    const otherId = 'abcdef0123456789abcdef01';
    rows([
      { _id: id, thinkingTurnLock: foreignLock({ acquiredAt: new Date() }) },
      { _id: otherId, thinkingTurnLock: foreignLock({ pid: 4242, token: 'live-token', acquiredAt: new Date('2019-05-05T00:00:00.000Z') }) },
    ]);

    const result = await sweepOrphanedThinkingTurns();

    expect(result.cleared).toEqual([id]);
    expect(result.skipped).toContainEqual({ id: otherId, reason: 'owning pid still alive or death unprovable' });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]['thinkingTurnLock.token']).toBe('6b32244cd7d81ce3ae4127ac');
  });

  test('skips a descriptor for another host and one with no token', async () => {
    killMock();
    rows([
      { _id: id, thinkingTurnLock: foreignLock({ host: 'another-host' }) },
      { _id: 'abcdef0123456789abcdef01', thinkingTurnLock: { host: os.hostname(), pid: 57324, workerInstance: 'dead-instance' } },
    ]);

    const result = await sweepOrphanedThinkingTurns();

    expect(result.cleared).toEqual([]);
    expect(result.skipped.map((entry) => entry.reason)).toEqual(['owning pid still alive or death unprovable', 'missing descriptor']);
    expect(update).not.toHaveBeenCalled();
  });

  test('a lost CAS is recorded as failed, never as cleared', async () => {
    killMock();
    rows([{ _id: id, thinkingTurnLock: foreignLock() }]);
    update.mockReturnValue({ exec: async () => ({ matchedCount: 0 }) });

    const result = await sweepOrphanedThinkingTurns();

    expect(result.cleared).toEqual([]);
    expect(result.failed).toEqual([id]);
  });

  test('a failing clear does not abort the remaining rows', async () => {
    killMock();
    const otherId = 'abcdef0123456789abcdef01';
    rows([
      { _id: id, thinkingTurnLock: foreignLock() },
      { _id: otherId, thinkingTurnLock: foreignLock({ token: 'second-token' }) },
    ]);
    update.mockReturnValueOnce({ exec: async () => { throw new Error('write failed'); } });
    update.mockReturnValue({ exec: async () => ({ matchedCount: 1 }) });

    const result = await sweepOrphanedThinkingTurns();

    expect(result.failed).toEqual([id]);
    expect(result.cleared).toEqual([otherId]);
  });
});

describe('service startup hook', () => {
  const service = () => {
    const instance: any = Object.create(Service.prototype);
    instance.context = context;
    return instance;
  };

  test('onStartup runs the sweep and reports what it cleared', async () => {
    killMock();
    findRows.mockReturnValue({ limit: () => ({ lean: () => ({ exec: async () => [{ _id: id, thinkingTurnLock: foreignLock() }] }) }) });

    const result = await service().onStartup(context);

    expect(result.cleared).toEqual([id]);
    expect(context.warn).toHaveBeenCalledWith(
      expect.stringContaining('Cleared 1 orphaned thinking turn lock'),
      expect.objectContaining({ cleared: [id] }),
      'ReactorConversationService.onStartup',
    );
  });

  test('onStartup never rejects when the sweep cannot run', async () => {
    findRows.mockReturnValue({ limit: () => ({ lean: () => ({ exec: async () => { throw new Error('mongo unavailable'); } }) }) });

    const result = await service().onStartup(context);

    expect(result.error).toBe('mongo unavailable');
    expect(result.cleared).toEqual([]);
    expect(context.warn).toHaveBeenCalledWith(expect.stringContaining('orphan sweep failed'), {}, 'ReactorConversationService.onStartup');
  });
});

describe('owner self-service recovery when a send finds the lock held', () => {
  /** A one-row in-memory collection: the lock write is a CAS, like the real one. */
  let stored: any;
  const install = () => {
    update.mockImplementation((filter: any, change: any) => ({
      exec: async () => {
        if (change.$set?.thinkingTurnLock) {
          if (stored) return { matchedCount: 0 };
          stored = change.$set.thinkingTurnLock;
          return { matchedCount: 1 };
        }
        if (Object.prototype.hasOwnProperty.call(change.$unset || {}, 'thinkingTurnLock')) {
          if (stored && stored.token === filter['thinkingTurnLock.token']) { stored = null; return { matchedCount: 1 }; }
          return { matchedCount: 0 };
        }
        return { matchedCount: 1 };
      },
    }));
    find.mockImplementation(() => exists(stored ? { thinkingTurnLock: stored } : null));
  };

  test('clears a dead worker lock and takes the lock for the new turn', async () => {
    stored = foreignLock();
    install();
    killMock();

    const lock = await acquireThinkingTurn(context, id);

    expect(lock.token).not.toBe('6b32244cd7d81ce3ae4127ac');
    expect(stored.token).toBe(lock.token);
    expect(stored.host).toBe(os.hostname());
    // Call 0 is the attempt that lost the CAS, then the clear, then the retry.
    const clearCall = update.mock.calls.find((call: any[]) => call[1].$unset)!;
    expect(clearCall[0]['thinkingTurnLock.token']).toBe('6b32244cd7d81ce3ae4127ac');
    await lock.release();
  });

  test('the clear is owner + tenant scoped, so another user\'s conversation is never touched', async () => {
    stored = foreignLock();
    install();
    killMock();

    await acquireThinkingTurn(context, id);

    const clearFilter = update.mock.calls.find((call: any[]) => call[1].$unset)![0];
    expect(clearFilter.user).toBe(context.user._id);
    expect(clearFilter.$or).toEqual([{ clientKey: 'tenant-a' }, { clientKey: null }]);
    // The orphaned descriptor is gone; the conversation now carries this turn's lock.
    expect(stored.token).not.toBe('6b32244cd7d81ce3ae4127ac');
    expect(stored.workerInstance).not.toBe('6b32226bd7d81ce3ae4122bc');
  });

  test('a live worker is still refused, with the original message and no write', async () => {
    stored = foreignLock();
    install();
    killMock(() => undefined);

    const error: any = await acquireThinkingTurn(context, id).catch((err) => err);

    expect(isThinkingTurnLockError(error)).toBe(true);
    expect(error.code).toBe(CONVERSATION_TURN_BUSY);
    expect(error.message).toMatch(/busy or unavailable; wait for the active turn to finish/);
    expect(error.recoverable).toBe(true);
    expect(error.lockToken).toBe('6b32244cd7d81ce3ae4127ac');
    expect(update.mock.calls.some((call: any[]) => call[1].$unset)).toBe(false);
    expect(stored.token).toBe('6b32244cd7d81ce3ae4127ac');
  });

  test('a provably orphaned lock that could not be cleared refuses with CONVERSATION_LOCKED_ORPHANED', async () => {
    stored = foreignLock();
    install();
    killMock();
    // The exact-descriptor clear loses its CAS (someone else touched the row).
    update.mockImplementation((_filter: any, change: any) => ({
      exec: async () => (change.$set?.thinkingTurnLock ? { matchedCount: 0 } : { matchedCount: 0 }),
    }));

    const error: any = await acquireThinkingTurn(context, id).catch((err) => err);

    expect(error.code).toBe(CONVERSATION_LOCKED_ORPHANED);
    expect(error.orphaned).toBe(true);
    expect(error.recoverable).toBe(true);
    expect(error.message).toMatch(/worker is no longer running/);
    expect(error.suggestion).toMatch(/ReactorRecoverThinkingTurn/);
    expect(error.lockToken).toBe('6b32244cd7d81ce3ae4127ac');
    expect(error.details).toMatchObject({ host: os.hostname(), pid: 57324, workerInstance: '6b32226bd7d81ce3ae4122bc' });
  });

  test('a lock held by a live turn of this process is never stolen', async () => {
    const own = thinkingLockDescriptor('own-live-turn');
    stored = own;
    install();

    const error: any = await acquireThinkingTurn(context, id).catch((err) => err);

    expect(error.code).toBe(CONVERSATION_TURN_BUSY);
    expect(update.mock.calls.some((call: any[]) => call[1].$unset)).toBe(false);
    expect(stored.token).toBe('own-live-turn');
  });

  test('a lock on a remote host is refused without a write', async () => {
    stored = foreignLock({ host: 'another-host' });
    install();
    killMock();

    const error: any = await acquireThinkingTurn(context, id).catch((err) => err);

    expect(error.code).toBe(CONVERSATION_TURN_BUSY);
    expect(update.mock.calls.some((call: any[]) => call[1].$unset)).toBe(false);
    expect(stored.token).toBe('6b32244cd7d81ce3ae4127ac');
  });

  test('an inspection that cannot run still refuses as busy', async () => {
    stored = foreignLock();
    install();
    killMock();
    find.mockReturnValue({ lean: () => ({ exec: async () => { throw new Error('inspection failed'); } }) });

    const error: any = await acquireThinkingTurn(context, id).catch((err) => err);

    expect(error.code).toBe(CONVERSATION_TURN_BUSY);
    expect(error.message).toMatch(/busy or unavailable/);
  });
});

describe('interrupt path: release a lock this worker owns but no turn holds', () => {
  test('releases the lock left behind when the unlock write failed', async () => {
    const own = thinkingLockDescriptor('own-leaked-token');
    update.mockReturnValueOnce({ exec: async () => { throw new Error('unlock write failed'); } });
    await expect(releaseThinkingTurn(context, id, own.token)).rejects.toThrow('unlock write failed');

    update.mockReturnValue({ exec: async () => ({ matchedCount: 1 }) });
    const result = await releaseLeakedThinkingTurn(context, id, own);

    expect(result).toMatchObject({ released: true, token: own.token, proof: 'released-locally' });
    expect(update.mock.calls[1][0]).toMatchObject({
      'thinkingTurnLock.token': own.token,
      'thinkingTurnLock.pid': process.pid,
      'thinkingTurnLock.workerInstance': own.workerInstance,
    });
    expect(update.mock.calls[1][1]).toEqual({ $unset: { thinkingTurnLock: '' }, $set: { processing: false } });
  });

  test('does not release a lock a turn of this process is still holding', async () => {
    const own = thinkingLockDescriptor('turn-still-running');

    const result = await releaseLeakedThinkingTurn(context, id, own);

    expect(result.released).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  test.each([
    ['a dead worker', foreignLock()],
    ['a live worker', foreignLock({ pid: 4242 })],
    ['another host', foreignLock({ host: 'another-host' })],
  ])('leaves %s\'s lock to the death-proofed paths', async (_label, lock) => {
    killMock();
    const result = await releaseLeakedThinkingTurn(context, id, lock);

    expect(result.released).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  test('does nothing when the conversation has no durable lock', async () => {
    const result = await releaseLeakedThinkingTurn(context, id, undefined);

    expect(result).toEqual({ released: false });
    expect(update).not.toHaveBeenCalled();
  });
});

describe('sendMessage reports the refusal as a recoverable response', () => {
  let stored: any;
  const install = () => {
    update.mockImplementation((filter: any, change: any) => ({
      exec: async () => {
        if (change.$set?.thinkingTurnLock) {
          if (stored) return { matchedCount: 0 };
          stored = change.$set.thinkingTurnLock;
          return { matchedCount: 1 };
        }
        if (Object.prototype.hasOwnProperty.call(change.$unset || {}, 'thinkingTurnLock')) {
          if (stored && stored.token === filter['thinkingTurnLock.token']) { stored = null; return { matchedCount: 1 }; }
          return { matchedCount: 0 };
        }
        return { matchedCount: 1 };
      },
    }));
    find.mockImplementation(() => exists(stored ? { thinkingTurnLock: stored } : null));
  };

  const service = () => {
    const instance: any = Object.create(Service.prototype);
    instance.context = context;
    instance.acquireConversationTurn = jest.fn(async () => () => undefined);
    instance.sendMessageUnlocked = jest.fn(async () => ({ content: 'never' }));
    return instance;
  };

  test('an orphaned lock that cannot be cleared returns CONVERSATION_LOCKED_ORPHANED, not "wait"', async () => {
    stored = foreignLock();
    install();
    killMock();
    update.mockImplementation(() => ({ exec: async () => ({ matchedCount: 0 }) }));

    const response: any = await service().sendMessage({ chatSessionId: id, message: 'hello', personaId: 'p' });

    expect(response.code).toBe('CONVERSATION_LOCKED_ORPHANED');
    expect(response.recoverable).toBe(true);
    expect(response.suggestion).toMatch(/ReactorRecoverThinkingTurn/);
    expect(response.details).toMatchObject({ lockToken: '6b32244cd7d81ce3ae4127ac' });
  });

  test('a live turn still reports CONVERSATION_PROCESSING with the wait advice', async () => {
    stored = foreignLock();
    install();
    killMock(() => undefined);

    const response: any = await service().sendMessage({ chatSessionId: id, message: 'hello', personaId: 'p' });

    expect(response.code).toBe('CONVERSATION_PROCESSING');
    expect(response.message).toMatch(/busy or unavailable; wait for the active turn to finish/);
    expect(response.recoverable).toBe(true);
    expect(response.suggestion).toMatch(/Wait for it to finish/);
  });
});

describe('settings edits heal a provably orphaned lock', () => {
  const providerService = {
    assertModelAccess: jest.fn(),
    getThinkingProvider: jest.fn(async () => ({ id: 'gateway', providerType: 'openai', models: [{ id: 'm' }] })),
    resolveServiceType: jest.fn(async () => 'openai'),
  };
  const editContext: any = { ...context, getService: () => providerService };

  test('a dead worker lock is cleared before the preference is saved', async () => {
    killMock();
    find
      .mockReturnValueOnce(exists({ processing: false, thinkingTurnLock: foreignLock() }))
      .mockReturnValueOnce(exists({ thinkingTurnLock: foreignLock() }))   // the heal's inspection
      .mockReturnValue(exists({ processing: false }));                     // the re-read
    update.mockReturnValue({ exec: async () => ({ matchedCount: 1 }) });

    await expect(setThinkingPreference(editContext, id, 'gateway', 'm', {})).resolves.toBe(true);

    expect(update.mock.calls[0][1]).toEqual({ $unset: { thinkingTurnLock: '' }, $set: { processing: false } });
    expect(update.mock.calls[1][0]).toMatchObject({ thinkingTurnLock: null, processing: { $ne: true } });
  });

  test('a lock that cannot be proved dead still refuses and writes nothing', async () => {
    killMock(() => undefined);
    find.mockReturnValue(exists({ processing: false, thinkingTurnLock: foreignLock() }));

    await expect(setThinkingPreference(editContext, id, 'gateway', 'm', {})).rejects.toThrow('active turn');

    expect(update).not.toHaveBeenCalled();
  });
});
