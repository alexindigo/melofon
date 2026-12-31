import {
  atomic,
  type Engine,
  esc,
  type Queries,
  type Reads,
} from './engine.ts';
import {
  committedUser,
  createUsersStore,
  noteLogin,
  readUser,
  requireCaller,
  requireCommittedCaller,
} from './users.ts';
import { UserError } from '../user-errors.ts';
import { Buffer } from 'node:buffer';
import { compareEpochMicros } from './timestamp-order.ts';
import {
  createTableRows,
  publishTableRows,
  registerTableRows,
  requireTableRows,
  tableRowsReady,
} from './table-rows.ts';
import { createTouches } from './touches.ts';

export interface SessionRecord {
  id: string;
  userId: string;
  deviceName: string;
  userAgent: string;
  createdAt: string;
  lastUsedAt: string;
}
const fields =
  `id, user_id AS userId, device_name AS deviceName, user_agent AS userAgent,
  epoch_ms(created_at)::DOUBLE AS createdAt, epoch_ms(last_used_at)::DOUBLE AS lastUsedAt`;
type StoredSession = Omit<SessionRecord, 'createdAt' | 'lastUsedAt'> & {
  createdAt: number;
  lastUsedAt: number;
};
type SessionRow = StoredSession & { keyHash: string; createdOrder: string };
const owners = new WeakMap<Engine, ReturnType<typeof sessionRows>>();

function sessionRows(engine: Engine) {
  const rows = createTableRows<SessionRow>((row) => row.id);
  const keys = new Map<string, string>();
  const expired = new Set<string>();
  function put(row: SessionRow) {
    if (expired.has(row.id)) return;
    const previous = rows.get(row.id);
    if (previous) keys.delete(previous.keyHash);
    rows.put(row);
    keys.set(row.keyHash, row.id);
  }
  function remove(id: string) {
    const row = rows.get(id);
    if (row) keys.delete(row.keyHash);
    rows.remove(id);
  }
  async function capture(q: Queries, ids?: string[]) {
    return await q.all<SessionRow>(
      `SELECT ${fields}, key_hash AS keyHash,
       epoch_us(created_at)::VARCHAR AS createdOrder FROM sessions${
        ids ? ` WHERE id IN (${ids.map(esc).join(', ') || 'NULL'})` : ''
      }`,
    );
  }
  async function load(q: Queries) {
    const next = await capture(q);
    return function loadSessions() {
      rows.load([]);
      keys.clear();
      for (const row of next) put(row);
    };
  }
  const ready = registerTableRows(engine, load);
  async function publish(q: Queries, ids: string[]) {
    const next = await capture(q, ids);
    publishTableRows(q, function publishSessions() {
      for (const id of ids) {
        const row = next.find((row) => row.id === id);
        if (!row) remove(id);
        else {
          const previous = rows.get(id);
          put({
            ...row,
            lastUsedAt: Math.max(
              row.lastUsedAt,
              previous?.lastUsedAt ?? row.lastUsedAt,
            ),
          });
        }
      }
    });
  }
  const touches = createTouches(
    engine,
    (q, id, now) =>
      q.run(
        `UPDATE sessions SET last_used_at = epoch_ms(greatest(epoch_ms(last_used_at), ${now})) WHERE id = ${
          esc(id)
        }`,
      ),
  );
  function expire(row: SessionRow) {
    expired.add(row.id);
    remove(row.id);
    // Retain this accepted delete until its row is gone, without delaying
    // refusal. A process kill before persistence still leaves last_used_at
    // expired on reopen while the idle-expiry policy remains the same.
    engine.retainWrite(async function deleteExpiredSession(q) {
      await q.run(`DELETE FROM sessions WHERE id = ${esc(row.id)}`);
      q.afterCommit(function releaseExpiredSession() {
        expired.delete(row.id);
      });
    });
  }
  return { rows, keys, put, remove, ready, publish, touches, expire };
}
function owner(engine: Engine) {
  let value = owners.get(engine);
  if (!value) {
    value = sessionRows(engine);
    owners.set(engine, value);
  }
  return value;
}
export function ensureSessionRows(engine: Engine): void {
  owner(engine);
}
function sessionRecord(row: StoredSession): SessionRecord {
  return {
    ...row,
    createdAt: new Date(row.createdAt).toISOString(),
    lastUsedAt: new Date(row.lastUsedAt).toISOString(),
  };
}

/** Shared transaction primitive: sessions.ts remains the sole sessions writer. */
export async function endUserSessions(
  engine: Engine,
  q: Queries,
  userId: string,
): Promise<string[]> {
  const rows = await q.all<{ id: string }>(
    `DELETE FROM sessions WHERE user_id = ${esc(userId)} RETURNING id`,
  );
  const ids = rows.map((r) => r.id);
  await owner(engine).publish(q, ids);
  return ids;
}

export function createSessionsStore(engine: Engine) {
  createUsersStore(engine);
  const snapshot = owner(engine);
  async function readyToRead() {
    await tableRowsReady(engine);
    requireTableRows(engine);
  }
  return {
    create(
      input: {
        id: string;
        userId: string;
        keyHash: string;
        deviceName: string;
        userAgent: string;
        now: number;
      },
      passwordEnc?: string,
    ) {
      return atomic(engine, async (q) => {
        if (!await readUser(q, input.userId)) throw new UserError('not_found');
        if (passwordEnc !== undefined) {
          const current = (await q.all<{ password_enc: string }>(
            `SELECT password_enc FROM users WHERE id = ${esc(input.userId)}`,
          ))[0];
          if (current.password_enc !== passwordEnc) {
            throw new UserError('invalid_credentials');
          }
        }
        await q.run(
          `INSERT INTO sessions
          (id, user_id, key_hash, device_name, user_agent, created_at, last_used_at)
          VALUES (${esc(input.id)}, ${esc(input.userId)}, ${esc(input.keyHash)},
          ${esc(input.deviceName)}, ${
            esc(input.userAgent)
          }, epoch_ms(${input.now}), epoch_ms(${input.now}))`,
        );
        // Native sign-in alone passes the verified credential version. Session
        // creation and the login timestamp cannot get separated by a reset.
        if (passwordEnc !== undefined) {
          await noteLogin(engine, q, input.userId, input.now);
        }
        await snapshot.publish(q, [input.id]);
        return sessionRecord(
          (await q.all<StoredSession>(
            `SELECT ${fields} FROM sessions WHERE id = ${esc(input.id)}`,
          ))[0],
        );
      });
    },
    async authenticate(
      keyHash: string,
      now: number,
      idleMs: number,
      intervalMs: number,
      touch = true,
    ) {
      await readyToRead();
      // No await between session, current user, expiry and activity admission.
      const id = snapshot.keys.get(keyHash);
      const row = id === undefined ? undefined : snapshot.rows.get(id);
      if (!row) return { auth: null, ended: null };
      const user = committedUser(engine, row.userId);
      if (!user || (idleMs > 0 && now - row.lastUsedAt >= idleMs)) {
        snapshot.expire(row);
        return {
          auth: null,
          ended: { userId: row.userId, sessionIds: [row.id] },
        };
      }
      if (touch && now > row.lastUsedAt && now - row.lastUsedAt >= intervalMs) {
        snapshot.put({ ...row, lastUsedAt: now });
        snapshot.touches.accept(row.id, now);
      }
      return { auth: { user, sessionId: row.id }, ended: null };
    },
    async list(userId: string, caller?: string) {
      await readyToRead();
      if (caller !== undefined) requireCommittedCaller(engine, caller, userId);
      return snapshot.rows.all().filter((row) => row.userId === userId)
        .sort((a, b) =>
          compareEpochMicros(a.createdOrder, b.createdOrder) ||
          Buffer.compare(Buffer.from(a.id), Buffer.from(b.id))
        )
        .map(({ keyHash: _keyHash, createdOrder: _createdOrder, ...row }) =>
          sessionRecord(row)
        );
    },
    async playbackCapabilities(caller: string, id: string) {
      await readyToRead();
      // An expired sign-in is gone here before its row is.
      if (!snapshot.rows.get(id)) throw new UserError('not_found');
      return await engine.read(async (q) =>
        (await ownedSession(q, caller, id)).capabilities
      );
    },
    replacePlaybackCapabilities(caller: string, id: string, value: string) {
      return atomic(engine, async (q) => {
        await ownedSession(q, caller, id);
        await q.run(
          `UPDATE sessions SET playback_capabilities = ${
            esc(value)
          } WHERE id = ${esc(id)}`,
        );
      });
    },
    revoke(caller: string, id: string) {
      return atomic(engine, async (q) => {
        const row = (await q.all<{ userId: string }>(
          `SELECT user_id AS userId FROM sessions WHERE id = ${esc(id)}`,
        ))[0];
        if (!row) {
          if (!await readUser(q, caller)) throw new UserError('forbidden');
          throw new UserError('not_found');
        }
        await requireCaller(q, caller, row.userId);
        await q.run(`DELETE FROM sessions WHERE id = ${esc(id)}`);
        await snapshot.publish(q, [id]);
        return { userId: row.userId, sessionIds: [id] };
      });
    },
    revokeAll(userId: string, caller?: string) {
      return atomic(engine, async (q) => {
        if (caller !== undefined) await requireCaller(q, caller, userId);
        return endUserSessions(engine, q, userId);
      });
    },
    revokeOwn(caller: string, id: string) {
      return atomic(engine, async (q) => {
        const deleted = await q.all<{ id: string }>(
          `DELETE FROM sessions WHERE user_id = ${esc(caller)} AND id = ${
            esc(id)
          } RETURNING id`,
        );
        if (deleted.length === 0) throw new UserError('not_found');
        await snapshot.publish(q, [id]);
        return { userId: caller, sessionIds: [id] };
      });
    },
  };
}

async function ownedSession(q: Reads, caller: string, id: string) {
  const row = (await q.all<{ userId: string; capabilities: string | null }>(
    `SELECT user_id AS userId, playback_capabilities AS capabilities
    FROM sessions WHERE id = ${esc(id)}`,
  ))[0];
  if (!row) throw new UserError('not_found');
  if (row.userId !== caller) throw new UserError('forbidden');
  return row;
}
