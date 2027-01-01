import { assertEquals, assertStringIncludes } from '@std/assert';
import type { Log } from '../src/logging.ts';
import { rawSql } from '../src/store/testing.ts';
import { eventually, lookupPlugin } from './helpers/lookup.ts';
import {
  type LookupLibrary,
  lookupLibrary,
  sourceManifest,
} from './helpers/lookup-library.ts';

/** A library with one song and one plugin of this code, the failures which are
 * logged, and what the plugin was at each of them. */
async function running(
  code: string,
  run: (
    f: LookupLibrary,
    runner: Awaited<ReturnType<LookupLibrary['start']>>,
    failures: string[],
    failedAs: unknown[],
  ) => Promise<void>,
) {
  const f = await lookupLibrary();
  try {
    await f.song('Artist/Album/One.mp3');
    await f.scan();
    await lookupPlugin(`${f.dir}/lookups`, code, 'fixture', sourceManifest());
    const failures: string[] = [];
    const failedAs: unknown[] = [];
    let state: unknown;
    const log: Log = {
      event(id, facts) {
        if (id === 'lookup_lifecycle') {
          state = (facts as { state: unknown }).state;
        }
        if (id === 'lookup_failed') {
          failures.push(String((facts as { error: unknown }).error));
          failedAs.push(state);
        }
      },
    };
    await run(f, await f.start(undefined, log), failures, failedAs);
  } finally {
    await f.close();
  }
}
const jobs = (f: LookupLibrary) =>
  rawSql(f.store).all<{ state: string; attempts: number }>(
    'SELECT DISTINCT state, attempts FROM lookup_jobs ORDER BY state',
  );
const starting = 'await new Promise(() => {});';

for (const loading of [false, true]) {
  Deno.test(
    `lookups: a stop while a plugin starts is no failure, ${
      loading ? 'its code loading' : 'before its worker exists'
    }`,
    () =>
      running(starting, async (f, runner, failures) => {
        const [host] = runner.hosts;
        if (loading) await eventually(() => host.generation !== undefined);
        assertEquals(host.state, 'starting');
        await f.stop();
        assertEquals(host.state, 'disabled');
        assertEquals(failures, []);
      }),
  );
}

Deno.test('lookups: a plugin which is switched off while it starts has not failed', () =>
  running(starting, async (f, runner, failures) => {
    const [host] = runner.hosts;
    await eventually(() => host.generation !== undefined);
    await f.state.set('lookups.plugin.fixture.enabled', 'false');
    await eventually(() => host.state === 'disabled');
    assertEquals(failures, []);
  }));

Deno.test('lookups: a job which a stop ends has not failed and is kept', () =>
  running(
    `const never = () => new Promise(() => {});
    export default { cover: never, photo: never, words: never, more: never };`,
    async (f, _runner, failures) => {
      await eventually(async () =>
        (await jobs(f)).some((job) => job.state === 'active')
      );
      await f.stop();
      assertEquals(await jobs(f), [{ state: 'waiting', attempts: 0 }]);
      assertEquals(failures, []);
    },
  ));

Deno.test('lookups: a plugin which fails is a failure, at its start and in a job', async () => {
  await running(
    `throw new Error('broken plugin');`,
    async (_f, _runner, failures, failedAs) => {
      await eventually(() => failures.length > 0);
      assertStringIncludes(failures[0], 'broken plugin');
      // Not what it is now: its next job starts it again.
      assertEquals(failedAs[0], 'failed');
    },
  );
  await running(
    `const fail = () => { throw new Error('broken answer'); };
    export default { cover: fail, photo: fail, words: fail, more: fail };`,
    async (f, _runner, failures) => {
      await eventually(async () => {
        const all = await jobs(f);
        return all.length > 0 && all.every((job) => job.state === 'failed');
      });
      assertStringIncludes(failures[0], 'broken answer');
    },
  );
});
