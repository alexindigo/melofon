import { assert, assertEquals } from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import { scanLibrary } from '../src/scan.ts';
import { openStore } from '../src/store/index.ts';
import { tagged } from './helpers/tagged.ts';

Deno.test('a scan lets others in while it checks the tags of its songs', async () => {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'scan-turns-' }),
  );
  const store = await openStore(`${dir}/data`);
  let others: ReturnType<typeof setInterval> | undefined;
  try {
    const songs = 120;
    await Deno.mkdir(`${dir}/music`);
    for (let i = 0; i < songs; i++) {
      await tagged(`${dir}/music/${i}.mp3`, {
        TIT2: `Song ${i}`,
        TPE1: 'Artist',
        TALB: 'Album',
      });
    }
    await createLibraries(store).add('Music', `${dir}/music`);
    // Both sides of the loop over the songs. None of them has anything to fix,
    // so the scan itself asks nobody for anything in between.
    let turns = 0;
    let between: number | undefined;
    const { openLocal, reconcileLocal } = store.candidates;
    store.candidates.openLocal = async (...args) => {
      const open = await openLocal(...args);
      if (args[0] === 'lyrics') others = setInterval(() => turns++, 0);
      return open;
    };
    store.candidates.reconcileLocal = (...args) => {
      if (args[0] === 'lyrics') between ??= turns;
      return reconcileLocal(...args);
    };
    assertEquals((await scanLibrary(store)).files, songs);
    assert(between! >= 5, `others had ${between} turns`);
  } finally {
    clearInterval(others);
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
