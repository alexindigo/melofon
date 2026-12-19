import { atomic, type Engine, esc, type Queries } from './engine.ts';
import { readUser, requireCaller } from './users.ts';
import { UserError } from '../user-errors.ts';

export type ApiKeyLevel = 'readonly' | 'full' | 'admin';

export interface ApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  level: ApiKeyLevel;
  createdAtMs: number;
  lastUsedAtMs: number | null;
  expiresAtMs: number | null;
}

const fields = `id, name, prefix, level,
  epoch_ms(created_at)::DOUBLE AS createdAtMs,
  epoch_ms(last_used_at)::DOUBLE AS lastUsedAtMs,
  epoch_ms(expires_at)::DOUBLE AS expiresAtMs`;

export async function endUserApiKeys(q: Queries, userId: string) {
  const rows = await q.all<{ id: string }>(
    `DELETE FROM api_keys WHERE user_id = ${esc(userId)} RETURNING id`,
  );
  return rows.map((row) => row.id);
}

export function createApiKeysStore(engine: Engine) {
  return {
    create(userId: string, apiKey: ApiKeyRecord, keyHash: string) {
      return atomic(engine, async (q) => {
        const user = await requireCaller(q, userId, userId);
        if (apiKey.level === 'admin' && user.role !== 'admin') {
          throw new UserError('forbidden');
        }
        await q.run(
          `INSERT INTO api_keys (id, user_id, name, prefix, key_hash, level, created_at, expires_at)
          VALUES (${esc(apiKey.id)}, ${esc(userId)}, ${esc(apiKey.name)},
            ${esc(apiKey.prefix)}, ${esc(keyHash)}, ${esc(apiKey.level)},
            epoch_ms(${apiKey.createdAtMs}::BIGINT), ${
            apiKey.expiresAtMs === null
              ? 'NULL'
              : `epoch_ms(${apiKey.expiresAtMs}::BIGINT)`
          })`,
        );
        return { user, apiKey };
      });
    },
    authenticate(
      keyHash: string,
      now: number,
      intervalMs: number,
      touch: boolean,
    ) {
      return atomic(engine, async (q) => {
        const row = (await q.all<ApiKeyRecord & { userId: string }>(
          `SELECT ${fields}, user_id AS userId FROM api_keys WHERE key_hash = ${
            esc(keyHash)
          }`,
        ))[0];
        if (!row) return { auth: null, ended: null };
        const { userId, ...apiKey } = row;
        const user = await readUser(q, userId);
        if (
          !user || (apiKey.expiresAtMs !== null && now >= apiKey.expiresAtMs)
        ) {
          await q.run(`DELETE FROM api_keys WHERE id = ${esc(apiKey.id)}`);
          return { auth: null, ended: { userId, keyIds: [apiKey.id] } };
        }
        if (
          touch && (apiKey.lastUsedAtMs === null ||
            now - apiKey.lastUsedAtMs >= intervalMs)
        ) {
          await q.run(
            `UPDATE api_keys SET last_used_at = epoch_ms(${now}::BIGINT) WHERE id = ${
              esc(apiKey.id)
            }`,
          );
          apiKey.lastUsedAtMs = now;
        }
        return { auth: { user, apiKey }, ended: null };
      });
    },
    list(userId: string, caller = userId) {
      return engine.exclusive(async (q) => {
        const actor = await requireCaller(q, caller, userId);
        const user = caller === userId ? actor : await readUser(q, userId);
        if (!user) throw new UserError('not_found');
        const keys = await q.all<ApiKeyRecord>(
          `SELECT ${fields} FROM api_keys WHERE user_id = ${
            esc(userId)
          } ORDER BY created_at, id`,
        );
        return { user, keys };
      });
    },
    revoke(caller: string, userId: string, id: string) {
      return atomic(engine, async (q) => {
        await requireCaller(q, caller, userId);
        const rows = await q.all<{ id: string }>(
          `DELETE FROM api_keys WHERE user_id = ${esc(userId)} AND id = ${
            esc(id)
          } RETURNING id`,
        );
        if (!rows.length) throw new UserError('not_found');
        return { userId, keyIds: [id] };
      });
    },
  };
}
