import { assert, assertEquals, assertRejects } from '@std/assert';
import {
  accessOf,
  accessProblem,
  addName,
  clearLeftAside,
  clearTrials,
  foldersOf,
  linkProblem,
  makeFolders,
  mayRemove,
  movingFolder,
  removeEmptyFolders,
  removeName,
  twinOf,
  writable,
} from '../src/file-names.ts';
import { pathKey } from '../src/naming.ts';

async function withRoot(work: (root: string) => Promise<void>) {
  const root = await Deno.makeTempDir({ prefix: 'melofon-names-' });
  try {
    await work(root);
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
async function aside(root: string) {
  const found = [];
  for await (const entry of Deno.readDir(await movingFolder(root))) {
    found.push(entry.name);
  }
  return found;
}

Deno.test('a name is added without replacing anything', async () => {
  await withRoot(async (root) => {
    await write(`${root}/a`, 'song');
    await write(`${root}/other`, 'other');
    assertEquals(await addName(`${root}/a`, `${root}/b`), 'added');
    assertEquals(await addName(`${root}/a`, `${root}/b`), 'added');
    assertEquals(await addName(`${root}/a`, `${root}/other`), 'taken');
    assertEquals(await addName(`${root}/none`, `${root}/c`), 'changed');
    await Deno.symlink('a', `${root}/link`);
    assertEquals(await addName(`${root}/link`, `${root}/c`), 'changed');
    assertEquals(await names(root), { a: 'song', b: 'song', other: 'other' });
  });
});

Deno.test('a name goes only while the same file has the other one', async () => {
  await withRoot(async (root) => {
    const [old, now] = [`${root}/old.mp3`, `${root}/new.mp3`];
    await write(old, 'song');
    // No other name: this is the file's only one.
    assertEquals(await removeName(root, old, now, 'x'), null);
    await write(now, 'another song');
    assertEquals(await removeName(root, old, now, 'x'), null);
    assertEquals(await names(root), {
      'old.mp3': 'song',
      'new.mp3': 'another song',
    });
    await Deno.remove(now);
    await addName(old, now);
    assertEquals(await removeName(root, old, now, 'x'), null);
    assertEquals(await names(root), { 'new.mp3': 'song' });
    assertEquals(await removeName(root, old, now, 'x'), null);
    assertEquals(await aside(root), []);
  });
});

Deno.test('a file that loses its other name while its old one is aside gets it back', async () => {
  await withRoot(async (root) => {
    const [old, now] = [`${root}/old.mp3`, `${root}/new.mp3`];
    await write(old, 'song');
    await addName(old, now);
    const place = await removeName(root, old, now, 'x', {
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
    assertEquals(await aside(root), []);
  });
});

Deno.test('names that a stop left aside go away or back, each by its label', async () => {
  await withRoot(async (root) => {
    const folder = await movingFolder(root);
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
    assertEquals(await clearLeftAside(root, places), [`${root}/gone/was here`]);
    assertEquals(await names(root), { kept: 'song' });
    assertEquals(await names(`${root}/gone`), { 'was here': 'foreign' });
    await clearTrials(root);
    assertEquals((await aside(root)).sort(), ['plan~10~y', "somebody's file"]);
  });
});

Deno.test('trials tell what works here and leave nothing behind', async () => {
  await withRoot(async (root) => {
    await write(`${root}/a`, 'song');
    assertEquals(await linkProblem(root, `${root}/a`), null);
    const own = accessOf(await Deno.lstat(root));
    assertEquals(await accessProblem(root, { ...own, mode: 0o2750 }), null);
    // Nobody but root can give a folder to somebody else.
    if (Deno.uid() !== 0) {
      const other = { ...own, uid: own.uid + 1 };
      assertEquals(await accessProblem(root, other), 'folder_access');
    }
    assertEquals(await aside(root), []);
    assertEquals((await Deno.lstat(`${root}/a`)).nlink, 1);
  });
});

Deno.test('a read-only mount is found out although all permissions are there', async () => {
  await withRoot(async (root) => {
    const answer = (code: string) => () =>
      Promise.reject(Object.assign(new Error(code), { code }));
    assertEquals(await writable(root, answer('EROFS')), false);
    // Any other answer is about the folder that nobody has.
    assertEquals(await writable(root, answer('EINVAL')), true);
    assertEquals(await writable(root), true);
    assertEquals(await names(root), {});
  });
});

Deno.test('a library that refuses even the trials is read-only', async () => {
  await withRoot(async (root) => {
    await write(`${root}/a`, 'song');
    const own = accessOf(await Deno.lstat(root));
    // As if another user had made it.
    await Deno.mkdir(`${root}/.melofon`);
    await Deno.chmod(`${root}/.melofon`, 0o500);
    assertEquals(await linkProblem(root, `${root}/a`), 'library_read_only');
    assertEquals(await accessProblem(root, own), 'library_read_only');
  });
});

Deno.test('a trial that is still going on is not cleared away', async () => {
  await withRoot(async (root) => {
    await write(`${root}/a`, 'song');
    const own = accessOf(await Deno.lstat(root));
    // The suggestions try things while a move begins.
    const clearing = Array.from({ length: 200 }, () => clearTrials(root));
    const tried = await Promise.all(
      Array.from({ length: 100 }, () => [
        linkProblem(root, `${root}/a`),
        accessProblem(root, own),
      ]).flat(),
    );
    await Promise.all(clearing);
    assertEquals(tried.filter((problem) => problem), []);
    assertEquals(await aside(root), []);
  });
});

Deno.test('folders are made like their model and removed only when empty', async () => {
  await withRoot(async (root) => {
    const { uid, gid } = accessOf(await Deno.lstat(root));
    const access = { uid, gid, mode: 0o2750 };
    const folders = ['one', 'one/two', 'one/two/three'].map((path) => ({
      path,
      access,
    }));
    await Deno.mkdir(`${root}/one`, { mode: 0o755 });
    await write(`${root}/one/file`, 'x');
    await makeFolders(root, folders);
    const modes = [];
    for (const { path } of folders) {
      modes.push(accessOf(await Deno.lstat(`${root}/${path}`)).mode);
    }
    // Somebody uses the first one already, so it stays as it is.
    assertEquals(modes, [0o755, 0o2750, 0o2750]);
    // Made just before a stop: it still gets its permissions.
    await Deno.chmod(`${root}/one/two/three`, 0o700);
    await makeFolders(root, folders);
    assertEquals(
      accessOf(await Deno.lstat(`${root}/one/two/three`)).mode,
      0o2750,
    );
    await removeEmptyFolders(root, folders);
    assertEquals(await names(`${root}/one`), { file: 'x' });
    await assertRejects(() => Deno.lstat(`${root}/one/two`));
    await removeEmptyFolders(root, folders);
    await write(`${root}/file`, 'x');
    await assertRejects(() => makeFolders(root, [{ path: 'file', access }]));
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
  await withRoot(async (root) => {
    await write(`${root}/Caf\u00e9.mp3`, 'x');
    assertEquals(
      await twinOf(`${root}/CAFE\u0301.mp3`, pathKey),
      'Caf\u00e9.mp3',
    );
    assertEquals(await twinOf(`${root}/Caf\u00e9.mp3`, pathKey), null);
    assertEquals(await twinOf(`${root}/Cafe.mp3`, pathKey), null);
    assertEquals(await twinOf(`${root}/none/Cafe.mp3`, pathKey), null);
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
