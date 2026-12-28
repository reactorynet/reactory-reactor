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
 *   2. owner self-service recovery — a send AND a settings edit (thinking
 *      preferences and model/provider) that find a provably orphaned lock clear it
 *      and proceed, with no admin involved; a live turn is still refused;
 *   3. interrupt path — `releaseLeakedThinkingTurn` releases a lock this worker owns
 *      but no turn holds, and never one a turn is still holding;
 *   4. the refusal distinguishes CONVERSATION_LOCKED_ORPHANED from a live turn and
 *      carries an action instead of "wait".
 *
 * ── Why the database fake applies the filter ─────────────────────────────────
 *
 * Review of the first revision (B1): `setChatModelProvider` passed its write filter
 * — `{ ...scope, thinkingTurnLock: null }` — to `healOrphanedThinkingTurn`, whose
 * inspection query then could never match the locked document. `{ thinkingTurnLock:
 * null }` matches only a null or absent lock, so the heal always returned
 * { orphaned: false } and the model-provider edit stayed blocked with "not found or
 * you do not have permission to modify it" — the incident symptom. The suite was
 * green because its mocks ignored the filter they were given and returned a canned
 * row. The fake below honours the filter (null matches null-or-absent, dotted
 * paths, `$or`, `$ne`, `$exists`, `$in`), so that class of defect fails the test.
 *
 * The death proof is mocked at `process.kill` (the single OS boundary). Nothing here
 * reaches Mongo.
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
  default: {
    updateOne: jest.fn(),
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    find: jest.fn(),
  },
}));

const update = Model.updateOne as jest.Mock;
const find = Model.findOne as jest.Mock;
const findOneAndUpdate = Model.findOneAndUpdate as jest.Mock;
const findRows = Model.find as jest.Mock;

const ID = '0123456789abcdef01234567';
const OTHER_ID = 'abcdef0123456789abcdef01';
const OWNER = 'abcdef0123456789abcdef01';
const context: any = {
  user: { _id: OWNER },
  partner: { key: 'tenant-a' },
  getService: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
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

/** The incident's document: processing false, model budget resolved, lock orphaned. */
const lockedDoc = (over: Record<string, any> = {}) => ({
  _id: ID,
  user: OWNER,
  clientKey: 'tenant-a',
  maxTokens: 100000,
  processing: false,
  thinkingTurnLock: foreignLock(),
  ...over,
});

/** The only OS boundary: pid 57324 exits with ESRCH, everything else is alive. */
const killMock = (handler: (pid: number) => void = (pid) => {
  if (pid === 57324) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
}) => jest.spyOn(process, 'kill').mockImplementation(((pid: number) => handler(pid)) as any);

// ── an in-memory collection that honours the filter it is given ────────────────

const clone = (value: any) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const valueAt = (row: any, path: string): any =>
  path.split('.').reduce((value: any, key: string) => (value == null ? undefined : value[key]), row);

const setAt = (row: any, path: string, value: any): void => {
  const parts = path.split('.');
  const last = parts.pop() as string;
  const parent = parts.reduce((value: any, key: string) => (value[key] || (value[key] = {})), row);
  parent[last] = value;
};

const unsetAt = (row: any, path: string): void => {
  const parts = path.split('.');
  const last = parts.pop() as string;
  const parent = parts.reduce((value: any, key: string) => (value == null ? undefined : value[key]), row);
  if (parent) delete parent[last];
};

function valueMatches(actual: any, expected: any): boolean {
  // MongoDB: `{ field: null }` matches a null field AND a missing one.
  if (expected === null) return actual === null || actual === undefined;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length
      && expected.every((entry, index) => valueMatches(actual[index], entry));
  }
  if (expected instanceof RegExp) return expected.test(String(actual ?? ''));
  if (expected instanceof Date) return new Date(actual).getTime() === expected.getTime();
  if (expected && typeof expected === 'object') {
    const operators = Object.keys(expected).filter((key) => key.startsWith('$'));
    if (operators.length) {
      return operators.every((operator) => {
        const operand = expected[operator];
        if (operator === '$ne') return !valueMatches(actual, operand);
        if (operator === '$exists') return operand ? actual !== undefined : actual === undefined;
        if (operator === '$in') return (operand as any[]).some((entry) => valueMatches(actual, entry));
        if (operator === '$regex') return new RegExp(operand).test(String(actual ?? ''));
        throw new Error(`fake mongo: unsupported operator ${operator}`);
      });
    }
  }
  if (actual === null || actual === undefined) return false;
  return String(actual) === String(expected);
}

function matches(row: any, filter: any): boolean {
  if (!row) return false;
  return Object.entries(filter || {}).every(([key, expected]: any) => {
    if (key === '$or') return (expected as any[]).some((branch) => matches(row, branch));
    if (key.startsWith('$')) throw new Error(`fake mongo: unsupported top-level operator ${key}`);
    return valueMatches(valueAt(row, key), expected);
  });
}

function applyUpdate(row: any, change: any): void {
  // An aggregation pipeline (the preferences save) is accepted without being
  // interpreted: these tests assert on the filter that gates it, not its stages.
  if (Array.isArray(change)) return;
  for (const [key, value] of Object.entries(change?.$set ?? {})) setAt(row, key, clone(value));
  for (const key of Object.keys(change?.$unset ?? {})) unsetAt(row, key);
}

function query(work: () => any): any {
  const q: any = { exec: async () => work() };
  for (const method of ['lean', 'select', 'populate']) q[method] = () => q;
  return q;
}

interface FakeCollection {
  docs: any[];
  findOne(filter: any): any;
  findOneAndUpdate(filter: any, change: any, options?: any): any;
  updateOne(filter: any, change: any): any;
  find(filter: any): any;
}

function collection(initial: any | any[]): FakeCollection {
  const docs: any[] = (Array.isArray(initial) ? initial : initial == null ? [] : [initial]).map(clone);
  const first = (filter: any) => docs.find((row) => matches(row, filter)) ?? null;

  return {
    docs,
    findOne: (filter: any) => query(() => {
      const row = first(filter);
      return row ? clone(row) : null;
    }),
    findOneAndUpdate: (filter: any, change: any, options?: any) => query(() => {
      const row = first(filter);
      if (!row) return null;
      const before = clone(row);
      applyUpdate(row, change);
      // Mongoose returns the pre-update document unless `{ new: true }`.
      return options?.new === true ? clone(row) : before;
    }),
    updateOne: (filter: any, change: any) => query(() => {
      const row = first(filter);
      if (!row) return { matchedCount: 0 };
      applyUpdate(row, change);
      return { matchedCount: 1 };
    }),
    find: (filter: any) => {
      const rows = docs.filter((row) => matches(row, filter));
      return { limit: (n: number) => query(() => rows.slice(0, n)) };
    },
  };
}

/** Point the four model entry points at a fake collection. */
function useCollection(fake: FakeCollection): FakeCollection {
  find.mockImplementation(((filter: any) => fake.findOne(filter)) as any);
  findOneAndUpdate.mockImplementation(((...args: any[]) => (fake.findOneAndUpdate as any)(...args)) as any);
  update.mockImplementation(((...args: any[]) => (fake.updateOne as any)(...args)) as any);
  findRows.mockImplementation(((filter: any) => fake.find(filter)) as any);
  return fake;
}

/** Make the `$unset` (the recovery clear) lose its CAS, as a concurrent writer would. */
function loseEveryClear(fake: FakeCollection): FakeCollection {
  const original = fake.updateOne;
  fake.updateOne = (filter: any, change: any) => (
    change?.$unset ? query(() => ({ matchedCount: 0 })) : original(filter, change)
  );
  return fake;
}

beforeEach(() => {
  jest.clearAllMocks();
  find.mockReset();
  update.mockReset();
  findOneAndUpdate.mockReset();
  findRows.mockReset();
  update.mockReturnValue({ exec: async () => ({ matchedCount: 1 }) });
});

afterEach(() => jest.restoreAllMocks());

// ── 1. the death proof every recovery path is gated on ─────────────────────────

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
    await expect(releaseThinkingTurn(context, ID, own.token)).rejects.toThrow('temporary write failure');
    expect(orphanProof(own)).toBe('released-locally');
  });
});

// ── Fix 1: the boot sweep ──────────────────────────────────────────────────────

describe('startup orphan sweep', () => {
  test('clears a this-host lock whose worker pid is dead, with the exact descriptor', async () => {
    killMock();
    const fake = useCollection(collection(lockedDoc()));

    const result = await sweepOrphanedThinkingTurns();

    expect(result.cleared).toEqual([ID]);
    expect(result.scanned).toBe(1);
    expect(result.failed).toEqual([]);

    // Only this host's locks, and never this process's own worker instance.
    const [filter] = findRows.mock.calls[0];
    expect(filter['thinkingTurnLock.host']).toBe(os.hostname());
    expect(filter['thinkingTurnLock.workerInstance'].$exists).toBe(true);
    expect(filter['thinkingTurnLock.workerInstance'].$ne).not.toBe('6b32226bd7d81ce3ae4122bc');

    // The clear is the same exact-descriptor CAS an administrator gets…
    expect(update.mock.calls[0][0]).toMatchObject({
      _id: ID,
      'thinkingTurnLock.token': '6b32244cd7d81ce3ae4127ac',
      'thinkingTurnLock.host': os.hostname(),
      'thinkingTurnLock.pid': 57324,
      'thinkingTurnLock.workerInstance': '6b32226bd7d81ce3ae4122bc',
    });
    expect(update.mock.calls[0][1]).toEqual({ $unset: { thinkingTurnLock: '' }, $set: { processing: false } });

    // …and the document really is unlocked afterwards.
    expect(fake.docs[0].thinkingTurnLock).toBeUndefined();
    expect(fake.docs[0].processing).toBe(false);
  });

  test('never clears by age: a fresh orphan is cleared and an old live lock is kept', async () => {
    killMock((pid) => { if (pid === 57324) throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    const fake = useCollection(collection([
      lockedDoc(),
      lockedDoc({ _id: OTHER_ID, thinkingTurnLock: foreignLock({ pid: 4242, token: 'live-token', acquiredAt: new Date('2019-05-05T00:00:00.000Z') }) }),
    ]));

    const result = await sweepOrphanedThinkingTurns();

    expect(result.cleared).toEqual([ID]);
    expect(result.skipped).toContainEqual({ id: OTHER_ID, reason: 'owning pid still alive or death unprovable' });
    expect(update).toHaveBeenCalledTimes(1);
    expect(fake.docs[0].thinkingTurnLock).toBeUndefined();
    expect(fake.docs[1].thinkingTurnLock.token).toBe('live-token');
  });

  test('the query itself excludes another host and this process\'s own worker instance', async () => {
    killMock();
    // A dead worker on another host: the query never selects it, so it is neither
    // scanned nor cleared — we cannot prove death outside this host's pid namespace.
    const fake = useCollection(collection(lockedDoc({ _id: OTHER_ID, thinkingTurnLock: foreignLock({ host: 'another-host' }) })));

    const result = await sweepOrphanedThinkingTurns();

    expect(result.scanned).toBe(0);
    expect(result.cleared).toEqual([]);
    expect(update).not.toHaveBeenCalled();
    expect(fake.docs[0].thinkingTurnLock.host).toBe('another-host');
  });

  test('skips a descriptor with no token', async () => {
    killMock();
    useCollection(collection({
      _id: ID,
      user: OWNER,
      clientKey: 'tenant-a',
      thinkingTurnLock: { host: os.hostname(), pid: 57324, workerInstance: 'dead-instance' },
    }));

    const result = await sweepOrphanedThinkingTurns();

    expect(result.cleared).toEqual([]);
    expect(result.skipped).toEqual([{ id: ID, reason: 'missing descriptor' }]);
    expect(update).not.toHaveBeenCalled();
  });

  test('a lost CAS is recorded as failed, never as cleared', async () => {
    killMock();
    const fake = useCollection(collection(lockedDoc()));
    loseEveryClear(fake);

    const result = await sweepOrphanedThinkingTurns();

    expect(result.cleared).toEqual([]);
    expect(result.failed).toEqual([ID]);
    expect(fake.docs[0].thinkingTurnLock.token).toBe('6b32244cd7d81ce3ae4127ac');
  });

  test('a failing clear does not abort the remaining rows', async () => {
    killMock();
    const fake = useCollection(collection([
      lockedDoc(),
      lockedDoc({ _id: OTHER_ID, thinkingTurnLock: foreignLock({ token: 'second-token' }) }),
    ]));
    const original = fake.updateOne;
    let calls = 0;
    fake.updateOne = (filter: any, change: any) => {
      calls += 1;
      if (calls === 1) return query(() => { throw new Error('write failed'); });
      return original(filter, change);
    };

    const result = await sweepOrphanedThinkingTurns();

    expect(result.failed).toEqual([ID]);
    expect(result.cleared).toEqual([OTHER_ID]);
    expect(fake.docs[0].thinkingTurnLock.token).toBe('6b32244cd7d81ce3ae4127ac');
    expect(fake.docs[1].thinkingTurnLock).toBeUndefined();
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
    useCollection(collection(lockedDoc()));

    const result = await service().onStartup(context);

    expect(result.cleared).toEqual([ID]);
    expect(context.warn).toHaveBeenCalledWith(
      expect.stringContaining('Cleared 1 orphaned thinking turn lock'),
      expect.objectContaining({ cleared: [ID] }),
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

// ── Fix 2: owner self-service recovery on the send path ────────────────────────

describe('owner self-service recovery when a send finds the lock held', () => {
  test('clears a dead worker lock and takes the lock for the new turn', async () => {
    killMock();
    const fake = useCollection(collection(lockedDoc()));

    const lock = await acquireThinkingTurn(context, ID);

    expect(lock.token).not.toBe('6b32244cd7d81ce3ae4127ac');
    expect(fake.docs[0].thinkingTurnLock.token).toBe(lock.token);
    expect(fake.docs[0].thinkingTurnLock.host).toBe(os.hostname());
    const clearCall = update.mock.calls.find((call: any[]) => call[1].$unset)!;
    expect(clearCall[0]['thinkingTurnLock.token']).toBe('6b32244cd7d81ce3ae4127ac');
    await lock.release();
  });

  test('the clear is owner + tenant scoped, so another user\'s conversation is never touched', async () => {
    killMock();
    const fake = useCollection(collection(lockedDoc()));

    await acquireThinkingTurn(context, ID);

    const clearFilter = update.mock.calls.find((call: any[]) => call[1].$unset)![0];
    expect(clearFilter.user).toBe(OWNER);
    expect(clearFilter.$or).toEqual([{ clientKey: 'tenant-a' }, { clientKey: null }]);
    // The orphaned descriptor is gone; the conversation now carries this turn's lock.
    expect(fake.docs[0].thinkingTurnLock.token).not.toBe('6b32244cd7d81ce3ae4127ac');
    expect(fake.docs[0].thinkingTurnLock.workerInstance).not.toBe('6b32226bd7d81ce3ae4122bc');
  });

  test('a live worker is still refused, with the original message and no write', async () => {
    killMock(() => undefined);
    const fake = useCollection(collection(lockedDoc({ thinkingTurnLock: foreignLock({ pid: 4242 }) })));

    const error: any = await acquireThinkingTurn(context, ID).catch((err) => err);

    expect(isThinkingTurnLockError(error)).toBe(true);
    expect(error.code).toBe(CONVERSATION_TURN_BUSY);
    expect(error.message).toMatch(/busy or unavailable; wait for the active turn to finish/);
    expect(error.recoverable).toBe(true);
    expect(error.lockToken).toBe('6b32244cd7d81ce3ae4127ac');
    expect(update.mock.calls.some((call: any[]) => call[1].$unset)).toBe(false);
    expect(fake.docs[0].thinkingTurnLock.token).toBe('6b32244cd7d81ce3ae4127ac');
  });

  test('a provably orphaned lock that could not be cleared refuses with CONVERSATION_LOCKED_ORPHANED', async () => {
    killMock();
    const fake = useCollection(collection(lockedDoc()));
    loseEveryClear(fake);

    const error: any = await acquireThinkingTurn(context, ID).catch((err) => err);

    expect(error.code).toBe(CONVERSATION_LOCKED_ORPHANED);
    expect(error.orphaned).toBe(true);
    expect(error.recoverable).toBe(true);
    expect(error.message).toMatch(/worker is no longer running/);
    expect(error.suggestion).toMatch(/ReactorRecoverThinkingTurn/);
    expect(error.lockToken).toBe('6b32244cd7d81ce3ae4127ac');
    expect(error.details).toMatchObject({ host: os.hostname(), pid: 57324, workerInstance: '6b32226bd7d81ce3ae4122bc' });
    expect(fake.docs[0].thinkingTurnLock.token).toBe('6b32244cd7d81ce3ae4127ac');
  });

  test('a lock held by a live turn of this process is never stolen', async () => {
    const own = thinkingLockDescriptor('own-live-turn');
    const fake = useCollection(collection(lockedDoc({ thinkingTurnLock: own })));

    const error: any = await acquireThinkingTurn(context, ID).catch((err) => err);

    expect(error.code).toBe(CONVERSATION_TURN_BUSY);
    expect(update.mock.calls.some((call: any[]) => call[1].$unset)).toBe(false);
    expect(fake.docs[0].thinkingTurnLock.token).toBe('own-live-turn');
  });

  test('a lock on a remote host is refused without a write', async () => {
    killMock();
    const fake = useCollection(collection(lockedDoc({ thinkingTurnLock: foreignLock({ host: 'another-host' }) })));

    const error: any = await acquireThinkingTurn(context, ID).catch((err) => err);

    expect(error.code).toBe(CONVERSATION_TURN_BUSY);
    expect(update.mock.calls.some((call: any[]) => call[1].$unset)).toBe(false);
    expect(fake.docs[0].thinkingTurnLock.token).toBe('6b32244cd7d81ce3ae4127ac');
  });

  test('the self-heal is logged at WARN so an operator can see the conversation recovered itself', async () => {
    killMock();
    useCollection(collection(lockedDoc()));

    const lock = await acquireThinkingTurn(context, ID);

    expect(context.warn).toHaveBeenCalledWith(
      expect.stringContaining('Cleared an orphaned thinking turn lock'),
      expect.objectContaining({
        chatSessionId: ID,
        lockToken: '6b32244cd7d81ce3ae4127ac',
        pid: 57324,
        proof: 'dead-worker',
      }),
      'thinkingTurnLock.acquireThinkingTurn',
    );
    await lock.release();
  });

  test('an inspection that cannot run still refuses as busy', async () => {
    killMock();
    useCollection(collection(lockedDoc()));
    find.mockImplementation(() => ({ lean: () => ({ exec: async () => { throw new Error('inspection failed'); } }) }));

    const error: any = await acquireThinkingTurn(context, ID).catch((err) => err);

    expect(error.code).toBe(CONVERSATION_TURN_BUSY);
    expect(error.message).toMatch(/busy or unavailable/);
  });
});

// ── Fix 3: the interrupt path ──────────────────────────────────────────────────

describe('interrupt path: release a lock this worker owns but no turn holds', () => {
  test('releases the lock left behind when the unlock write failed', async () => {
    const own = thinkingLockDescriptor('own-leaked-token');
    update.mockReturnValueOnce({ exec: async () => { throw new Error('unlock write failed'); } });
    await expect(releaseThinkingTurn(context, ID, own.token)).rejects.toThrow('unlock write failed');

    update.mockReturnValue({ exec: async () => ({ matchedCount: 1 }) });
    const result = await releaseLeakedThinkingTurn(context, ID, own);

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

    const result = await releaseLeakedThinkingTurn(context, ID, own);

    expect(result.released).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  test.each([
    ['a dead worker', foreignLock()],
    ['a live worker', foreignLock({ pid: 4242 })],
    ['another host', foreignLock({ host: 'another-host' })],
  ])('leaves %s\'s lock to the death-proofed paths', async (_label, lock) => {
    killMock();
    const result = await releaseLeakedThinkingTurn(context, ID, lock);

    expect(result.released).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  test('does nothing when the conversation has no durable lock', async () => {
    const result = await releaseLeakedThinkingTurn(context, ID, undefined);

    expect(result).toEqual({ released: false });
    expect(update).not.toHaveBeenCalled();
  });
});

// ── Fix 4: the refusal is a recoverable response, not "wait" ───────────────────

describe('sendMessage reports the refusal as a recoverable response', () => {
  const service = () => {
    const instance: any = Object.create(Service.prototype);
    instance.context = context;
    instance.sessionLog = jest.fn();
    instance.acquireConversationTurn = jest.fn(async () => () => undefined);
    instance.sendMessageUnlocked = jest.fn(async () => ({ content: 'never' }));
    return instance;
  };

  test('an orphaned lock that cannot be cleared returns CONVERSATION_LOCKED_ORPHANED, not "wait"', async () => {
    killMock();
    const fake = useCollection(collection(lockedDoc()));
    loseEveryClear(fake);

    const response: any = await service().sendMessage({ chatSessionId: ID, message: 'hello', personaId: 'p' });

    expect(response.code).toBe('CONVERSATION_LOCKED_ORPHANED');
    expect(response.recoverable).toBe(true);
    expect(response.suggestion).toMatch(/ReactorRecoverThinkingTurn/);
    expect(response.details).toMatchObject({ lockToken: '6b32244cd7d81ce3ae4127ac' });
    expect(fake.docs[0].thinkingTurnLock.token).toBe('6b32244cd7d81ce3ae4127ac');
  });

  test('a live turn still reports CONVERSATION_PROCESSING with the wait advice', async () => {
    killMock(() => undefined);
    useCollection(collection(lockedDoc({ thinkingTurnLock: foreignLock({ pid: 4242 }) })));

    const response: any = await service().sendMessage({ chatSessionId: ID, message: 'hello', personaId: 'p' });

    expect(response.code).toBe('CONVERSATION_PROCESSING');
    expect(response.message).toMatch(/busy or unavailable; wait for the active turn to finish/);
    expect(response.recoverable).toBe(true);
    expect(response.suggestion).toMatch(/Wait for it to finish/);
  });
});

// ── Fix 2 continued: settings edits heal and proceed ───────────────────────────

describe('thinking settings edits heal a provably orphaned lock', () => {
  const providerService = {
    assertModelAccess: jest.fn(),
    getThinkingProvider: jest.fn(async () => ({ id: 'gateway', providerType: 'openai', models: [{ id: 'm' }] })),
    resolveServiceType: jest.fn(async () => 'openai'),
  };
  const editContext: any = { ...context, getService: () => providerService };

  test('a dead worker lock is cleared before the preference is saved', async () => {
    killMock();
    const fake = useCollection(collection({
      _id: ID,
      user: OWNER,
      clientKey: 'tenant-a',
      processing: false,
      thinkingTurnLock: foreignLock(),
      thinkingPreferences: [],
    }));

    await expect(setThinkingPreference(editContext, ID, 'gateway', 'm', {})).resolves.toBe(true);

    const clearCall = update.mock.calls.find((call: any[]) => call[1].$unset)!;
    expect(clearCall[1]).toEqual({ $unset: { thinkingTurnLock: '' }, $set: { processing: false } });
    expect(clearCall[0]).toMatchObject({ _id: ID, user: OWNER });
    expect(clearCall[0]).not.toHaveProperty('thinkingTurnLock');
    expect(fake.docs[0].thinkingTurnLock).toBeUndefined();

    const saveCall = update.mock.calls.find((call: any[]) => Array.isArray(call[1]))!;
    expect(saveCall[0]).toMatchObject({ thinkingTurnLock: null, processing: { $ne: true } });
    expect(editContext.warn).toHaveBeenCalledWith(
      expect.stringContaining('Cleared an orphaned thinking turn lock'),
      expect.objectContaining({ chatSessionId: ID, lockToken: '6b32244cd7d81ce3ae4127ac', proof: 'dead-worker' }),
      'thinkingPreferences.setThinkingPreference',
    );
  });

  test('a lock that cannot be proved dead still refuses and writes nothing', async () => {
    killMock(() => undefined);
    const fake = useCollection(collection({
      _id: ID,
      user: OWNER,
      clientKey: 'tenant-a',
      processing: false,
      thinkingTurnLock: foreignLock({ pid: 4242 }),
      thinkingPreferences: [{ providerId: 'gateway', modelId: 'm', preference: { effort: 'low' } }],
    }));

    await expect(setThinkingPreference(editContext, ID, 'gateway', 'm', {})).rejects.toThrow('active turn');

    expect(update).not.toHaveBeenCalled();
    expect(fake.docs[0].thinkingTurnLock.token).toBe('6b32244cd7d81ce3ae4127ac');
    expect(fake.docs[0].thinkingPreferences).toHaveLength(1);
  });
});

describe('model-provider edits heal a provably orphaned lock', () => {
  /** The incident's model-selector call: deepseek / deepseek-flash on a locked row. */
  const modelService = () => {
    const instance: any = Object.create(Service.prototype);
    instance.context = context;
    instance.sessionLog = jest.fn();
    instance.resolveModelContextLength = jest.fn(async () => ({
      value: 64000,
      source: 'model-declared',
      authoritative: true,
      providerId: 'deepseek',
      modelId: 'deepseek-flash',
    }));
    return instance;
  };

  test('clears the dead worker descriptor and returns the updated document', async () => {
    killMock();
    const fake = useCollection(collection(lockedDoc()));

    const result = await modelService().setChatModelProvider(ID, 'deepseek-flash', 'deepseek');

    // The edit landed on the conversation the user was looking at — the document
    // really carries the new model now, not a canned return.
    expect(result.modelId).toBe('deepseek-flash');
    expect(result.providerId).toBe('deepseek');
    expect(fake.docs[0].modelId).toBe('deepseek-flash');
    expect(fake.docs[0].thinkingTurnLock).toBeUndefined();
    expect(fake.docs[0].processing).toBe(false);

    const clearCall = update.mock.calls.find((call: any[]) => call[1].$unset)!;
    expect(clearCall[0]).toMatchObject({
      _id: ID,
      user: OWNER,
      'thinkingTurnLock.token': '6b32244cd7d81ce3ae4127ac',
    });
    expect(clearCall[0]).not.toHaveProperty('thinkingTurnLock');
  });

  test('the heal inspects the unlocked scope while the write keeps thinkingTurnLock: null', async () => {
    killMock();
    useCollection(collection(lockedDoc()));

    await modelService().setChatModelProvider(ID, 'deepseek-flash', 'deepseek');

    // The inspection that finds the lock must NOT carry the write's `thinkingTurnLock:
    // null` guard — `{ thinkingTurnLock: null }` matches only a null or absent lock,
    // so it could never see the descriptor that caused the refusal (the B1 defect).
    const inspections = find.mock.calls.filter((call: any[]) => call[1]?.thinkingTurnLock === 1);
    expect(inspections).toHaveLength(1);
    expect(inspections[0][0]).not.toHaveProperty('thinkingTurnLock');
    expect(inspections[0][0]).toMatchObject({ _id: ID, user: OWNER });
    expect(inspections[0][0].$or).toEqual([{ clientKey: 'tenant-a' }, { clientKey: null }]);

    // Every write this method makes keeps the guard so a live turn can never be raced.
    const writes = findOneAndUpdate.mock.calls.map((call: any[]) => call[0]);
    expect(writes.length).toBeGreaterThanOrEqual(2); // the failed attempt and the retry
    for (const filter of writes) expect(filter.thinkingTurnLock).toBeNull();
  });

  test('a lock that cannot be proved dead still refuses, and no write reaches the document', async () => {
    killMock(() => undefined);
    const fake = useCollection(collection(lockedDoc({ thinkingTurnLock: foreignLock({ pid: 4242 }) })));

    await expect(modelService().setChatModelProvider(ID, 'deepseek-flash', 'deepseek'))
      .rejects.toThrow('Chat session with id 0123456789abcdef01234567 not found or you do not have permission to modify it.');

    expect(update).not.toHaveBeenCalled();
    expect(findOneAndUpdate.mock.calls.every((call: any[]) => call[0].thinkingTurnLock === null)).toBe(true);
    expect(fake.docs[0].thinkingTurnLock.token).toBe('6b32244cd7d81ce3ae4127ac');
    expect(fake.docs[0].modelId).toBeUndefined();
  });

  test('a remote-host lock is not healed either', async () => {
    killMock();
    const fake = useCollection(collection(lockedDoc({ thinkingTurnLock: foreignLock({ host: 'another-host' }) })));

    await expect(modelService().setChatModelProvider(ID, 'deepseek-flash', 'deepseek'))
      .rejects.toThrow('not found or you do not have permission to modify it');

    expect(update).not.toHaveBeenCalled();
    expect(fake.docs[0].thinkingTurnLock.host).toBe('another-host');
  });
});
