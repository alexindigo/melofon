import { type Engine, openEngine } from '../../src/store/engine.ts';
import { restored } from './prepared.ts';
import { reloadTableRows } from '../../src/store/table-rows.ts';

async function build(dir: string) {
  const engine = await openEngine(dir);
  const run = (sql: string) => engine.exclusive((q) => q.run(sql));
  try {
    await run(
      "INSERT INTO users (id, name, password_enc, created_at) VALUES ('u', 'alice', 'encrypted', now()), ('v', 'bob', 'other', now())",
    );
    await run("INSERT INTO artists (id, name) VALUES ('artist', 'Artist')");
    await run(
      "INSERT INTO albums (id, name, album_artist_id, artist_kind, folder_name) VALUES ('album', 'Album', 'artist', 'tagged', 'Music')",
    );
    await run(
      "INSERT INTO files (id, path, album_id, artist_id) VALUES ('song', '/song', 'album', 'artist')",
    );
  } finally {
    await engine.close();
  }
}

/** Real engine with a one-shot commit fault, to observe rollback at consumers. */
export async function domainFixture<T>(factory: (engine: Engine) => T) {
  const dir = await restored('domain', build, 'melofon-store-');
  const engine = await openEngine(dir);
  let failCommit = false;
  const observed: Engine = {
    ...engine,
    exclusive: (fn) =>
      engine.exclusive((q) =>
        fn({
          ...q,
          run(sql) {
            if (failCommit && sql === 'COMMIT') {
              failCommit = false;
              return Promise.reject(new Error('injected commit failure'));
            }
            return q.run(sql);
          },
        })
      ),
  };
  const all = <R = Record<string, unknown>>(sql: string) =>
    engine.exclusive((q) => q.all<R>(sql));
  const run = (sql: string) =>
    engine.exclusive(async (q) => {
      await q.run(sql);
      await reloadTableRows(observed, q);
    });
  return {
    domain: factory(observed),
    all,
    run,
    failCommit: () => {
      failCommit = true;
    },
    async close() {
      await engine.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}
