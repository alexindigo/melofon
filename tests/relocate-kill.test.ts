import { assert, assertEquals } from '@std/assert';
import { createMedia } from '../src/media.ts';
import { scanLibrary } from '../src/scan.ts';
import { openStore } from '../src/store/index.ts';
import {
  belongings,
  engineFor,
  places,
  relocationLibrary,
  tree,
} from './helpers/relocation-library.ts';

/** Runs the move in a process of its own. Null: it was killed. */
async function move(dir: string, at = 0, taken = ''): Promise<number | null> {
  const { signal, success, stdout, stderr } = await new Deno.Command(
    Deno.execPath(),
    {
      args: [
        'run',
        '--frozen',
        '--cached-only',
        '--allow-all',
        'tests/fixtures/relocation-kill.ts',
        dir,
        String(at),
        taken,
      ],
      stdout: 'piped',
      stderr: 'piped',
    },
  ).output();
  if (signal === 'SIGKILL') return null;
  assert(success, new TextDecoder().decode(stderr));
  return Number(/steps (\d+)/.exec(new TextDecoder().decode(stdout))![1]);
}
async function copy(from: string, to: string) {
  const { success } = await new Deno.Command('cp', {
    args: ['-a', from, to],
  }).output();
  assert(success);
}

const kinds = [
  { name: 'a move', undo: false, taken: '' },
  { name: 'an undo', undo: true, taken: '' },
  {
    name: 'a move that has to turn back',
    undo: false,
    taken: 'Mira/Tide (2011)/cover.jpg',
  },
];
for (const { name, undo, taken } of kinds) {
  Deno.test(`${name}, killed after each single step, ends complete`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'melofon-relocate-kill-' });
    try {
      const first = `${dir}/first`;
      await Deno.mkdir(first);
      const { plan } = await relocationLibrary(first);
      // The database knows the library by its full path, so every attempt takes
      // place in the same folder.
      const store = await openStore(`${first}/db`);
      const own = await belongings(store);
      const engine = engineFor(store);
      await engine.add(plan);
      if (undo) {
        await engine.move('plan');
        await engine.addUndo('plan');
      }
      await store.close();
      const start = await tree(`${first}/music`);
      await copy(first, `${dir}/kept`);
      const steps = (await move(first, 0, taken))!;
      const end = await tree(`${first}/music`);
      assert(steps > 15, `${steps} steps`);
      const ends = new Set<string>();

      for (let at = 1; at <= steps; at++) {
        await Deno.remove(first, { recursive: true });
        await copy(`${dir}/kept`, first);
        assertEquals(await move(first, at, taken), null, `step ${at}`);
        const root = `${first}/music`;
        const store = await openStore(`${first}/db`);
        try {
          // Before anything is repaired: each song is where the catalog says.
          for (const path of Object.values(await places(store, root))) {
            assert((await Deno.lstat(`${root}/${path}`)).isFile, `step ${at}`);
          }
          assertEquals(await engineFor(store).settle(), []);
          const { state, files } = (await store.relocations.get('plan'))!;
          assertEquals(state, 'done');
          const now = await tree(root);
          const side = files[0].side;
          assert(files.every((file) => file.side === side), `step ${at}`);
          ends.add(side);
          const complete = structuredClone(
            side === 'new' === !undo && !taken ? end : start,
          );
          if (taken) {
            // The other program's file is still there, and so is its folder.
            const other = now.files[taken];
            assert(other);
            complete.files[taken] = other;
            Object.assign(complete.folders, {
              'Mira': now.folders['Mira'],
              'Mira/Tide (2011)': now.folders['Mira/Tide (2011)'],
            });
          }
          assertEquals(now, complete, `step ${at}`);
          await scanLibrary(store, createMedia());
          assertEquals(await belongings(store), own, `step ${at}`);
        } finally {
          await store.close();
        }
      }
      // An interrupted move goes on; only what is in the way sends it back.
      assertEquals([...ends], [undo || taken ? 'old' : 'new']);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}
