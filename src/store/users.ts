import {
  atomic,
  type Engine,
  esc,
  type Queries,
  type Reads,
} from './engine.ts';
import { passwordToken } from '../password-crypto.ts';
import { UserError } from '../user-errors.ts';
import { endUserSessions, ensureSessionRows } from './sessions.ts';
import { deleteHatRecordsForUser } from './hat-data.ts';
import { Buffer } from 'node:buffer';
import {
  createTableRows,
  publishTableRows,
  registerTableRows,
  requireTableRows,
} from './table-rows.ts';
import { createTouches } from './touches.ts';
import { compareEpochMicros } from './timestamp-order.ts';

export interface UserProfile {
  username: string;
  role: 'admin' | 'user';
}

export interface UserRecord extends UserProfile {
  id: string;
  displayName: string;
  email: string | null;
  createdAt: string;
  lastLoginAt: string | null;
  lastAccessAt: string | null;
}

type StoredUser =
  & Omit<UserRecord, 'createdAt' | 'lastLoginAt' | 'lastAccessAt'>
  & {
    createdAt: number;
    lastLoginAt: number | null;
    lastAccessAt: number | null;
  };
type UserRow = StoredUser & { passwordEnc: string; createdOrder: string };
const owners = new WeakMap<Engine, ReturnType<typeof userRows>>();

function userRows(engine: Engine) {
  const rows = createTableRows<UserRow>((row) => row.id);
  async function capture(q: Queries, ids?: string[]) {
    return await q.all<UserRow>(
      `SELECT ${fields}, password_enc AS passwordEnc,
       epoch_us(created_at)::VARCHAR AS createdOrder FROM users${
        ids ? ` WHERE id IN (${ids.map(esc).join(', ') || 'NULL'})` : ''
      } ORDER BY created_at, id`,
    );
  }
  async function load(q: Queries) {
    const next = await capture(q);
    return function loadUsers() {
      rows.load(next);
    };
  }
  const ready = registerTableRows(engine, load);
  async function readyToRead() {
    await ready;
    requireTableRows(engine);
  }
  async function publish(q: Queries, ids: string[]) {
    const next = await capture(q, ids);
    publishTableRows(q, function publishUsers() {
      for (const id of ids) {
        const row = next.find((row) => row.id === id);
        if (!row) rows.remove(id);
        else {
          const access = rows.get(id)?.lastAccessAt;
          rows.put({
            ...row,
            lastAccessAt: access === null || access === undefined
              ? row.lastAccessAt
              : Math.max(access, row.lastAccessAt ?? access),
          });
        }
      }
    });
  }
  const touches = createTouches(engine, (q, id, now) =>
    q.run(
      `UPDATE users SET last_access_at = epoch_ms(greatest(coalesce(epoch_ms(last_access_at), ${now}), ${now})) WHERE id = ${
        esc(id)
      }`,
    ));
  return { rows, readyToRead, publish, touches };
}

function owner(engine: Engine) {
  let value = owners.get(engine);
  if (!value) {
    value = userRows(engine);
    owners.set(engine, value);
  }
  return value;
}

/** Private synchronous projection, used with sessions in one admission step. */
export function committedUser(engine: Engine, id: string): UserRecord | null {
  requireTableRows(engine);
  const row = owner(engine).rows.get(id);
  if (!row) return null;
  const { passwordEnc: _passwordEnc, createdOrder: _createdOrder, ...user } =
    row;
  return userRecord(user);
}

export function requireCommittedCaller(
  engine: Engine,
  caller: string,
  target?: string,
): UserRecord {
  const user = committedUser(engine, caller);
  if (!user || (user.role !== 'admin' && caller !== target)) {
    throw new UserError('forbidden');
  }
  return user;
}

export function publishUsers(engine: Engine, q: Queries, ids: string[]) {
  return owner(engine).publish(q, ids);
}

type NewUser = {
  id: string;
  username: string;
  passwordEnc: string;
  role: UserProfile['role'];
  displayName?: string | null;
  email?: string | null;
};

async function insertUser(q: Queries, input: NewUser) {
  await checkName(q, input.username);
  await q.run(
    `INSERT INTO users (id, name, name_key, password_enc, role, display_name, email, created_at)
    VALUES (${esc(input.id)}, ${esc(input.username)}, ${
      esc(input.username.toLowerCase())
    },
    ${esc(input.passwordEnc)}, ${esc(input.role)},
    ${input.displayName ? esc(input.displayName) : 'NULL'},
    ${input.email ? esc(input.email) : 'NULL'}, now())`,
  );
  return (await readUser(q, input.id))!;
}
const fields =
  `id, name AS username, role, coalesce(display_name, name) AS displayName,
  email, epoch_ms(created_at)::DOUBLE AS createdAt, epoch_ms(last_login_at)::DOUBLE AS lastLoginAt, epoch_ms(last_access_at)::DOUBLE AS lastAccessAt`;
function userRecord(row: StoredUser): UserRecord {
  const iso = (ms: number | null) =>
    ms === null ? null : new Date(ms).toISOString();
  return {
    ...row,
    createdAt: new Date(row.createdAt).toISOString(),
    lastLoginAt: iso(row.lastLoginAt),
    lastAccessAt: iso(row.lastAccessAt),
  };
}

export async function readUser(
  q: Reads,
  id: string,
): Promise<UserRecord | null> {
  const row = (await q.all<StoredUser>(
    `SELECT ${fields} FROM users WHERE id = ${esc(id)}`,
  ))[0];
  return row ? userRecord(row) : null;
}

export async function firstAdminId(q: Queries): Promise<string | null> {
  const rows = await q.all<{ id: string }>(
    "SELECT id FROM users WHERE role = 'admin' ORDER BY created_at, id LIMIT 1",
  );
  return rows[0]?.id ?? null;
}

async function countAdmins(q: Queries): Promise<number> {
  const [{ n }] = await q.all<{ n: number }>(
    "SELECT count(*) AS n FROM users WHERE role = 'admin'",
  );
  return Number(n);
}

async function requireOtherAdmin(q: Queries): Promise<void> {
  if (await countAdmins(q) <= 1) throw new UserError('last_admin');
}

export async function noteLogin(
  engine: Engine,
  q: Queries,
  id: string,
  now: number,
): Promise<void> {
  await q.run(
    `UPDATE users SET last_login_at = epoch_ms(${now}) WHERE id = ${esc(id)}`,
  );
  await publishUsers(engine, q, [id]);
}

export async function requireCaller(
  q: Reads,
  caller: string,
  target?: string,
): Promise<UserRecord> {
  const user = await readUser(q, caller);
  if (!user || (user.role !== 'admin' && caller !== target)) {
    throw new UserError('forbidden');
  }
  return user;
}

async function checkName(
  q: Queries,
  name: string,
  except?: string,
): Promise<void> {
  const rows = await q.all<{ id: string; name: string }>(
    'SELECT id, name FROM users',
  );
  if (
    rows.some((row) =>
      row.id !== except && row.name.toLowerCase() === name.toLowerCase()
    )
  ) {
    throw new UserError('name_taken');
  }
}

/** Preserve all legacy case collisions, with exact-spelling sign-in for each.
 * The earliest account reserves the folded key. Others retain a NULL key until
 * an admin renames them; checkName reserves their folded names too. */
export async function migrateUserNames(q: Queries): Promise<string[]> {
  const rows = await q.all<{ id: string; name: string }>(
    'SELECT id, name FROM users ORDER BY created_at, id',
  );
  const seen = new Set<string>();
  const conflicts: string[] = [];
  for (const row of rows) {
    const key = row.name.toLowerCase();
    if (seen.has(key)) conflicts.push(row.id);
    else {
      seen.add(key);
      await q.run(
        `UPDATE users SET name_key = ${esc(key)} WHERE id = ${esc(row.id)}`,
      );
    }
  }
  return conflicts;
}

/** The old setup path created just one user. Never overwrite a recorded role. */
export async function upgradeUsers(q: Queries): Promise<void> {
  await q.run(`UPDATE users SET role = CASE
    WHEN id = (SELECT id FROM users ORDER BY created_at, id LIMIT 1)
    THEN 'admin' ELSE 'user' END WHERE role IS NULL`);
  await q.run("ALTER TABLE users ALTER COLUMN role SET DEFAULT 'user'");
  const columns = await q.all<{ is_nullable: string }>(
    "SELECT is_nullable FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'role'",
  );
  if (columns[0]?.is_nullable === 'YES') {
    await q.run('ALTER TABLE users ALTER COLUMN role SET NOT NULL');
  }
  // DuckDB rejects SET NOT NULL with an explicit dependent index, even when
  // already NOT NULL. Install the new index only after the role upgrade and
  // avoid re-altering the established constraint on subsequent starts.
  await q.run(
    'CREATE UNIQUE INDEX IF NOT EXISTS users_name_key ON users(name_key)',
  );
}

export async function userIdForName(
  q: Reads,
  username: string,
): Promise<string | null> {
  const sql = `SELECT id FROM users WHERE name = ${esc(username)}`;
  const rows = await q.all<{ id: string }>(sql);
  return rows[0]?.id ?? null;
}

export async function requireUserId(
  q: Reads,
  username: string,
): Promise<string> {
  const id = await userIdForName(q, username);
  if (id === null) throw new Error(`unknown user: ${username}`);
  return id;
}

export function createUsersStore(engine: Engine) {
  const { rows, readyToRead, publish, touches } = owner(engine);
  ensureSessionRows(engine);
  function orderedRows() {
    return rows.all().sort((a, b) =>
      Buffer.compare(Buffer.from(a.username), Buffer.from(b.username)) ||
      Buffer.compare(Buffer.from(a.id), Buffer.from(b.id))
    );
  }
  return {
    async idForName(username: string): Promise<string | null> {
      await readyToRead();
      return rows.all().find((row) => row.username === username)?.id ?? null;
    },
    async profile(username: string): Promise<UserProfile | null> {
      await readyToRead();
      const row = rows.all().find((row) => row.username === username);
      return row ? { username: row.username, role: row.role } : null;
    },
    async profiles(): Promise<UserProfile[]> {
      await readyToRead();
      return orderedRows().map(({ username, role }) => ({ username, role }));
    },
    async count(): Promise<number> {
      await readyToRead();
      return rows.all().length;
    },
    async adminCount(): Promise<number> {
      await readyToRead();
      return rows.all().filter((row) => row.role === 'admin').length;
    },
    createFirstAdmin(input: Omit<NewUser, 'role' | 'email'>) {
      return atomic(engine, async (q) => {
        if (await countAdmins(q) !== 0) throw new UserError('forbidden');
        const user = await insertUser(q, { ...input, role: 'admin' });
        await publish(q, [input.id]);
        return user;
      });
    },
    async byId(id: string) {
      await readyToRead();
      return committedUser(engine, id);
    },
    async get(caller: string, id: string) {
      await readyToRead();
      requireCommittedCaller(engine, caller, id);
      const user = committedUser(engine, id);
      if (!user) throw new UserError('not_found');
      return user;
    },
    async list(caller: string) {
      await readyToRead();
      requireCommittedCaller(engine, caller);
      return orderedRows().map((row) => committedUser(engine, row.id)!);
    },
    create(
      caller: string,
      input: {
        id: string;
        username: string;
        passwordEnc: string;
        role: UserProfile['role'];
        displayName?: string | null;
        email?: string | null;
      },
    ) {
      return atomic(engine, async (q) => {
        await requireCaller(q, caller);
        const user = await insertUser(q, input);
        await publish(q, [input.id]);
        return user;
      });
    },
    update(
      caller: string,
      id: string,
      input: {
        username?: string;
        displayName?: string | null;
        email?: string | null;
        role?: UserProfile['role'];
      },
    ) {
      return atomic(engine, async (q) => {
        const actor = await requireCaller(q, caller, id);
        const target = await readUser(q, id);
        if (!target) throw new UserError('not_found');
        if (
          (input.username !== undefined || input.role !== undefined) &&
          actor.role !== 'admin'
        ) throw new UserError('forbidden');
        if (input.role === 'user' && target.role === 'admin') {
          await requireOtherAdmin(q);
        }
        const changes: string[] = [];
        if (input.username !== undefined) {
          await checkName(q, input.username, id);
          changes.push(
            `name = ${esc(input.username)}`,
            `name_key = ${esc(input.username.toLowerCase())}`,
          );
        }
        if (input.role !== undefined) changes.push(`role = ${esc(input.role)}`);
        if (input.displayName !== undefined) {
          changes.push(
            `display_name = ${
              input.displayName ? esc(input.displayName) : 'NULL'
            }`,
          );
        }
        if (input.email !== undefined) {
          changes.push(`email = ${input.email ? esc(input.email) : 'NULL'}`);
        }
        if (changes.length) {
          await q.run(
            `UPDATE users SET ${changes.join(', ')} WHERE id = ${esc(id)}`,
          );
        }
        await publish(q, [id]);
        return (await readUser(q, id))!;
      });
    },
    delete(id: string, actorId?: string) {
      return atomic(engine, async (q) => {
        if (actorId !== undefined) {
          await requireCaller(q, actorId);
          if (actorId === id) throw new UserError('forbidden');
        }
        const target = await readUser(q, id);
        if (!target) throw new UserError('not_found');
        if (target.role === 'admin') await requireOtherAdmin(q);

        const sessionIds = await endUserSessions(engine, q, id);
        const hatRecords = await deleteHatRecordsForUser(q, id);
        const owned = `user_id = ${esc(id)}`;
        const appReports = await q.all(
          `DELETE FROM now_playing WHERE ${owned} RETURNING client`,
        );
        await q.run(`DELETE FROM playlist_tracks WHERE playlist_id IN (
          SELECT id FROM playlists WHERE ${owned}
        )`);
        for (
          const table of [
            'user_preferences',
            'listens',
            'stars',
            'star_events',
            'ratings',
            'playlists',
            'play_queues',
            'play_queue_versions',
            'bookmarks',
            'podcast_progress',
            'client_players',
            'shares',
          ]
        ) {
          await q.run(`DELETE FROM ${table} WHERE ${owned}`);
        }
        await q.run(`DELETE FROM users WHERE id = ${esc(id)}`);
        await publish(q, [id]);
        return { sessionIds, hatRecords, hadAppReports: appReports.length > 0 };
      });
    },
    async credentials(identity: { username: string } | { id: string }) {
      await readyToRead();
      // One identical projection for present/absent identities. Exact spelling
      // preserves access to each legacy case-colliding account.
      const ordered = rows.all().sort((a, b) =>
        compareEpochMicros(a.createdOrder, b.createdOrder) ||
        Buffer.compare(Buffer.from(a.id), Buffer.from(b.id))
      );
      const row = 'id' in identity
        ? ordered.find((r) => r.id === identity.id)
        : ordered.find((r) => r.username === identity.username) ??
          ordered.find((r) =>
            r.username.toLowerCase() === identity.username.toLowerCase()
          );
      if (!row) return null;
      const { passwordEnc, createdOrder: _createdOrder, ...user } = row;
      return { user: userRecord(user), passwordEnc };
    },
    setPassword(
      caller: string,
      id: string,
      passwordEnc: string,
      expected?: string,
    ) {
      return atomic(engine, async (q) => {
        await requireCaller(q, caller, id);
        const target = await readUser(q, id);
        if (!target) throw new UserError('not_found');
        if (caller === id) {
          const row = (await q.all<{ password_enc: string }>(
            `SELECT password_enc FROM users WHERE id = ${esc(id)}`,
          ))[0];
          if (expected === undefined || row.password_enc !== expected) {
            throw new UserError('invalid_credentials');
          }
        }
        await q.run(
          `UPDATE users SET password_enc = ${esc(passwordEnc)} WHERE id = ${
            esc(id)
          }`,
        );
        const ids = await endUserSessions(engine, q, id);
        await publish(q, [id]);
        return ids;
      });
    },
    async noteAccess(id: string, now: number, intervalMs: number) {
      await readyToRead();
      const row = rows.get(id);
      if (
        !row || (row.lastAccessAt !== null &&
          (now <= row.lastAccessAt || now - row.lastAccessAt < intervalMs))
      ) return;
      rows.put({ ...row, lastAccessAt: now });
      touches.accept(id, now);
    },
    seedFirst(id: string, name: string, passwordEnc: string): Promise<void> {
      return atomic(engine, async (q) => {
        const rows = await q.all<{ n: number }>(
          'SELECT count(*) AS n FROM users',
        );
        if (Number(rows[0]?.n ?? 0) > 0) return;
        await q.run(
          `INSERT INTO users (id, name, password_enc, created_at, role, name_key) VALUES (${
            esc(id)
          }, ${esc(name)}, ${esc(passwordEnc)}, now(), 'admin', ${
            esc(name.toLowerCase())
          })`,
        );
        await publish(q, [id]);
      });
    },
    async passwordForName(username: string): Promise<string | null> {
      await readyToRead();
      return rows.all().find((row) => row.username === username)?.passwordEnc ??
        null;
    },
    passwordToken(passwordAndSalt: string): Promise<string> {
      // Compatibility for existing consumers; pure TypeScript, no SQL slot.
      return Promise.resolve(passwordToken(passwordAndSalt));
    },
  };
}
