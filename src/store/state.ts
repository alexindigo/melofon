import { atomic, type Engine, esc, type Queries } from './engine.ts';
import { Buffer } from 'node:buffer';
import {
  committedUser,
  createUsersStore,
  firstAdminId,
  readUser,
  requireCaller,
} from './users.ts';
import { SettingsError } from '../settings-errors.ts';
import {
  type SettingsSchema,
  SettingsValidationError,
} from '../settings-schema.ts';
import {
  createTableRows,
  registerTableRows,
  requireTableRows,
  tableRowsReady,
} from './table-rows.ts';

type ReferenceSchema = Pick<SettingsSchema, 'reference' | 'seed'>;

export interface StateValue {
  value: string | null;
  revision: number;
}
export interface StoredSetting extends StateValue {
  key: string;
  writeOnly: boolean;
}
export interface StateChange {
  key: string;
  value: string | null;
  revision?: number;
  writeOnly: boolean;
  reference?: 'user';
}
interface SettingRow extends StoredSetting {
  declared: boolean;
}
function compareSettingKeys(a: SettingRow, b: SettingRow): number {
  return Buffer.compare(Buffer.from(a.key), Buffer.from(b.key));
}

/** A null value is a reset tombstone; keep revision and declaration metadata. */
export async function migrateSettings(q: Queries): Promise<void> {
  await q.run('ALTER TABLE state RENAME TO state_before_settings');
  await q.run(`CREATE TABLE state (
    key VARCHAR PRIMARY KEY, value VARCHAR, revision BIGINT DEFAULT 0,
    declared BOOLEAN DEFAULT false, write_only BOOLEAN DEFAULT false)`);
  await q.run(`INSERT INTO state (key, value, revision, declared)
    SELECT key, value, revision, declared FROM state_before_settings`);
  await q.run('DROP TABLE state_before_settings');
}

async function write(q: Queries, change: StateChange, declared = true) {
  if (
    change.reference === 'user' && change.value !== null &&
    !await readUser(q, change.value)
  ) {
    throw new SettingsValidationError(`${change.key}: unknown user id`);
  }
  await q.run(`INSERT INTO state (key, value, revision, declared, write_only)
    VALUES (${esc(change.key)}, ${
    change.value === null ? 'NULL' : esc(change.value)
  }, 1, ${declared}, ${change.writeOnly})
    ON CONFLICT (key) DO UPDATE SET value = excluded.value,
    revision = state.revision + 1, declared = state.declared OR excluded.declared,
    write_only = state.write_only OR excluded.write_only`);
}
export class StateRevisionError extends Error {
  constructor(readonly expected: number, readonly actual: number) {
    super(`stale setting revision: expected ${expected}, current ${actual}`);
    this.name = 'StateRevisionError';
  }
}
async function read(q: Queries, key: string): Promise<StateValue> {
  const rows = await q.all<{ value: string; revision: number }>(
    `SELECT value, revision FROM state WHERE key = ${esc(key)}`,
  );
  return {
    value: rows[0]?.value ?? null,
    revision: Number(rows[0]?.revision ?? 0),
  };
}

export function createStateStore(engine: Engine) {
  createUsersStore(engine);
  const rows = createTableRows<SettingRow>((row) => row.key);
  async function readRows(q: Queries, keys?: string[]): Promise<SettingRow[]> {
    const where = keys
      ? ` WHERE key IN (${keys.map(esc).join(', ') || 'NULL'})`
      : '';
    return (await q.all<SettingRow>(
      `SELECT key, value, revision, declared, write_only AS writeOnly FROM state${where} ORDER BY key`,
    )).map((row) => ({ ...row, revision: Number(row.revision) }));
  }
  async function load(q: Queries): Promise<() => void> {
    const next = await readRows(q);
    return function publishLoadedSettings() {
      rows.load(next);
    };
  }
  const ready = registerTableRows(engine, load);
  async function readyToRead(): Promise<void> {
    await ready;
    requireTableRows(engine);
  }
  async function publish(q: Queries, keys: string[]): Promise<void> {
    const changed = await readRows(q, keys);
    q.afterCommit(function publishSettings() {
      for (const row of changed) rows.put(row);
    });
  }
  function value(key: string): StateValue {
    const row = rows.get(key);
    return { value: row?.value ?? null, revision: row?.revision ?? 0 };
  }
  function orderedRows(): SettingRow[] {
    return rows.all().sort(compareSettingKeys);
  }
  return {
    async snapshot(): Promise<StoredSetting[]> {
      await readyToRead();
      return orderedRows().map(({ declared: _declared, ...row }) => row);
    },
    change: (
      caller: string,
      changes: StateChange[],
    ): Promise<StoredSetting[]> =>
      atomic(engine, async (q) => {
        await requireCaller(q, caller);
        const revisions: Record<string, number> = {};
        let conflict = false;
        for (const change of changes) {
          const current = await read(q, change.key);
          revisions[change.key] = current.revision;
          if (
            change.revision !== undefined &&
            change.revision !== current.revision
          ) conflict = true;
        }
        if (conflict) {
          throw new SettingsError(
            'revision_conflict',
            'Stale setting revision',
            undefined,
            revisions,
          );
        }
        const result: StoredSetting[] = [];
        for (const change of changes) {
          try {
            await write(q, change);
          } catch (error) {
            if (error instanceof SettingsValidationError) {
              throw new SettingsError(
                'invalid_value',
                error.message,
                change.key,
                undefined,
                undefined,
                'value',
              );
            }
            throw error;
          }
          const row = (await q.all<{ writeOnly: boolean }>(
            `SELECT write_only AS writeOnly FROM state WHERE key = ${
              esc(change.key)
            }`,
          ))[0];
          result.push({
            key: change.key,
            value: change.value,
            revision: revisions[change.key] + 1,
            writeOnly: row.writeOnly,
          });
        }
        await publish(q, changes.map((change) => change.key));
        return result;
      }),
    async get(key: string): Promise<string | null> {
      await readyToRead();
      return value(key).value;
    },
    async getWithRevision(key: string): Promise<StateValue> {
      await readyToRead();
      return value(key);
    },
    async userReference(
      key: string,
    ): Promise<{ id: string; username: string } | null> {
      await readyToRead();
      await tableRowsReady(engine);
      const selected = value(key).value;
      if (selected === null) return null;
      const user = committedUser(engine, selected);
      return user === null ? null : { id: user.id, username: user.username };
    },
    markDeclared: (
      key: string,
      writeOnly = false,
      schema: ReferenceSchema = {},
    ) =>
      atomic(engine, async (q): Promise<StoredSetting | null> => {
        await q.run(
          `UPDATE state SET declared = true, write_only = write_only OR ${writeOnly} WHERE key = ${
            esc(key)
          }`,
        );
        let seeded: StoredSetting | null = null;
        if (schema.reference === 'user' && schema.seed === 'firstAdmin') {
          const current = await read(q, key);
          if (current.value === null && current.revision === 0) {
            const value = await firstAdminId(q);
            if (value !== null) {
              await write(q, {
                key,
                value,
                writeOnly,
                reference: schema.reference,
              });
              seeded = { key, value, revision: 1, writeOnly };
            }
          }
        }
        await publish(q, [key]);
        return seeded;
      }),
    set(
      key: string,
      value: string,
      options: {
        expectedRevision?: number;
        declared?: boolean;
        writeOnly?: boolean;
        reference?: 'user';
      } = {},
    ): Promise<void> {
      return atomic(engine, async (q) => {
        if (options.expectedRevision !== undefined) {
          if (
            !Number.isSafeInteger(options.expectedRevision) ||
            options.expectedRevision < 0
          ) {
            throw new Error(
              'expectedRevision must be a non-negative safe integer',
            );
          }
          const current = await read(q, key);
          if (current.revision !== options.expectedRevision) {
            throw new StateRevisionError(
              options.expectedRevision,
              current.revision,
            );
          }
        }
        await write(
          q,
          {
            key,
            value,
            writeOnly: options.writeOnly === true,
            reference: options.reference,
          },
          options.declared === true,
        );
        await publish(q, [key]);
      });
    },
    seedIfUnset(
      key: string,
      value: string,
      declared = false,
      writeOnly = false,
      reference?: 'user',
    ): Promise<boolean> {
      return atomic(engine, async (q) => {
        const current = await read(q, key);
        if (current.value !== null || current.revision !== 0) return false;
        await write(q, { key, value, writeOnly, reference }, declared);
        await publish(q, [key]);
        return true;
      });
    },
    async list(
      activeDeclarations: string[] = [],
    ): Promise<Record<string, string>> {
      await readyToRead();
      return Object.fromEntries(
        orderedRows()
          .filter((row) =>
            row.value !== null && !row.writeOnly &&
            (!row.declared || activeDeclarations.includes(row.key))
          )
          .map((row) => [row.key, row.value!]),
      );
    },
  };
}
