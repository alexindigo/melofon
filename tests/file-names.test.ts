import { assert, assertEquals, assertRejects } from '@std/assert';
import {
  accessOf,
  addName,
  canAddName,
  canGiveAccess,
  clearLeftAside,
  clearTrials,
  foldersOf,
  makeFolders,
  mayRemove,
  movingFolder,
  removeEmptyFolders,
  removeName,
  twinOf,
} from '../src/file-names.ts';
import type { LibraryFiles } from '../src/library-files.ts';
import { pathKey } from '../src/naming.ts';
import { lend } from './helpers/library-files.ts';

async function withRoot(
  work: (root: string, files: LibraryFiles) => Promise<void>,
) {
  const root = await Deno.makeTempDir({ prefix: 'melofon-names-' });
  try {
    await lend(root, (files) => work(root, files));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}
const write = (path: string, text: string) => Deno.writeTextFile(path, text);
async function names(root: string) {
  const found: Record<string, string> = {};
  for await (const entry of Deno.readDir(root)) {
    if (entry.isFile) {
      found[entry.name] = await Deno.readTextFile(`${root}/${entry.name}`);
    }
  }
  return found;
}
async function aside(files: LibraryFiles) {
  const found = [];
  for await (const entry of Deno.readDir(await movingFolder(files))) {
    found.push(entry.name);
  }
  return found;
}

Deno.test('a name is added without replacing anything', async () => {
  await withRoot(async (root, files) => {
    await write(`${root}/a`, 'song');
    await write(`${root}/other`, 'other');
    assertEquals(await addName(files, `${root}/a`, `${root}/b`), 'added');
    assertEquals(await addName(files, `${root}/a`, `${root}/b`), 'added');
    assertEquals(await addName(files, `${root}/a`, `${root}/other`), 'taken');
    assertEquals(await addName(files, `${root}/none`, `${root}/c`), 'changed');
    await Deno.symlink('a', `${root}/link`);
    assertEquals(await addName(files, `${root}/link`, `${root}/c`), 'changed');
    assertEquals(await names(root), { a: 'song', b: 'song', other: 'other' });
  });
});

Deno.test('a name goes only while the same file has the other one', async () => {
  await withRoot(async (root, files) => {
    const [old, now] = [`${root}/old.mp3`, `${root}/new.mp3`];
    await write(old, 'song');
    // No other name: this is the file's only one.
    assertEquals(await removeName(files, old, now, 'x'), null);
    await write(now, 'another song');
    assertEquals(await removeName(files, old, now, 'x'), null);
    assertEquals(await names(root), {
      'old.mp3': 'song',
      'new.mp3': 'another song',
    });
    await Deno.remove(now);
    await addName(files, old, now);
    assertEquals(await removeName(files, old, now, 'x'), null);
    assertEquals(await names(root), { 'new.mp3': 'song' });
    assertEquals(await removeName(files, old, now, 'x'), null);
    assertEquals(await aside(files), []);
  });
});

Deno.test('a file that loses its other name while its old one is aside gets it back', async () => {
  await withRoot(async (root, files) => {
    const [old, now] = [`${root}/old.mp3`, `${root}/new.mp3`];
    await write(old, 'song');
    await addName(files, old, now);
    const place = await removeName(files, old, now, 'x', {
      async aside() {
        await Deno.remove(now);
        await write(old, 'from another program');
      },
    });
    assertEquals(place, `${root}/old (1).mp3`);
    assertEquals(await names(root), {
      'old.mp3': 'from another program',
      'old (1).mp3': 'song',
    });
    assertEquals(await aside(files), []);
  });
});

Deno.test('names that a stop left aside go away or back, each by its label', async () => {
  await withRoot(async (root, files) => {
    const folder = await movingFolder(files);
    await write(`${root}/kept`, 'song');
    await Deno.link(`${root}/kept`, `${folder}/plan~0~x`);
    await write(`${folder}/plan~1~y`, 'foreign');
    await write(`${folder}/plan~10~y`, 'of another file');
    const left = () => `${crypto.randomUUID()}.${crypto.randomUUID()}`;
    await Deno.link(`${root}/kept`, `${folder}/${left()}`);
    await Deno.mkdir(`${folder}/${left()}`);
    await write(`${folder}/somebody's file`, 'foreign');
    const places = new Map([
      ['plan~0', { path: `${root}/old`, keep: `${root}/kept` }],
      ['plan~1', { path: `${root}/gone/was here`, keep: `${root}/kept` }],
    ]);
    // Its folder is gone as well, and comes back for it.
    assertEquals(await clearLeftAside(files, places), [
      `${root}/gone/was here`,
    ]);
    assertEquals(await names(root), { kept: 'song' });
    assertEquals(await names(`${root}/gone`), { 'was here': 'foreign' });
    await clearTrials(files);
    assertEquals((await aside(files)).sort(), ['plan~10~y', "somebody's file"]);
  });
});

Deno.test('trials tell what works here and leave nothing behind', async () => {
  await withRoot(async (root, files) => {
    await write(`${root}/a`, 'song');
    assert(await canAddName(files, `${root}/a`));
    const own = accessOf(await Deno.lstat(root));
    assert(await canGiveAccess(files, { ...own, mode: 0o2750 }));
    // Nobody but root can give a folder to somebody else.
    if (Deno.uid() !== 0) {
      assert(!await canGiveAccess(files, { ...own, uid: own.uid + 1 }));
    }
    assertEquals(await aside(files), []);
    assertEquals((await Deno.lstat(`${root}/a`)).nlink, 1);
  });
});

Deno.test('a trial that is still going on is not cleared away', async () => {
  await withRoot(async (root, files) => {
    await write(`${root}/a`, 'song');
    const own = accessOf(await Deno.lstat(root));
    // The suggestions try things while a move begins.
    const clearing = Array.from({ length: 200 }, () => clearTrials(files));
    const tried = await Promise.all(
      Array.from({ length: 100 }, () => [
        canAddName(files, `${root}/a`),
        canGiveAccess(files, own),
      ]).flat(),
    );
    await Promise.all(clearing);
    assertEquals(tried.filter((works) => !works), []);
    assertEquals(await aside(files), []);
  });
});

Deno.test('folders are made like their model and removed only when empty', async () => {
  await withRoot(async (root, files) => {
    const { uid, gid } = accessOf(await Deno.lstat(root));
    const access = { uid, gid, mode: 0o2750 };
    const folders = ['one', 'one/two', 'one/two/three'].map((path) => ({
      path,
      access,
    }));
    await Deno.mkdir(`${root}/one`, { mode: 0o755 });
    await write(`${root}/one/file`, 'x');
    await makeFolders(files, folders);
    const modes = [];
    for (const { path } of folders) {
      modes.push(accessOf(await Deno.lstat(`${root}/${path}`)).mode);
    }
    // Somebody uses the first one already, so it stays as it is.
    assertEquals(modes, [0o755, 0o2750, 0o2750]);
    // Made just before a stop: it still gets its permissions.
    await Deno.chmod(`${root}/one/two/three`, 0o700);
    await makeFolders(files, folders);
    assertEquals(
      accessOf(await Deno.lstat(`${root}/one/two/three`)).mode,
      0o2750,
    );
    await removeEmptyFolders(files, folders);
    assertEquals(await names(`${root}/one`), { file: 'x' });
    await assertRejects(() => Deno.lstat(`${root}/one/two`));
    await removeEmptyFolders(files, folders);
    await write(`${root}/file`, 'x');
    await assertRejects(() => makeFolders(files, [{ path: 'file', access }]));
  });
});

Deno.test('folders of a path end at its library', () => {
  assertEquals(foldersOf('/m', '/m/a/b/c.mp3'), ['/m/a', '/m/a/b']);
  assertEquals(foldersOf('/m', '/m/c.mp3'), []);
  let failed = false;
  try {
    foldersOf('/m', '/other/c.mp3');
  } catch {
    failed = true;
  }
  assert(failed);
});

Deno.test('a name that differs only in case or Unicode form is a twin', async () => {
  await withRoot(async (root, files) => {
    await write(`${root}/Caf\u00e9.mp3`, 'x');
    assertEquals(
      await twinOf(files, `${root}/CAFE\u0301.mp3`, pathKey),
      'Caf\u00e9.mp3',
    );
    assertEquals(await twinOf(files, `${root}/Caf\u00e9.mp3`, pathKey), null);
    assertEquals(await twinOf(files, `${root}/Cafe.mp3`, pathKey), null);
    assertEquals(await twinOf(files, `${root}/none/Cafe.mp3`, pathKey), null);
  });
});

Deno.test('in a sticky folder only an owner may take a name away', () => {
  const info = (uid: number, mode: number) => ({ uid, mode }) as Deno.FileInfo;
  assert(mayRemove(info(1, 0o777), info(2, 0o666), 3));
  assert(!mayRemove(info(1, 0o1777), info(2, 0o666), 3));
  for (const uid of [0, 1, 2]) {
    assert(mayRemove(info(1, 0o1777), info(2, 0o666), uid));
  }
});
