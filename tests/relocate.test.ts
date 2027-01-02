import { assert, assertEquals, assertRejects } from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import { createMedia } from '../src/media.ts';
import { scanLibrary } from '../src/scan.ts';
import { openStore, type Store } from '../src/store/index.ts';
import type {
  Relocation,
  RelocationProblem,
} from '../src/store/relocations.ts';
import { writeTags } from '../src/tags.ts';
import {
  belongings,
  engineFor,
  FIRST,
  places,
  relocationLibrary,
  SECOND,
  tree,
} from './helpers/relocation-library.ts';

interface Library {
  root: string;
  store: Store;
  plan: Awaited<ReturnType<typeof relocationLibrary>>['plan'];
  /** The songs in the order of the plan. */
  ids: string[];
}
function libraryTest(name: string, work: (t: Library) => Promise<void>) {
  Deno.test(name, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'melofon-relocate-' });
    try {
      const { root, plan } = await relocationLibrary(dir);
      const store = await openStore(`${dir}/db`);
      try {
        const ids = plan.files.flatMap(({ kind, songId }) =>
          kind === 'song' ? [songId!] : []
        );
        await work({ root, store, plan, ids });
      } finally {
        await store.close();
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}
const sides = (relocation: Relocation | null) =>
  relocation?.files.map(({ side }) => side);
const outcome = (relocation: Relocation | null) => [
  relocation?.state,
  relocation?.target,
  relocation?.problem,
];
const write = (path: string, text: string) => Deno.writeTextFile(path, text);
const newFolder = 'Mira/Tide (2011)';

const exists = async (path: string) =>
  !!await Deno.lstat(path).catch(() => null);

libraryTest(
  'an album moves with everything that belongs to it, and back',
  async ({ root, store, plan, ids }) => {
    await write(`${root}/Inbox/in/notes.xyz`, 'nobody knows this');
    await write(`${root}/other.txt`, 'elsewhere');
    const before = await tree(root);
    const own = await belongings(store);
    const engine = engineFor(store);
    await engine.add(plan);
    assertEquals(outcome(await engine.move('plan')), ['done', 'new', null]);

    const after = await tree(root);
    assertEquals(after.files, {
      'Inbox/in/notes.xyz': before.files['Inbox/in/notes.xyz'],
      'other.txt': before.files['other.txt'],
      ...Object.fromEntries(
        plan.files.map((file) => [file.new, before.files[file.old]]),
      ),
    });
    // The new folders are like the one the songs came from.
    assertEquals(after.folders, {
      ...before.folders,
      'Mira': 0o2750,
      [newFolder]: 0o2750,
    });
    assertEquals(after.own, []);
    assertEquals(await belongings(store), own);
    assertEquals(await places(store, root), {
      [ids[0]]: `${newFolder}/01 One.mp3`,
      [ids[1]]: `${newFolder}/02 Two.mp3`,
    });
    await scanLibrary(store, createMedia());
    assertEquals(await belongings(store), own);

    await engine.addUndo('plan');
    assertEquals(outcome(await engine.move('plan')), ['done', 'old', null]);
    assertEquals(await tree(root), before);
    await scanLibrary(store, createMedia());
    assertEquals(await belongings(store), own);
    assertEquals(await places(store, root), {
      [ids[0]]: 'Inbox/in/a.mp3',
      [ids[1]]: 'Inbox/in/b.mp3',
    });
  },
);

libraryTest(
  'a folder that became empty comes back with its permissions',
  async ({ root, store, plan }) => {
    const before = await tree(root);
    const engine = engineFor(store);
    await engine.add(plan);
    await engine.move('plan');
    assertEquals((await tree(root)).folders, {
      'Mira': 0o2750,
      [newFolder]: 0o2750,
    });
    await engine.addUndo('plan');
    await engine.move('plan');
    assertEquals(await tree(root), before);
  },
);

const song = `${newFolder}/02 Two.mp3`;
const refusals: {
  name: string;
  change: (root: string) => Promise<unknown>;
  problem: RelocationProblem;
  after?: (root: string) => Promise<unknown>;
}[] = [
  {
    name: 'another file has the name',
    change: async (root) => {
      await Deno.mkdir(`${root}/${newFolder}`, { recursive: true });
      await write(`${root}/${song}`, 'other');
    },
    problem: { code: 'file_exists', path: song },
  },
  {
    name: 'a file has the name in another case',
    change: async (root) => {
      await Deno.mkdir(`${root}/${newFolder}`, { recursive: true });
      await write(`${root}/${newFolder}/02 TWO.mp3`, 'other');
    },
    problem: { code: 'file_exists', path: `${newFolder}/02 TWO.mp3` },
  },
  {
    name: 'a folder has the name in another case',
    change: (root) => Deno.mkdir(`${root}/mira`),
    problem: { code: 'file_exists', path: 'mira' },
  },
  {
    name: 'a file is where a folder has to be',
    change: (root) => write(`${root}/Mira`, 'other'),
    problem: { code: 'file_exists', path: 'Mira' },
  },
  {
    name: 'a link is where a folder has to be',
    change: (root) => Deno.symlink('Inbox', `${root}/Mira`),
    problem: { code: 'file_exists', path: 'Mira' },
  },
  {
    name: 'a song is gone',
    change: (root) => Deno.remove(`${root}/Inbox/in/b.mp3`),
    problem: { code: 'file_missing', path: 'Inbox/in/b.mp3' },
  },
  {
    name: 'a song has another sound',
    change: (root) =>
      Deno.copyFile(`${root}/Inbox/in/a.mp3`, `${root}/Inbox/in/b.mp3`),
    problem: { code: 'file_changed', path: 'Inbox/in/b.mp3' },
  },
  {
    name: 'a song is a link now',
    change: async (root) => {
      await Deno.rename(`${root}/Inbox/in/b.mp3`, `${root}/Inbox/real.mp3`);
      await Deno.symlink('../real.mp3', `${root}/Inbox/in/b.mp3`);
    },
    problem: { code: 'file_changed', path: 'Inbox/in/b.mp3' },
  },
  {
    name: 'the folder of the songs is a link now',
    change: async (root) => {
      await Deno.rename(`${root}/Inbox/in`, `${root}/Inbox/real`);
      await Deno.symlink('real', `${root}/Inbox/in`);
    },
    problem: { code: 'file_changed', path: 'Inbox/in/a.mp3' },
  },
  {
    name: 'the folder of the songs is read-only',
    change: (root) => Deno.chmod(`${root}/Inbox/in`, 0o550),
    problem: { code: 'library_read_only', path: 'Inbox/in' },
    after: (root) => Deno.chmod(`${root}/Inbox/in`, 0o750),
  },
  {
    name: 'the library is read-only',
    change: (root) => Deno.chmod(root, 0o550),
    problem: { code: 'library_read_only', path: null },
    after: (root) => Deno.chmod(root, 0o750),
  },
  {
    name: 'the library is away',
    change: (root) => Deno.rename(root, `${root}-away`),
    problem: { code: 'library_unavailable', path: null },
    after: (root) => Deno.rename(`${root}-away`, root),
  },
];
for (const { name, change, problem, after } of refusals) {
  libraryTest(`nothing moves when ${name}`, async ({ root, store, plan }) => {
    const known = await places(store, root);
    await change(root);
    const here = await Deno.lstat(root).then(() => root, () => `${root}-away`);
    const before = await tree(here);
    const engine = engineFor(store);
    await engine.add(plan);
    const refused = await engine.move('plan');
    assertEquals(outcome(refused), ['done', 'old', problem]);
    assertEquals(sides(refused), ['old', 'old', 'old', 'old']);
    assertEquals(await tree(here), before);
    assertEquals(await places(store, root), known);
    await after?.(root);
  });
}

libraryTest(
  'nothing moves where files cannot have two names',
  async ({ root, store, plan }) => {
    const before = await tree(root);
    const engine = engineFor(store, {
      trials: {
        linkProblem: () => Promise.resolve('links_unsupported'),
      },
    });
    await engine.add(plan);
    assertEquals(outcome(await engine.move('plan')), ['done', 'old', {
      code: 'links_unsupported',
      path: 'Inbox/in/a.mp3',
    }]);
    assertEquals(await tree(root), before);
  },
);

libraryTest(
  'a move that has begun waits while its library is read-only',
  async ({ root, store, plan }) => {
    const logged: string[] = [];
    const log = { event: (id: string) => void logged.push(id) };
    const stopped = engineFor(store, {
      log: { event() {} },
      step: () => Promise.reject(new Error('stopped')),
    });
    await stopped.add(plan);
    await stopped.move('plan');
    const before = await tree(root);
    const engine = engineFor(store, {
      log,
      trials: { writable: () => Promise.resolve(false) },
    });
    await engine.settle();
    assertEquals(outcome(await store.relocations.get('plan')), [
      'moving',
      'new',
      { code: 'library_read_only', path: null },
    ]);
    assertEquals([logged, (await tree(root)).files], [[], before.files]);
    await engineFor(store, { log }).settle();
    assertEquals(outcome(await store.relocations.get('plan')), [
      'done',
      'new',
      null,
    ]);
    // What a power failure brought back waits as well.
    const aside = `${root}/.melofon/moving/plan~0~x`;
    await Deno.link(`${root}/${plan.files[0].new}`, aside);
    await engine.settle();
    assert(await exists(aside));
    await engineFor(store, { log }).settle();
    assert(!await exists(aside));
    assertEquals(logged, []);
  },
);

libraryTest(
  'a library that cannot be scanned after a move does not stop the next one',
  async ({ root, store, plan }) => {
    const scanned: string[] = [];
    const logged: unknown[] = [];
    const engine = engineFor(store, {
      log: { event: (id, facts) => void logged.push([id, facts]) },
      moved(libraryId) {
        scanned.push(libraryId);
        return libraryId === plan.libraryId
          ? Promise.reject(new Error('no scan'))
          : Promise.resolve();
      },
    });
    await engine.add(plan);
    const moved = (await engine.move('plan'))!;
    await Deno.mkdir(`${root}-other/${newFolder}`, { recursive: true });
    const { id } = await createLibraries(store).add('Other', `${root}-other`);
    await engine.announce([moved, { ...moved, libraryId: id }]);
    assertEquals(scanned, [plan.libraryId, id]);
    assertEquals(
      logged.map((entry) => {
        const [event, { library }] = entry as [string, { library: string }];
        return [event, library];
      }),
      [['relocation_failed', plan.libraryId]],
    );
  },
);

libraryTest(
  'new folders without their owner need a yes before the first move',
  async ({ root, store, plan }) => {
    const before = await tree(root);
    const engine = engineFor(store, {
      trials: {
        accessProblem: () => Promise.resolve('folder_access'),
      },
    });
    await engine.add(plan);
    assertEquals(outcome(await engine.move('plan')), ['done', 'old', {
      code: 'folder_access',
      path: 'Mira',
    }]);
    assertEquals(await tree(root), before);
    await engine.add({ ...plan, id: 'agreed', otherAccess: true });
    assertEquals(outcome(await engine.move('agreed')), ['done', 'new', null]);

    // The way back asks for its own, and that yes counts once as well.
    const moved = await tree(root);
    await engine.addUndo('agreed');
    const refused = await engine.move('agreed');
    assertEquals([refused!.state, refused!.target, refused!.problem!.code], [
      'done',
      'new',
      'folder_access',
    ]);
    assertEquals(await tree(root), moved);
    await engine.addUndo('agreed', true);
    assertEquals(outcome(await engine.move('agreed')), ['done', 'old', null]);
  },
);

libraryTest(
  'a name that is taken in the middle sends every file back',
  async ({ root, store, plan }) => {
    const before = await tree(root);
    const known = await places(store, root);
    let recorded = 0;
    const engine = engineFor(store, {
      async step(step) {
        if (step === 'recorded' && ++recorded === 2) {
          await write(`${root}/${song}`, 'from another program');
        }
      },
    });
    await engine.add(plan);
    assertEquals(outcome(await engine.move('plan')), ['done', 'old', {
      code: 'file_exists',
      path: song,
    }]);
    const after = await tree(root);
    assertEquals(
      await Deno.readTextFile(`${root}/${song}`),
      'from another program',
    );
    delete after.files[song];
    // Only the other program's file keeps its folder.
    assertEquals(after.files, before.files);
    assertEquals(after.own, []);
    assertEquals(await places(store, root), known);
  },
);

libraryTest(
  'with both ways blocked every file has one known name, and it goes on later',
  async ({ root, store, plan, ids }) => {
    const before = await tree(root);
    let recorded = 0;
    const engine = engineFor(store, {
      async step(step) {
        if (step === 'removed' && ++recorded === 2) {
          await write(`${root}/${song}`, 'new one');
          await write(`${root}/Inbox/in/a.lrc`, 'old one');
        }
      },
    });
    await engine.add(plan);
    const stuck = await engine.move('plan');
    assertEquals(outcome(stuck), ['moving', 'old', {
      code: 'file_exists',
      path: 'Inbox/in/a.lrc',
    }]);
    const between = await tree(root);
    assertEquals(between.own, []);
    assertEquals(Object.keys(between.files).length, 6);
    for (const file of stuck!.files) {
      assertEquals(between.files[file[file.side]], before.files[file.old]);
    }
    assertEquals(await places(store, root), {
      [ids[0]]: 'Inbox/in/a.mp3',
      [ids[1]]: 'Inbox/in/b.mp3',
    });
    // Every file has one name, so scans have nothing to leave alone.
    assertEquals(await engine.settle(), []);
    await Deno.remove(`${root}/Inbox/in/a.lrc`);
    await Deno.remove(`${root}/${song}`);
    assertEquals(await engine.settle(), []);
    // It ends where somebody wanted it, now that nothing is in the way.
    assertEquals(outcome(await store.relocations.get('plan')), [
      'done',
      'new',
      null,
    ]);
    const { files, own } = await tree(root);
    assertEquals(own, []);
    assertEquals(
      files,
      Object.fromEntries(
        plan.files.map((file) => [file.new, before.files[file.old]]),
      ),
    );
  },
);

libraryTest(
  'files of another program are never taken away',
  async ({ root, store, plan }) => {
    const before = await tree(root);
    let recorded = 0;
    const engine = engineFor(store, {
      async step(step) {
        if (step !== 'recorded' || ++recorded !== 1) return;
        // A program that saves by replacing the file, just before its old name goes.
        await write(`${root}/Inbox/in/new version`, 'edited');
        await Deno.rename(
          `${root}/Inbox/in/new version`,
          `${root}/Inbox/in/a.mp3`,
        );
        await write(`${root}/${newFolder}/extra.txt`, 'extra');
      },
    });
    await engine.add(plan);
    assertEquals(outcome(await engine.move('plan')), ['done', 'new', null]);
    const { files, own } = await tree(root);
    assertEquals(own, []);
    assertEquals(await Deno.readTextFile(`${root}/Inbox/in/a.mp3`), 'edited');
    assert(files[`${newFolder}/extra.txt`]);
    for (const file of plan.files) {
      assertEquals(files[file.new], before.files[file.old]);
    }
    // Undo meets the edited file, says so and changes nothing.
    await engine.addUndo('plan');
    const now = await tree(root);
    assertEquals(outcome(await engine.move('plan')), ['done', 'new', {
      code: 'file_exists',
      path: 'Inbox/in/a.mp3',
    }]);
    assertEquals(await tree(root), now);
  },
);

libraryTest(
  'another song that takes a place in the middle does not get the ID',
  async ({ root, store, plan }) => {
    const own = await belongings(store);
    const before = await tree(root);
    const place = 'Inbox/in/b.mp3';
    let begun = 0;
    const engine = engineFor(store, {
      async step(step) {
        if (step !== 'begun' || begun++) return;
        await Deno.rename(`${root}/${place}`, `${root}/kept.mp3`);
        await Deno.copyFile(FIRST, `${root}/${place}`);
      },
    });
    await engine.add(plan);
    assertEquals(outcome(await engine.move('plan')), ['done', 'old', {
      code: 'file_changed',
      path: place,
    }]);
    assertEquals(await tree(root), {
      ...before,
      files: {
        ...before.files,
        [place]: before.files['Inbox/in/a.mp3'],
        'kept.mp3': before.files[place],
      },
    });
    assertEquals(await belongings(store), own);
  },
);

libraryTest(
  'another song is told apart when its size and time are the same',
  async ({ root, store, plan }) => {
    const path = `${root}/Inbox/in/b.mp3`;
    const info = await Deno.lstat(path);
    const other = new Uint8Array(info.size);
    other.set((await Deno.readFile(FIRST)).subarray(0, info.size));
    let begun = 0;
    const engine = engineFor(store, {
      async step(step) {
        if (step !== 'begun' || begun++) return;
        await Deno.writeFile(`${path}.part`, other);
        await Deno.utime(`${path}.part`, info.atime!, info.mtime!);
        await Deno.rename(`${path}.part`, path);
      },
    });
    await engine.add(plan);
    const problem: RelocationProblem = {
      code: 'file_changed',
      path: 'Inbox/in/b.mp3',
    };
    assertEquals(outcome(await engine.move('plan')), ['done', 'old', problem]);
    // The check before the next move sees it as well.
    await engine.add({ ...plan, id: 'again' });
    assertEquals(outcome(await engine.move('again')), ['done', 'old', problem]);
    assertEquals(begun, 1);
  },
);

libraryTest(
  'a song that somebody tags in the middle is still the same',
  async ({ root, store, plan }) => {
    const engine = engineFor(store, {
      async step(step) {
        if (step !== 'begun') return;
        await writeTags(`${root}/Inbox/in/b.mp3`, {
          text: { title: ['Two, retagged'] },
        });
      },
    });
    await engine.add(plan);
    assertEquals(outcome(await engine.move('plan')), ['done', 'new', null]);
  },
);

libraryTest(
  'on the way back every file goes along, also one that was replaced',
  async ({ root, store, plan }) => {
    const before = await tree(root);
    let named = 0;
    const engine = engineFor(store, {
      async step(step) {
        if (step !== 'removed' || named++) return;
        await Deno.copyFile(SECOND, `${root}/${newFolder}/01 One.mp3`);
        await write(`${root}/${song}`, 'other');
      },
    });
    await engine.add(plan);
    assertEquals(outcome(await engine.move('plan')), ['done', 'old', {
      code: 'file_exists',
      path: song,
    }]);
    const { files } = await tree(root);
    assertEquals(files['Inbox/in/a.mp3'], before.files['Inbox/in/b.mp3']);
    assertEquals(files['Inbox/in/b.mp3'], before.files['Inbox/in/b.mp3']);
  },
);

libraryTest(
  'a move that is done stays done when its result cannot be read',
  async ({ root, store, plan }) => {
    const { get, finish } = store.relocations;
    let isBroken = false;
    const engine = engineFor(store, {
      store: {
        ...store,
        relocations: {
          ...store.relocations,
          async finish(...args) {
            isBroken = true;
            return await finish(...args);
          },
          get(id) {
            if (!isBroken) return get(id);
            isBroken = false;
            return Promise.reject(new Error('The database is busy'));
          },
        },
      },
    });
    await engine.add(plan);
    assertEquals(outcome(await engine.move('plan')), ['done', 'new', null]);
    assertEquals(
      Object.keys((await tree(root)).files).sort(),
      plan.files.map((file) => file.new).sort(),
    );
  },
);

libraryTest(
  'a file that vanishes in the middle does not stop the others',
  async ({ root, store, plan }) => {
    const engine = engineFor(store, {
      async step(step) {
        if (step === 'begun') await Deno.remove(`${root}/Inbox/in/b.mp3`);
      },
    });
    await engine.add(plan);
    const done = await engine.move('plan');
    assertEquals(outcome(done), ['done', 'new', null]);
    assertEquals(sides(done), ['new', 'new', 'old', 'new']);
    assertEquals(Object.keys((await tree(root)).files).sort(), [
      `${newFolder}/01 One.lrc`,
      `${newFolder}/01 One.mp3`,
      `${newFolder}/cover.jpg`,
    ]);
  },
);

libraryTest(
  'undo works after tag fixes, and takes new lyrics and covers along',
  async ({ root, store, plan, ids }) => {
    const engine = engineFor(store);
    await engine.add(plan);
    await engine.move('plan');
    // Saved by Melofon, and no scan has seen it since.
    await writeTags(`${root}/${song}`, { text: { title: ['Other title'] } });
    await write(`${root}/${newFolder}/02 Two.lrc`, '[00:00.00]Two\n');
    await Deno.remove(`${root}/${newFolder}/cover.jpg`);
    await write(`${root}/${newFolder}/cover.png`, 'another cover');
    await engine.addUndo('plan');
    assertEquals(outcome(await engine.move('plan')), ['done', 'old', null]);
    const { files, folders, own } = await tree(root);
    assertEquals(Object.keys(files).sort(), [
      'Inbox/in/a.lrc',
      'Inbox/in/a.mp3',
      'Inbox/in/b.lrc',
      'Inbox/in/b.mp3',
      'Inbox/in/cover.png',
    ]);
    assertEquals(Object.keys(folders).sort(), ['Inbox', 'Inbox/in']);
    assertEquals(own, []);
    assertEquals(await places(store, root), {
      [ids[0]]: 'Inbox/in/a.mp3',
      [ids[1]]: 'Inbox/in/b.mp3',
    });
  },
);

libraryTest(
  'a cover that came after the move goes back to the album, not to its artist',
  async ({ root, store, plan }) => {
    await write(`${root}/Inbox/artist.jpg`, 'artist');
    await Deno.remove(`${root}/Inbox/in/cover.jpg`);
    const engine = engineFor(store);
    await engine.add({
      ...plan,
      files: [...plan.files.filter(({ kind }) => kind !== 'picture'), {
        kind: 'picture',
        songId: null,
        old: 'Inbox/artist.jpg',
        new: 'Mira/artist.jpg',
      }],
    });
    assertEquals(outcome(await engine.move('plan')), ['done', 'new', null]);
    await write(`${root}/${newFolder}/cover.jpg`, 'new cover');
    await engine.addUndo('plan');
    assertEquals(outcome(await engine.move('plan')), ['done', 'old', null]);
    assertEquals(Object.keys((await tree(root)).files).sort(), [
      'Inbox/artist.jpg',
      'Inbox/in/a.lrc',
      'Inbox/in/a.mp3',
      'Inbox/in/b.mp3',
      'Inbox/in/cover.jpg',
    ]);
  },
);

libraryTest(
  'undo is refused when a song is another file now',
  async ({ root, store, plan }) => {
    const engine = engineFor(store);
    await engine.add(plan);
    await engine.move('plan');
    await Deno.copyFile(SECOND, `${root}/${newFolder}/01 One.mp3`);
    const before = await tree(root);
    await engine.addUndo('plan');
    assertEquals(outcome(await engine.move('plan')), ['done', 'new', {
      code: 'file_changed',
      path: `${newFolder}/01 One.mp3`,
    }]);
    assertEquals(await tree(root), before);
    // The next attempt is as good as the first.
    await engine.addUndo('plan');
    assertEquals((await engine.move('plan'))!.state, 'done');
  },
);

libraryTest(
  'a stop between two files goes on where it was',
  async ({ root, store, plan }) => {
    const before = await tree(root);
    const abort = new AbortController();
    const engine = engineFor(store, {
      step(step) {
        if (step === 'removed') abort.abort();
        return Promise.resolve();
      },
    });
    await engine.add(plan);
    const stopped = await engine.move('plan', abort.signal)
      .then(() => false, () => true);
    assert(stopped);
    assertEquals(sides(await store.relocations.get('plan')), [
      'new',
      'old',
      'old',
      'old',
    ]);
    assertEquals(await engineFor(store).settle(), []);
    const after = await tree(root);
    for (const file of plan.files) {
      assertEquals(after.files[file.new], before.files[file.old]);
    }
    assertEquals(Object.keys(after.files).length, 4);
  },
);

libraryTest(
  'while a library is away its unfinished files are left alone',
  async ({ root, store, plan }) => {
    const abort = new AbortController();
    const engine = engineFor(store, {
      step(step) {
        if (step === 'named') abort.abort();
        return Promise.resolve(abort.signal.throwIfAborted());
      },
    });
    await engine.add(plan);
    await engine.move('plan', abort.signal).catch(() => {});
    await Deno.rename(root, `${root}-away`);
    const left = await engineFor(store).settle();
    // Its disk is not mounted: the folder is there, and empty.
    await Deno.mkdir(root);
    assertEquals(await engineFor(store).settle(), left);
    assertEquals(outcome(await store.relocations.get('plan')), [
      'moving',
      'new',
      { code: 'library_unavailable', path: null },
    ]);
    await Deno.remove(root);
    assertEquals(
      left.map(({ path }) => path).sort(),
      plan.files.flatMap((file) => [file.old, file.new]).sort(),
    );
    await Deno.rename(`${root}-away`, root);
    assertEquals(await engineFor(store).settle(), []);
    assertEquals(outcome(await store.relocations.get('plan')), [
      'done',
      'new',
      null,
    ]);
    assertEquals((await tree(root)).own, []);
  },
);

libraryTest(
  'an interrupted move is finished before another one begins',
  async ({ root, store, plan }) => {
    const before = await tree(root);
    const abort = new AbortController();
    const engine = engineFor(store, {
      step(step) {
        if (step === 'named') abort.abort();
        return Promise.resolve(abort.signal.throwIfAborted());
      },
    });
    await engine.add(plan);
    await engine.move('plan', abort.signal).catch(() => {});
    const next = {
      ...plan,
      id: 'next',
      files: plan.files.map((file) => ({
        ...file,
        old: file.new,
        new: file.new.replace('Mira/', 'Other/'),
      })),
    };
    const later = engineFor(store);
    await later.add(next);
    // Its library is away, so nobody knows about the names in it.
    await Deno.rename(root, `${root}-away`);
    assertEquals((await later.move('next'))!.state, 'waiting');
    await Deno.rename(`${root}-away`, root);
    assertEquals(outcome(await later.move('next')), ['done', 'new', null]);
    assertEquals(outcome(await store.relocations.get('plan')), [
      'done',
      'new',
      null,
    ]);
    const { files, own } = await tree(root);
    assertEquals(own, []);
    assertEquals(
      files,
      Object.fromEntries(
        next.files.map((file, n) => [
          file.new,
          before.files[plan.files[n].old],
        ]),
      ),
    );
  },
);

/** Leaves the tree as a power failure can: the database says `done`, and names
 * which had gone are there again. */
async function afterPowerFailure(
  { root, plan }: Library,
  positions: number[],
) {
  for (const position of positions) {
    const file = plan.files[position];
    await Deno.link(
      `${root}/${file.new}`,
      `${root}/.melofon/moving/plan~${position}~${crypto.randomUUID()}`,
    );
  }
}

libraryTest(
  'names aside of a finished move go away or back before the next scan',
  async (t) => {
    const { root, store, plan } = t;
    const engine = engineFor(store);
    await engine.add(plan);
    await engine.move('plan');
    const moved = await tree(root);
    await afterPowerFailure(t, [0, 3]);
    // This one is no name of the song: another program had put it there.
    await write(
      `${root}/.melofon/moving/plan~2~${crypto.randomUUID()}`,
      'from another program',
    );
    await write(`${root}/.melofon/moving/unknown`, 'nobody knows this');
    assertEquals(await engine.settle(), []);
    const { files, own } = await tree(root);
    assertEquals(own, ['.melofon/moving/unknown']);
    assertEquals(
      await Deno.readTextFile(`${root}/Inbox/in/b.mp3`),
      'from another program',
    );
    delete files['Inbox/in/b.mp3'];
    assertEquals(files, moved.files);
  },
);

libraryTest(
  'every folder that changed is on disk before a move counts as done',
  async ({ root, store, plan }) => {
    const calls: string[] = [];
    const place = (path: string) => path.slice(root.length + 1) || '.';
    const finish = store.relocations.finish;
    store.relocations.finish = async (...args) => {
      calls.push('done');
      return await finish(...args);
    };
    const engine = engineFor(store, {
      sync: (_files, path) => {
        calls.push(place(path));
        return Promise.resolve();
      },
      step: (step) => {
        calls.push(`- ${step}`);
        return Promise.resolve();
      },
    });
    await engine.add(plan);
    await engine.move('plan');
    const last = (step: string) =>
      calls.slice(calls.lastIndexOf(`- ${step}`) + 1, calls.indexOf('done'));
    // `Inbox` is gone too, so the library's own folder has changed.
    assertEquals(last('folders removed').sort(), [
      '.',
      '.melofon/moving',
      'Mira',
      newFolder,
    ]);
    // No song is known at its new place before that place is on disk.
    const first = calls.slice(0, calls.indexOf('- recorded'));
    for (const folder of ['.', 'Mira', newFolder]) {
      assert(first.includes(folder), `${folder} in ${first}`);
    }

    calls.length = 0;
    await write(`${root}/other.txt`, 'keeps nothing');
    await engine.addUndo('plan');
    await engine.move('plan');
    assertEquals(last('folders removed').sort(), [
      '.',
      '.melofon/moving',
      'Inbox',
      'Inbox/in',
    ]);
  },
);

libraryTest(
  'folders made before a stop are on disk before a song is known there',
  async ({ root, store, plan }) => {
    const abort = new AbortController();
    const stopped = engineFor(store, {
      step(step) {
        if (step === 'folders made') abort.abort();
        return Promise.resolve(abort.signal.throwIfAborted());
      },
    });
    await stopped.add(plan);
    await stopped.move('plan', abort.signal).catch(() => {});
    assert((await Deno.lstat(`${root}/${newFolder}`)).isDirectory);
    const calls: string[] = [];
    const engine = engineFor(store, {
      sync: (_files, path) => {
        calls.push(path.slice(root.length + 1) || '.');
        return Promise.resolve();
      },
      step: (step) => {
        if (step === 'recorded') calls.push('recorded');
        return Promise.resolve();
      },
    });
    await engine.settle();
    const first = calls.slice(0, calls.indexOf('recorded'));
    for (const folder of ['.', 'Mira', newFolder]) {
      assert(first.includes(folder), `${folder} in ${first}`);
    }
  },
);

libraryTest(
  'an interrupted move goes on when somebody deleted its hidden folder',
  async ({ root, store, plan }) => {
    const before = await tree(root);
    for (const step of ['begun', 'named', 'recorded', 'aside']) {
      const id = `plan ${step}`;
      const abort = new AbortController();
      const stopped = engineFor(store, {
        step(now) {
          if (now === step) abort.abort();
          return Promise.resolve(abort.signal.throwIfAborted());
        },
      });
      await stopped.add({ ...plan, id });
      await stopped.move(id, abort.signal).catch(() => {});
      assertEquals((await store.relocations.get(id))!.state, 'moving');
      await Deno.remove(`${root}/.melofon`, { recursive: true });
      const engine = engineFor(store);
      assertEquals(await engine.settle(), [], step);
      assertEquals(outcome(await store.relocations.get(id)), [
        'done',
        'new',
        null,
      ]);
      assertEquals(
        (await tree(root)).files,
        Object.fromEntries(
          plan.files.map((file) => [file.new, before.files[file.old]]),
        ),
      );
      await engine.addUndo(id);
      await engine.move(id);
      assertEquals(await tree(root), before);
    }
  },
);

libraryTest(
  'a move with nothing left to move is finished at once',
  async ({ root, store, plan }) => {
    await Deno.remove(`${root}/Inbox/in/a.lrc`);
    const steps: string[] = [];
    const engine = engineFor(store, {
      step(step) {
        steps.push(step);
        return Promise.resolve();
      },
    });
    await engine.add({ ...plan, files: [plan.files[1]] });
    assertEquals(outcome(await engine.move('plan')), ['done', 'new', null]);
    assertEquals(steps, []);
  },
);

libraryTest(
  'a move that turned back without a file which vanished can be asked for again',
  async ({ root, store, plan }) => {
    const place = (path: string) => `${root}/${path}`;
    const lyrics = plan.files.find(({ kind }) => kind === 'lyrics')!;
    const last = plan.files.at(-1)!;
    const engine = engineFor(store, {
      async step(step) {
        if (step !== 'removed' || await exists(place(last.new))) return;
        if (!await exists(place(lyrics.new))) return;
        // The lyrics have moved. Now they vanish, and the last name is taken.
        await Deno.remove(place(lyrics.new));
        await Deno.writeTextFile(place(last.new), 'other');
      },
    });
    await engine.add(plan);
    const refused = (await engine.move('plan'))!;
    assertEquals([refused.state, refused.target, refused.problem?.code], [
      'done',
      'old',
      'file_exists',
    ]);
    await Deno.remove(place(last.new));
    await engineFor(store).add({
      ...plan,
      files: plan.files.filter((file) => file !== lyrics),
    });
    const moved = (await engineFor(store).move('plan'))!;
    assertEquals([moved.state, moved.target], ['done', 'new']);
    // What has moved is only brought back by Undo.
    await assertRejects(() => engineFor(store).add(plan));
  },
);
