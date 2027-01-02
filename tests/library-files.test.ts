import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  createLibraryLanes,
  type LibraryCall,
  libraryCall,
  libraryFileBody,
  type LibraryFiles,
  LibraryGoneError,
  LibraryStopped,
  lifeOf,
  listFolderNow,
  listFolderToShow,
  lstatLibraryFile,
  mayWriteLibrary,
  openingLibraryCall,
  openLibraryFile,
  readLibraryFile,
  realLibraryPath,
  setLibraries,
  statLibraryFile,
  unlessEnded,
  withFiles,
} from '../src/library-files.ts';
import { createMedia } from '../src/media.ts';
import { librariesAt } from './helpers/library-files.ts';
import { pictured } from './helpers/pictured.ts';
import { parseLibraryFile } from '../src/lyrics-metadata.ts';
import { serveFile } from '../src/stream.ts';

const A = '/music/a', B = '/music/b';
function setup(roots = [A, B]) {
  const lanes = createLibraryLanes();
  lanes.setLibraries(librariesAt(...roots));
  const going: string[] = [], ends = new Map<string, () => void>();
  /** A call which hangs until it is let go. */
  const hang = (path: string, options?: LibraryCall) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    ends.set(path, resolve);
    const done = lanes.call(path, async () => {
      going.push(path);
      await promise;
    }, options);
    void done.catch(() => {});
    return done;
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve));
  return {
    lanes,
    going,
    hang,
    let: (path: string) => ends.get(path)!(),
    settle,
  };
}
const many = (root: string, count: number, name = 'song') =>
  Array.from({ length: count }, (_, i) => `${root}/${name}-${i}`);

Deno.test('ordinary calls leave four places of a library to its sound', async () => {
  const { going, hang, settle } = setup();
  many(A, 100).forEach((path) => hang(path));
  await settle();
  assertEquals(going, many(A, 4));
  many(A, 100, 'sound').forEach((path) => hang(path, { sound: true }));
  await settle();
  assertEquals(going, [...many(A, 4), ...many(A, 4, 'sound')]);
});

Deno.test('a library which hangs leaves the others their places', async () => {
  const { going, hang, settle } = setup();
  many(A, 50).forEach((path) => hang(path, { sound: true }));
  many(B, 50).forEach((path) => hang(path, { sound: true }));
  await settle();
  assertEquals(going, [...many(A, 8), ...many(B, 8)]);
});

Deno.test('24 calls are the most, whatever the number of libraries', async () => {
  const roots = ['/1', '/2', '/3', '/4'];
  const { going, hang, settle } = setup(roots);
  for (const root of roots) {
    many(root, 20).forEach((path) => hang(path, { sound: true }));
  }
  await settle();
  assertEquals(going.length, 24);
});

Deno.test('a call which returns gives its place to the next in the queue', async () => {
  const { going, hang, settle, let: end } = setup();
  many(A, 6).forEach((path) => hang(path));
  end(`${A}/song-2`);
  await settle();
  assertEquals(going, many(A, 5));
});

Deno.test('a waiting call whose request is gone leaves the queue', async () => {
  const { going, hang, settle, let: end } = setup();
  const gone = new AbortController();
  many(A, 4).forEach((path) => hang(path));
  const left = hang(`${A}/left`, { signal: gone.signal });
  hang(`${A}/next`);
  gone.abort(new Error('gone'));
  await assertRejects(() => left, Error, 'gone');
  end(`${A}/song-0`);
  await settle();
  assertEquals(going, [...many(A, 4), `${A}/next`]);
});

Deno.test('a hanging call keeps its place, also when its request is gone', async () => {
  const { going, hang, settle } = setup();
  const gone = new AbortController();
  many(A, 4).forEach((path) => hang(path, { signal: gone.signal }));
  hang(`${A}/next`);
  gone.abort();
  await settle();
  assertEquals(going, many(A, 4));
});

Deno.test('a request which is gone starts no call', async () => {
  const { going, hang } = setup();
  await assertRejects(() =>
    hang(`${A}/song`, { signal: AbortSignal.abort(new Error('gone')) })
  );
  assertEquals(going, []);
});

Deno.test('files outside the libraries wait for nobody', async () => {
  const { going, hang, settle } = setup();
  const outside = ['/data/cache', '/music/album', '/music/abc'];
  many(A, 9).forEach((path) => hang(path));
  outside.forEach((path) => hang(path));
  await settle();
  assertEquals(new Set(going), new Set([...many(A, 4), ...outside]));
});

Deno.test('who asks for the same at once gets the same answer, the next asks anew', async () => {
  const { lanes } = setup();
  let asked = 0;
  const { promise, resolve } = Promise.withResolvers<void>();
  const look = async () => {
    const answer = ++asked;
    await promise;
    return answer;
  };
  const both = [1, 2].map(() => lanes.joined(`${A}/song`, look));
  const other = lanes.joined(`${A}/other`, look);
  resolve();
  assertEquals(await Promise.all([...both, other]), [1, 1, 2]);
  assertEquals(await lanes.joined(`${A}/song`, look), 3);
});

Deno.test('who asks for the same at once gets the same error, the next asks anew', async () => {
  const { lanes } = setup();
  let asked = 0;
  const look = () => Promise.reject(new Error(`failure ${++asked}`));
  const both = [1, 2].map(() => lanes.joined(`${A}/song`, look));
  for (const one of both) await assertRejects(() => one, Error, 'failure 1');
  await assertRejects(
    () => lanes.joined(`${A}/song`, look),
    Error,
    'failure 2',
  );
});

async function song(
  test: (path: string, bytes: Uint8Array<ArrayBuffer>) => Promise<void>,
) {
  const root = await Deno.makeTempDir({ prefix: 'melofon-files-' });
  const bytes = new Uint8Array(5_000_000).map((_, i) => i % 251);
  await Deno.writeFile(`${root}/song`, bytes);
  setLibraries([{ id: 'music', path: root }]);
  try {
    await test(`${root}/song`, bytes);
  } finally {
    setLibraries([]);
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test('only who listens gets the places for sound', async () => {
  await song(async (path) => {
    const mp3 = `${path}.mp3`, media = createMedia();
    await pictured(mp3, undefined, { TIT2: 'Song' });
    const { promise, resolve } = Promise.withResolvers<void>();
    const held = many(path, 4).map((other) =>
      libraryCall(other, () => promise)
    );
    let looked = 0;
    const looks = [
      media.probe(mp3),
      media.describeAudio(mp3),
      media.fingerprint(mp3),
      media.captions(mp3, 0, 'srt'),
    ].map((look: Promise<unknown>) => look.finally(() => looked++));
    try {
      assertEquals((await media.probe(mp3, { sound: true })).hasAudio, true);
      assert(await media.describeAudio(mp3, { sound: true }));
      const sound = await media.decodePcm(mp3);
      assertEquals((await sound!.next()).done, false);
      await sound!.return();
      const mp3Stream = await media.transcodeAudio(mp3, 'mp3');
      await mp3Stream!.stream.cancel();
      assertEquals(looked, 0);
    } finally {
      resolve();
      await Promise.all([...held, ...looks]);
      await media.close();
    }
  });
});

Deno.test('closing a song and seeking in it need a place, too', async () => {
  await song(async (path) => {
    const mp3 = `${path}.mp3`, media = createMedia();
    await pictured(mp3, undefined, { TIT2: 'Song' });
    const { promise, resolve } = Promise.withResolvers<void>();
    const hold = (sound: boolean) =>
      many(path, 4).map((other) =>
        libraryCall(other, () => promise, { sound })
      );
    const done: string[] = [];
    try {
      const sound = (await media.decodePcm(mp3))!;
      await sound.next();
      const held = [...hold(false), ...hold(true)];
      const closing = sound.return().then(() => done.push('closed'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      assertEquals(done, []);
      resolve();
      await Promise.all([...held, closing]);
      assertEquals(done, ['closed']);
      const middle = (await media.decodePcm(mp3, { startMs: 100 }))!;
      assertEquals((await middle.next()).done, false);
      await middle.return();
    } finally {
      resolve();
      await media.close();
    }
  });
});

Deno.test('a path is resolved on another thread before its file is opened', async () => {
  await song(async (path) => {
    const { open, realPath } = Deno, order: string[] = [];
    const resolving = Promise.withResolvers<void>();
    Deno.realPath = async (path) => {
      order.push('resolve');
      await resolving.promise;
      const real = await realPath(path);
      order.push('resolved');
      return real;
    };
    Deno.open = (path, options) => {
      order.push('open');
      return open(path, options);
    };
    try {
      const opening = openLibraryFile(path);
      await new Promise((resolve) => setTimeout(resolve));
      assertEquals(order, ['resolve']);
      resolving.resolve();
      (await opening).close();
      assertEquals(order, ['resolve', 'resolved', 'open']);
    } finally {
      Object.assign(Deno, { open, realPath });
    }
  });
});

Deno.test('a file is read whole, in part, and as a stream', async () => {
  await song(async (path, bytes) => {
    assertEquals(await readLibraryFile(path), bytes);
    const part = await openLibraryFile(path);
    await part.seek(1000, Deno.SeekMode.Start);
    assertEquals(
      await new Response(libraryFileBody(part, 3_000_000)).bytes(),
      bytes.subarray(1000, 3_001_000),
    );
    const none = await openLibraryFile(path);
    assertEquals(
      await new Response(libraryFileBody(none, 0)).bytes(),
      new Uint8Array(),
    );
    const stream = await openLibraryFile(path);
    assertEquals(await new Response(stream.readable).bytes(), bytes);
  });
});

/** Counts how often a file is closed, and can let a call on it fail. */
function opened(fails?: 'read' | 'seek') {
  const { open } = Deno, files = { opened: 0, closed: 0 };
  const broken = new Error('The disk is broken');
  Deno.open = async (...args) => {
    const file = await open(...args), close = file.close.bind(file);
    files.opened++;
    return Object.assign(file, {
      close() {
        files.closed++;
        close();
      },
      ...(fails ? { [fails]: () => Promise.reject(broken) } : {}),
    });
  };
  return { files, broken, restore: () => void (Deno.open = open) };
}

Deno.test('a file whose reading or seeking fails is closed once, and the error is told', async () => {
  await song(async (path) => {
    const read = opened('read');
    try {
      assertEquals(
        await readLibraryFile(path).catch((error) => error),
        read.broken,
      );
      const body = (await openLibraryFile(path)).readable.getReader();
      assertEquals(await body.read().catch((error) => error), read.broken);
      await body.cancel().catch(() => {});
      assertEquals(read.files, { opened: 2, closed: 2 });
    } finally {
      read.restore();
    }
    const seek = opened('seek');
    try {
      const request = new Request('http://melofon.home/', {
        headers: { range: 'bytes=5-9' },
      });
      assertEquals(
        await serveFile(request, path).catch((error) => error),
        seek.broken,
      );
      assertEquals(seek.files, { opened: 1, closed: 1 });
    } finally {
      seek.restore();
    }
  });
});

Deno.test('who leaves while a piece is read closes the file once', async () => {
  await song(async (path) => {
    const { files, restore } = opened();
    try {
      const file = await openLibraryFile(path);
      const piece = Promise.withResolvers<null>();
      const asked = Promise.withResolvers<void>();
      file.read = () => {
        asked.resolve();
        return piece.promise;
      };
      const body = file.readable.getReader(), reading = body.read();
      await asked.promise;
      await body.cancel();
      piece.reject(new Deno.errors.BadResource('closed'));
      assertEquals((await reading).done, true);
      assertEquals(files, { opened: 1, closed: 1 });
    } finally {
      restore();
    }
  });
});

Deno.test('a body nobody reads closes its file', async () => {
  await song(async (path) => {
    const file = await openLibraryFile(path);
    await libraryFileBody(file).cancel();
    await assertRejects(() => file.stat(), Deno.errors.BadResource);
  });
});

Deno.test('facts, folders and real paths are those of the disk', async () => {
  await song(async (path, bytes) => {
    const folder = path.slice(0, path.lastIndexOf('/'));
    assertEquals((await statLibraryFile(path)).size, bytes.length);
    assertEquals(await realLibraryPath(path), await Deno.realPath(path));
    for (const list of [listFolderNow, listFolderToShow]) {
      assertEquals((await list(folder)).map((entry) => entry.name), ['song']);
    }
    await assertRejects(
      () => statLibraryFile(`${path}-gone`),
      Deno.errors.NotFound,
    );
  });
});

Deno.test('who opens a file itself gets its path resolved, and its own error', async () => {
  await song(async (path) => {
    const made = `${path}-new`;
    const write = () => Deno.writeTextFile(made, 'new', { createNew: true });
    await openingLibraryCall(made, write);
    assertEquals(await Deno.readTextFile(made), 'new');
    await assertRejects(
      () => openingLibraryCall(made, write),
      Deno.errors.AlreadyExists,
    );
    await assertRejects(
      () => openLibraryFile(`${path}-gone`),
      Deno.errors.NotFound,
      'open',
    );
    await assertRejects(() => parseLibraryFile(`${path}-gone`));
  });
});

Deno.test('who compares before and after never gets an earlier answer', async () => {
  await song(async (path) => {
    for (
      const [name, look] of [
        ['stat', statLibraryFile],
        ['lstat', lstatLibraryFile],
      ] as const
    ) {
      const native = Deno[name];
      let asked = 0;
      Object.assign(Deno, {
        [name]: (path: string) => (asked++, native(path)),
      });
      try {
        await Promise.all([look(path), look(path)]);
        assertEquals(asked, 2);
      } finally {
        Object.assign(Deno, { [name]: native });
      }
    }
  });
});

Deno.test('whether a file may be written is asked of the disk', async () => {
  await song(async (path) => {
    await mayWriteLibrary(path);
    await Deno.chmod(path, 0o400);
    await assertRejects(() => mayWriteLibrary(path));
    await mayWriteLibrary(path, 4);
  });
});

Deno.test('only what people are shown may be older than the question', async () => {
  await song(async (path) => {
    const folder = path.slice(0, path.lastIndexOf('/')), { readDir } = Deno;
    const { promise, resolve } = Promise.withResolvers<void>();
    Deno.readDir = async function* (path) {
      Deno.readDir = readDir;
      const before = await Array.fromAsync(readDir(path));
      await promise;
      yield* before;
    };
    const names = (entries: readonly Deno.DirEntry[]) =>
      entries.map(({ name }) => name).sort();
    try {
      const first = listFolderToShow(folder);
      await new Promise((resolve) => setTimeout(resolve));
      await Deno.writeTextFile(`${folder}/new`, '');
      const second = listFolderToShow(folder);
      assertEquals(names(await listFolderNow(folder)), ['new', 'song']);
      resolve();
      assertEquals(names(await first), ['song']);
      assertEquals(names(await second), ['song']);
      assertEquals(names(await listFolderToShow(folder)), ['new', 'song']);
    } finally {
      Deno.readDir = readDir;
      resolve();
    }
  });
});

/** Two lives of one folder, and one of another. */
function lives() {
  const lanes = createLibraryLanes(), order: string[] = [];
  const music = { id: 'music', path: A }, other = { id: 'other', path: B };
  lanes.setLibraries([music, other]);
  const first = lanes.lifeOf(music);
  /** Lent work, which goes on until it is let. */
  const lent = (life: typeof first, name: string) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const begun = Promise.withResolvers<LibraryFiles>();
    const work = lanes.withFiles(life, async (files) => {
      order.push(`${name} begins`);
      begun.resolve(files);
      await promise;
      order.push(`${name} ends`);
    });
    void work.catch(() => {});
    return { work, files: begun.promise, end: resolve };
  };
  return {
    lanes,
    order,
    music,
    other,
    first,
    lent,
    settle: () => new Promise((resolve) => setTimeout(resolve)),
  };
}

Deno.test('a library lives until it is removed or has another folder', () => {
  const { lanes, music, other, first } = lives();
  lanes.setLibraries([{ ...music }, other]);
  assertEquals(lanes.lifeOf(music), first);
  assertEquals([first.phase, first.signal.aborted], ['open', false]);
  lanes.setLibraries([{ ...music, path: '/music/c' }, other]);
  assertEquals(first.phase, 'gone');
  assert(first.signal.reason instanceof LibraryGoneError);
  assertThrows(() => lanes.lifeOf(music), LibraryGoneError);
  const second = lanes.lifeOf({ ...music, path: '/music/c' });
  lanes.setLibraries([music, other]);
  assertEquals([second.phase, lanes.lifeOf(music).phase], ['gone', 'open']);
  const third = lanes.lifeOf(music);
  assert(third !== first);
  // It left and came back before anybody looked.
  lanes.setLibraries([music, other], 'music');
  assertEquals(third.phase, 'gone');
  assert(lanes.lifeOf(music) !== third);
  const last = lanes.lifeOf(other);
  lanes.setLibraries([music]);
  assertEquals(last.phase, 'gone');
  assertThrows(() => lanes.lifeOf(other), LibraryGoneError);
});

Deno.test('a life is over after its last call and its last lent work', async () => {
  const t = lives();
  const work = t.lent(t.first, 'work'), files = await work.files;
  const calls = ['a call', 'a call by path'].map(() =>
    Promise.withResolvers<void>()
  );
  const own = files.call(`${A}/1`, () => calls[0].promise);
  const byPath = t.lanes.call(`${A}/2`, () => calls[1].promise);
  t.lanes.setLibraries([t.other]);
  t.lanes.setLibraries([t.music, t.other]);
  const next = t.lent(t.lanes.lifeOf(t.music), 'next');
  // Whoever waits for the call is let go, and no other call begins.
  await assertRejects(() => own, LibraryGoneError);
  await assertRejects(
    () => files.call(`${A}/3`, () => Promise.reject(new Error('It began'))),
    LibraryGoneError,
  );
  for (const end of [work.end, calls[0].resolve, calls[1].resolve]) {
    await t.settle();
    assertEquals(t.order.includes('next begins'), false);
    end();
  }
  await Promise.all([work.work, byPath]);
  await next.files;
  next.end();
  await assertRejects(() => t.lent(t.first, 'late').work, LibraryGoneError);
  assertEquals(t.order.slice(0, 3), [
    'work begins',
    'work ends',
    'next begins',
  ]);
});

Deno.test('work of a new life with the same files begins after the earlier one is over', async () => {
  const t = lives();
  const old = t.lent(t.first, 'old');
  await old.files;
  t.lanes.setLibraries([t.music, t.other], 'music');
  const next = t.lent(t.lanes.lifeOf(t.music), 'new');
  // Another folder has nothing to wait for.
  const aside = t.lent(t.lanes.lifeOf(t.other), 'other');
  await aside.files;
  await t.settle();
  assertEquals(t.order, ['old begins', 'other begins']);
  // A life that ends while it waits begins nothing, and the next one waits on.
  t.lanes.setLibraries([t.music, t.other], 'music');
  await assertRejects(() => next.work, LibraryGoneError);
  const last = t.lent(t.lanes.lifeOf(t.music), 'last');
  await t.settle();
  old.end();
  await last.files;
  assertEquals(t.order.slice(2), ['old ends', 'last begins']);
  last.end();
  aside.end();
});

Deno.test('a stop ends every life, and says so instead of "gone"', async () => {
  const t = lives(), work = t.lent(t.first, 'work'), files = await work.files;
  const disk = Promise.withResolvers<void>();
  // The last two wait in the queue, and never begin.
  const calls = many(A, 6).map((path) =>
    files.call(path, () => {
      t.order.push(path);
      return disk.promise;
    })
  );
  await t.settle();
  t.lanes.stop();
  for (const call of calls) await assertRejects(() => call, LibraryStopped);
  assertThrows(() => t.lanes.lifeOf(t.other), LibraryStopped);
  await assertRejects(() => files.look(`${A}/1`), LibraryStopped);
  work.end();
  await work.work;
  // The next start in this process waits for what the disk still does.
  t.lanes.start();
  t.lanes.setLibraries([t.music, t.other]);
  const next = t.lent(t.lanes.lifeOf(t.music), 'next');
  await t.settle();
  assertEquals(t.order, ['work begins', ...many(A, 4), 'work ends']);
  disk.resolve();
  await next.files;
  next.end();
});

Deno.test('work of a new life waits for a call that began in the former folder after its life had ended', async () => {
  const t = lives(), disk = Promise.withResolvers<void>();
  const call = (name: string) =>
    t.lanes.call(`${A}/${name}`, () => {
      t.order.push(`${name} begins`);
      return disk.promise.then(() => void t.order.push(`${name} ends`));
    });
  // Nothing was going on when the library left. An upload goes on there.
  t.lanes.setLibraries([{ ...t.music, path: '/music/c' }, t.other]);
  const upload = call('upload');
  t.lanes.setLibraries([t.music, t.other]);
  const second = t.lanes.lifeOf(t.music), work = t.lent(second, 'work');
  // Whoever comes now belongs to the new life, and is not waited for.
  const beside = call('beside');
  await t.settle();
  assertEquals(t.order, ['upload begins', 'beside begins']);
  disk.resolve();
  await work.files;
  assertEquals(t.order.at(-1), 'work begins');
  assert(t.order.includes('upload ends'));
  work.end();
  await Promise.all([upload, beside, work.work]);
});

Deno.test('songs in a former folder keep its lanes until a scan', async () => {
  const { lanes, hang, going, let: end, settle } = setup();
  lanes.setLibraries([{ id: A, path: B }, { id: 'new', path: `${B}/x` }]);
  const calls = many(A, 5).map((path) => hang(path));
  await settle();
  assertEquals(going.length, 4);
  for (const path of many(A, 4)) end(path);
  await settle();
  end(many(A, 5)[4]);
  await Promise.all(calls);
});

Deno.test('the files of a library are only those in its folder', async () => {
  const t = lives(), { files, end } = t.lent(t.first, 'work');
  for (const path of [B, `${A}b/1`, '/']) {
    await assertRejects(
      async () => await (await files).look(path),
      Error,
      'not in its library',
    );
  }
  end();
});

Deno.test('only the end of a life is no answer', () => {
  assertEquals(unlessEnded(new Deno.errors.NotFound()), null);
  for (const end of [new LibraryGoneError(), new LibraryStopped()]) {
    assertThrows(() => unlessEnded(end));
  }
});

Deno.test('a song sounds the same by its path and by the files of its library', async () => {
  await song(async (path) => {
    const mp3 = `${path}.mp3`, media = createMedia();
    await pictured(mp3, undefined, { TIT2: 'Song' });
    const root = path.slice(0, path.lastIndexOf('/'));
    const library = { id: 'music', path: root }, life = lifeOf(library);
    try {
      const byPath = await media.fingerprint(mp3);
      assert(byPath.fingerprint);
      await withFiles(life, async (files) => {
        assertEquals(await media.fingerprint({ files, path: mp3 }), byPath);
        setLibraries([]);
        await assertRejects(
          () => media.fingerprint({ files, path: mp3 }),
          LibraryGoneError,
        );
      });
      // It has closed what it had opened, or the next life would wait for it.
      setLibraries([library]);
      await withFiles(lifeOf(library), () => Promise.resolve());
    } finally {
      await media.close();
    }
  });
});
