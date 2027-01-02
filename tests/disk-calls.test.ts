import { assertRejects } from '@std/assert';
import { diskCalls } from './helpers/disk-calls.ts';

Deno.test('a run that never makes the held call fails instead of waiting for it', async () => {
  const folder = await Deno.makeTempDir({ prefix: 'melofon-disk-calls-' });
  const look = async (times: number) => {
    for (let i = 0; i < times; i++) await Deno.stat(folder);
  };
  let disk = diskCalls(folder, 2);
  try {
    await assertRejects(
      () => disk.reachedBy(look(2)),
      Error,
      'over after 2 calls, without call 3',
    );
    await assertRejects(
      () => disk.reachedBy(Promise.reject(new Error('the work fails'))),
      Error,
      'the work fails',
    );
    disk.restore();
    disk = diskCalls(folder, 2);
    const work = look(4);
    await disk.reachedBy(work);
    disk.answer();
    await work;
  } finally {
    disk.restore();
    await Deno.remove(folder, { recursive: true });
  }
});
