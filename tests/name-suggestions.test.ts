import { assert, assertEquals, assertRejects } from '@std/assert';
import { dirname } from 'node:path';
import { createLibraries } from '../src/libraries.ts';
import { LibraryError } from '../src/library-errors.ts';
import {
  setLibraries,
  startLibraryCalls,
  stopLibraryCalls,
} from '../src/library-files.ts';
import { createMedia } from '../src/media.ts';
import {
  createNameSuggestions,
  type NameDetails,
} from '../src/name-suggestions.ts';
import { defaultNamingTemplate } from '../src/naming.ts';
import { scanLibrary } from '../src/scan.ts';
import { openStore } from '../src/store/index.ts';
import { createNotify } from '../src/notify.ts';
import { pictured } from './helpers/pictured.ts';
import { engineFor, tree } from './helpers/relocation-library.ts';

type Names = Parameters<typeof createNameSuggestions>[0];

async function setup(options: Partial<Names> = {}) {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-names-' });
  const root = `${dir}/music`;
  await Deno.mkdir(root);
  const store = await openStore(`${dir}/db`);
  const library = await createLibraries(store).add('Music', root);
  const names = createNameSuggestions({ store, ...options });
  let songs = 0;
  async function song(
    path: string,
    tags: Partial<Record<'TIT2' | 'TRCK' | 'TALB' | 'TPE2' | 'TPOS', string>> =
      {},
  ) {
    const place = `${root}/${path}`;
    await Deno.mkdir(dirname(place), { recursive: true });
    await pictured(place, undefined, {
      TIT2: 'One',
      TRCK: '1',
      TALB: 'Tide',
      TPE2: 'Mira',
      TPE1: 'Mira',
      TDRC: '2011',
      ...tags,
    });
    await Deno.truncate(place, (await Deno.stat(place)).size - 420 * ++songs);
  }
  async function file(path: string) {
    await Deno.mkdir(dirname(`${root}/${path}`), { recursive: true });
    await Deno.writeTextFile(`${root}/${path}`, path);
  }
  return {
    root,
    store,
    library,
    names,
    song,
    file,
    scan: () => scanLibrary(store, createMedia()),
    /** What is suggested now, by the album's first folder. */
    async suggested() {
      await names.refresh();
      const { rows } = await store.candidates.page({
        kind: 'path',
        state: 'open',
        offset: 0,
        limit: 100,
      });
      return Object.fromEntries(
        rows.map((row) => [row.origin, {
          ...row,
          names: row.details.names as NameDetails,
        }]),
      );
    },
    async close() {
      await names.close();
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}
type Fixture = Awaited<ReturnType<typeof setup>>;
function namesTest(
  name: string,
  work: (t: Fixture) => Promise<void>,
  options?: Partial<Names>,
) {
  Deno.test(name, async () => {
    const t = await setup(options);
    try {
      await t.names.change(t.library.id, { enabled: true });
      await work(t);
    } finally {
      await t.close();
    }
  });
}
const pairs = (names: NameDetails) =>
  Object.fromEntries(names.files.map((file) => [file.old, file.new]));

namesTest(
  'a cue sheet is told also when its folder keeps its name',
  async (t) => {
    const to = 'Mira/Tide (2011)';
    await t.song(`${to}/a.mp3`);
    await t.file(`${to}/album.cue`);
    await t.file(`${to}/notes.xyz`);
    await t.file(`${to}/cover.jpg`);
    await t.scan();
    const { names } = (await t.suggested())[to];
    assertEquals(pairs(names), { [`${to}/a.mp3`]: `${to}/01 One.mp3` });
    // Everything else is where it belongs.
    assertEquals([names.staying, names.stayingCount], [[{
      path: `${to}/album.cue`,
      reason: 'names_old_files',
    }], 1]);
  },
);

namesTest(
  'a suggestion lists everything that moves and everything that stays',
  async (t) => {
    await t.song('In/a.mp3');
    await t.song('In/b.mp3', { TIT2: 'Two', TRCK: '2' });
    const hash = '0'.repeat(64);
    for (
      const name of [
        'a.lrc',
        `b.lyrics-${hash}.txt`,
        'cover.jpg',
        'Front.PNG',
        'booklet 02.jpg',
        'holiday.jpg',
        'album.cue',
        'all.m3u8',
        'broken.mp3',
        'notes.xyz',
        '.DS_Store',
        'Scans/page.jpg',
      ]
    ) await t.file(`In/${name}`);
    await t.scan();
    const before = await tree(t.root);
    const { In } = await t.suggested();
    const to = 'Mira/Tide (2011)';
    assertEquals(pairs(In.names), {
      'In/a.mp3': `${to}/01 One.mp3`,
      'In/a.lrc': `${to}/01 One.lrc`,
      'In/b.mp3': `${to}/02 Two.mp3`,
      [`In/b.lyrics-${hash}.txt`]: `${to}/02 Two.lyrics-${hash}.txt`,
      'In/Front.PNG': `${to}/Front.PNG`,
      'In/booklet 02.jpg': `${to}/booklet 02.jpg`,
      'In/cover.jpg': `${to}/cover.jpg`,
    });
    assertEquals(
      Object.fromEntries(
        In.names.staying.map(({ path, reason }) => [path, reason]),
      ),
      {
        'In/.DS_Store': 'unknown',
        'In/Scans': 'folder',
        'In/album.cue': 'names_old_files',
        'In/all.m3u8': 'names_old_files',
        'In/broken.mp3': 'unreadable_song',
        'In/holiday.jpg': 'unknown',
        'In/notes.xyz': 'unknown',
      },
    );
    const { from, songCount, stayingCount, sharedFolders, otherAccess } =
      In.names;
    assertEquals([from, In.names.to], [['In'], to]);
    assertEquals([songCount, stayingCount], [2, 7]);
    assertEquals([sharedFolders, otherAccess], [[], null]);
    // Looking has changed nothing.
    assertEquals(await tree(t.root), before);
  },
);

namesTest(
  'from a folder with other albums only the songs and their lyrics go',
  async (t) => {
    await t.song('Downloads/a.mp3');
    await t.song('Downloads/x.mp3', { TALB: 'Ebb' });
    await t.file('Downloads/a.lrc');
    await t.file('Downloads/cover.jpg');
    await t.file('Downloads/notes.txt');
    await t.scan();
    await t.names.refresh();
    const { rows } = await t.store.candidates.page({
      kind: 'path',
      offset: 0,
      limit: 9,
    });
    const all = rows.map((row) => row.details.names as NameDetails);
    assertEquals(all.map((names) => names.sharedFolders), [
      ['Downloads'],
      ['Downloads'],
    ]);
    assertEquals(all.flatMap((names) => names.files.map((f) => f.old)).sort(), [
      'Downloads/a.lrc',
      'Downloads/a.mp3',
      'Downloads/x.mp3',
    ]);
    assert(all.every((names) => names.staying.length === 0));
  },
);

namesTest(
  'several discs come together, with the cover that is shown today',
  async (t) => {
    await t.song('T/CD1/1.mp3', { TPOS: '1' });
    await t.song('T/CD2/1.mp3', { TPOS: '2' });
    await t.file('T/CD1/cover.jpg');
    await t.file('T/CD2/cover.jpg');
    await t.file('T/CD2/back.jpg');
    await t.scan();
    const [{ names }] = Object.values(await t.suggested());
    const to = 'Mira/Tide (2011)';
    assertEquals(pairs(names), {
      'T/CD1/1.mp3': `${to}/1-01 One.mp3`,
      'T/CD2/1.mp3': `${to}/2-01 One.mp3`,
      'T/CD1/cover.jpg': `${to}/cover.jpg`,
      'T/CD2/back.jpg': `${to}/back.jpg`,
    });
    assertEquals(names.staying, [
      { path: 'T/CD2/cover.jpg', reason: 'same_name' },
    ]);
    assertEquals(names.from.sort(), ['T/CD1', 'T/CD2']);
  },
);

namesTest(
  'a folder that exists in another spelling is used as it is',
  async (t) => {
    await t.song('mira/Ebb (2011)/01 One.mp3', { TALB: 'Ebb' });
    await t.song('In/a.mp3');
    await t.scan();
    const suggested = await t.suggested();
    // The other album differs from its name in capital letters only.
    assertEquals(Object.keys(suggested), ['In']);
    assertEquals(pairs(suggested.In.names), {
      'In/a.mp3': 'mira/Tide (2011)/01 One.mp3',
    });
  },
);

namesTest('what would be refused is not offered', async (t) => {
  await t.song('In/a.mp3');
  await t.file('Mira/Tide (2011)/01 ONE.mp3.part');
  await t.file('Mira/Tide (2011)/01 ONE.MP3');
  await t.scan();
  assertEquals(await t.suggested(), {});
  await Deno.remove(`${t.root}/Mira/Tide (2011)/01 ONE.MP3`);
  assertEquals(Object.keys(await t.suggested()), ['In']);
  await Deno.chmod(t.root, 0o550);
  try {
    assertEquals(await t.suggested(), {});
    const { problem } = await t.names.preview(t.library.id, '{album}/{title}');
    assertEquals(problem, {
      code: 'library_read_only',
      message: 'The library is read-only.',
    });
  } finally {
    await Deno.chmod(t.root, 0o750);
  }
});

namesTest('a library that refuses the trials says why', async (t) => {
  // Permissions keep root from nothing.
  if (Deno.uid() === 0) return;
  await t.song('In/a.mp3');
  await t.scan();
  await Deno.mkdir(`${t.root}/.melofon`);
  await Deno.chmod(`${t.root}/.melofon`, 0o500);
  assertEquals(await t.suggested(), {});
  const { problem } = await t.names.preview(t.library.id, '{album}/{title}');
  assertEquals(problem, {
    code: 'library_read_only',
    message: 'The library is read-only.',
  });
});

Deno.test('a library that becomes read-only while it is looked at gets no suggestions', async () => {
  let isReadOnly = true, count = 0;
  const t = await setup({
    trials: {
      accessProblem: () =>
        Promise.resolve(isReadOnly && count++ ? 'library_read_only' : null),
    },
  });
  try {
    await t.names.change(t.library.id, { enabled: true });
    await t.song('In/a.mp3');
    await t.song('Later/b.mp3', { TALB: 'Ebb' });
    // Each kind of folder is tried once.
    await Deno.chmod(`${t.root}/Later`, 0o700);
    await t.scan();
    assertEquals([await t.suggested(), count], [{}, 2]);
    isReadOnly = false;
    assertEquals(Object.keys(await t.suggested()).sort(), ['In', 'Later']);
  } finally {
    await t.close();
  }
});

Deno.test('a library that fails keeps its suggestions, and the next one gets its own', async () => {
  let broken = '';
  const logged: unknown[] = [];
  const t = await setup({
    log: { event: (id, facts) => void logged.push([id, facts]) },
    trials: {
      writable: (_files, path) =>
        path === broken
          ? Promise.reject(new Error('EIO: i/o error'))
          : Promise.resolve(true),
    },
  });
  try {
    await t.names.change(t.library.id, { enabled: true });
    await t.song('In/a.mp3');
    const other = `${t.root}-other`;
    await Deno.mkdir(other);
    const { id } = await createLibraries(t.store).add('Other', other);
    await t.names.change(id, { enabled: true });
    await t.scan();
    assertEquals(Object.keys(await t.suggested()), ['In']);
    await Deno.mkdir(`${other}/Later`);
    await t.song('../music-other/Later/b.mp3', { TALB: 'Ebb' });
    await t.scan();
    broken = t.root;
    assertEquals(Object.keys(await t.suggested()).sort(), ['In', 'Later']);
    assertEquals(
      logged.map((entry) => {
        const [event, { library }] = entry as [string, { library: string }];
        return [event, library];
      }),
      [['naming_failed', t.library.id]],
    );
  } finally {
    await t.close();
  }
});

for (const end of ['leaves', 'a stop'] as const) {
  const name = end === 'a stop'
    ? 'a stop while one library is looked at ends the look at all of them'
    : 'a library that leaves while it is looked at stops no other';
  Deno.test(name, async () => {
    const logged: string[] = [], asked: string[] = [];
    const t = await setup({
      log: { event: (id) => void logged.push(id) },
      trials: {
        writable({ life, signal }) {
          asked.push(life.id);
          if (end === 'a stop') stopLibraryCalls();
          else if (asked.length === 1) {
            setLibraries(libraries.filter(({ id }) => id !== life.id));
          }
          signal.throwIfAborted();
          return Promise.resolve(true);
        },
      },
    });
    const libraries = [t.library];
    try {
      await Deno.mkdir(`${t.root}-other`);
      libraries.push(
        await createLibraries(t.store).add('Other', `${t.root}-other`),
      );
      await t.song('In/a.mp3');
      await t.song('../music-other/In/b.mp3', { TALB: 'Ebb' });
      await t.scan();
      for (const { id } of libraries) {
        await t.store.naming.set(id, {
          enabled: true,
          template: defaultNamingTemplate,
        });
      }
      const suggested = Object.values(await t.suggested());
      assertEquals(
        suggested.map(({ libraryId }) => libraryId),
        end === 'a stop' ? [] : [asked[1]],
      );
      assertEquals([asked.length, logged], [end === 'a stop' ? 1 : 2, []]);
    } finally {
      startLibraryCalls();
      await t.close();
    }
  });
}

namesTest(
  'a dismissed suggestion stays dismissed until its names are others',
  async (t) => {
    await t.song('In/a.mp3');
    await t.scan();
    const first = (await t.suggested()).In;
    // Another look finds the same one.
    assertEquals((await t.suggested()).In.id, first.id);
    // More lyrics are no new question, but they are listed.
    await t.file('In/a.lrc');
    const later = (await t.suggested()).In;
    assertEquals([later.id, later.names.files.length], [first.id, 2]);
    await t.store.candidates.reject(first.id);
    assertEquals(await t.suggested(), {});
    await t.names.change(t.library.id, { template: '{album}/{title}' });
    const other = (await t.suggested()).In;
    assertEquals(pairs(other.names)['In/a.mp3'], 'Tide/One.mp3');
    await t.names.change(t.library.id, { enabled: false });
    assertEquals(await t.suggested(), {});
  },
);

namesTest(
  "the artist's picture goes with the last album that leaves",
  async (t) => {
    await t.song('m/Tide/a.mp3');
    await t.song('m/Ebb/a.mp3', { TALB: 'Ebb' });
    await t.file('m/artist.jpg');
    await t.scan();
    const suggested = await t.suggested();
    for (const { names } of Object.values(suggested)) {
      assertEquals(names.files.length, 1);
    }
    // Both are accepted before the first one moves.
    const engine = engineFor(t.store, { current: t.names.current });
    for (const { id, entityId, names } of Object.values(suggested)) {
      await engine.add({
        id,
        albumId: entityId,
        libraryId: t.library.id,
        otherAccess: false,
        files: names.files,
      });
    }
    for (const { id } of Object.values(suggested)) {
      const moved = (await engine.move(id))!;
      assertEquals([moved.state, moved.target, moved.problem], [
        'done',
        'new',
        null,
      ]);
    }
    const { files, folders } = await tree(t.root);
    assertEquals(Object.keys(files).sort(), [
      'Mira/Ebb (2011)/01 One.mp3',
      'Mira/Tide (2011)/01 One.mp3',
      'Mira/artist.jpg',
    ]);
    assert(!folders['m']);
  },
);

namesTest(
  'an album is asked about again when something changed since the yes',
  async (t) => {
    await t.song('In/a.mp3');
    await t.scan();
    const { In } = await t.suggested();
    const engine = engineFor(t.store, { current: t.names.current });
    const move = async () => {
      await engine.add({
        id: In.id,
        albumId: In.entityId,
        libraryId: t.library.id,
        otherAccess: false,
        files: In.names.files,
      });
      const { target, problem } = (await engine.move(In.id))!;
      return [target, problem?.code];
    };
    await t.file('In/a.lrc');
    assertEquals(await move(), ['old', 'suggestion_changed']);
    await Deno.remove(`${t.root}/In/a.lrc`);
    await t.names.change(t.library.id, { template: '{album}/{title}' });
    assertEquals(await move(), ['old', 'suggestion_changed']);
    assert(await Deno.stat(`${t.root}/In/a.mp3`));
    await t.names.change(t.library.id, {
      template: '{albumArtist}/{album} ({year})/{track} {title}',
    });
    assertEquals(await move(), ['new', undefined]);
  },
);

namesTest(
  'a suggestion tells when new folders would belong to somebody else',
  async (t) => {
    await t.song('Mira/in/a.mp3');
    await t.scan();
    const [{ names }] = Object.values(await t.suggested());
    assertEquals(names.otherAccess, 'Mira/Tide (2011)');
  },
  {
    trials: {
      accessProblem: () => Promise.resolve('folder_access'),
    },
  },
);

namesTest(
  'the preview counts every album and says why some get no names',
  async (t) => {
    await t.song('In/a.mp3');
    await t.song('Mira/Ebb (2011)/01 One.mp3', { TALB: 'Ebb' });
    await t.song('mira2/x.mp3', { TALB: 'Flood', TRCK: '' });
    await t.scan();
    const template = '{albumArtist}/{album} ({year})/{track} {title}';
    const before = await tree(t.root);
    const preview = await t.names.preview(t.library.id, template);
    const { unnamed, ...counts } = preview;
    assertEquals(counts, {
      albumCount: 3,
      renamedCount: 1,
      tidyCount: 1,
      unnamedCount: 1,
      examples: [{ old: 'In/a.mp3', new: 'Mira/Tide (2011)/01 One.mp3' }],
      reasons: [{
        albumCount: 1,
        message: '1 has songs without a track number',
      }],
      problem: null,
    });
    assertEquals(
      unnamed.map(({ name, artistName, code, message }) => [
        name,
        artistName,
        code,
        message,
      ]),
      [['Flood', 'Mira', 'missing_tag', '1 song has no track number.']],
    );
    assertEquals(await tree(t.root), before);
    for (const wrong of ['{album}', '{album}/{nothing}']) {
      const error = await assertRejects(
        () => t.names.preview(t.library.id, wrong),
        LibraryError,
      );
      assertEquals([error.code, error.field], ['invalid_field', 'template']);
      await assertRejects(
        () => t.names.change(t.library.id, { template: wrong }),
        LibraryError,
      );
    }
    await assertRejects(() => t.names.preview('none', template), LibraryError);
  },
);

Deno.test('no library gets suggestions before somebody asks for them', async () => {
  const notify = createNotify();
  const events: string[][] = [];
  notify.subscribe((types) => events.push(types));
  const t = await setup({ notify });
  try {
    await t.song('In/a.mp3');
    await t.scan();
    assertEquals(await t.names.settings(t.library.id), {
      enabled: false,
      template: '{albumArtist}/{album} ({year})/{track} {title}',
    });
    assertEquals(await t.suggested(), {});
    assertEquals(events, []);
    await t.names.change(t.library.id, { enabled: true });
    assertEquals(Object.keys(await t.suggested()), ['In']);
    assertEquals(events, [['libraries'], ['proposals']]);
    // Nothing new, nothing to tell.
    await t.names.refresh();
    assertEquals(events.length, 2);
  } finally {
    await t.close();
  }
});

namesTest(
  'before a move only the folders it touches are looked at, in any spelling',
  async (t) => {
    await t.song('In/a.mp3');
    await t.song('mira/Ebb (2011)/01 One.mp3', { TALB: 'Ebb' });
    await t.song('b.mp3', { TALB: 'Flood', TPE2: 'Nika' });
    await t.song('Else/x.mp3', { TALB: 'Drift', TPE2: 'Elisa' });
    await t.scan();
    const { In } = await t.suggested();
    const near = async (...places: string[]) =>
      (await t.store.catalog.neighbours(t.library.id, In.entityId, places))
        .map(({ place }) => place);
    assertEquals(await near('In/a.mp3', 'Mira/Tide (2011)/'), [
      'mira/Ebb (2011)/01 One.mp3',
    ]);
    assertEquals(await near('new.mp3'), ['b.mp3']);
    assertEquals(await near('None/new.mp3'), []);

    const engine = engineFor(t.store, { current: t.names.current });
    const move = async () => {
      await engine.add({
        id: In.id,
        albumId: In.entityId,
        libraryId: t.library.id,
        otherAccess: false,
        files: In.names.files,
      });
      const { target, problem } = (await engine.move(In.id))!;
      return [target, problem?.code];
    };
    // Since the yes, songs of another album have come to its new folder.
    await t.song('mira/Tide (2011)/09 Else.mp3', { TALB: 'Other' });
    await t.scan();
    assertEquals(await move(), ['old', 'suggestion_changed']);
    await Deno.remove(`${t.root}/mira/Tide (2011)/09 Else.mp3`);
    await t.scan();
    assertEquals(await move(), ['new', undefined]);
  },
);

namesTest(
  'a dismissed suggestion keeps its list up to date, for whoever wants it after all',
  async (t) => {
    await t.song('In/a.mp3');
    await t.scan();
    const { In } = await t.suggested();
    await t.store.candidates.reject(In.id);
    await t.file('In/a.lrc');
    assertEquals(await t.suggested(), {});
    const now = (await t.store.candidates.byId(In.id))!;
    assertEquals(now.state, 'rejected');
    assertEquals(Object.keys(pairs(now.details.names as NameDetails)), [
      'In/a.mp3',
      'In/a.lrc',
    ]);
    // Other names are another suggestion. This one stays what it was.
    await t.names.change(t.library.id, { template: '{album}/{title}' });
    await t.suggested();
    assertEquals(await t.store.candidates.byId(In.id), now);
  },
);
