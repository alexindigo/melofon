import { assertEquals } from '@std/assert';
import {
  createAdminFileNames,
  previewTexts,
} from '../web/src/client/admin-file-names.ts';
import {
  createAdminProposals,
  type Proposal,
} from '../web/src/client/admin-proposals.ts';
import type { ApiOptions } from '../web/src/client/api.ts';
import {
  albumNames,
  movesText,
  namesHeading,
  namesRows,
  namesState,
  needsAccess,
} from '../web/src/client/proposal-names.ts';
import {
  dayRange,
  formatProposalQuery,
  offeredProposalQuery,
  parseProposalQuery,
} from '../web/src/client/proposal-query.ts';
import { tagFixCanDecide } from '../web/src/client/proposal-fields.ts';
import { batchLabel } from '../web/src/client/proposal-review.ts';
import type { SettingsPorts } from '../web/src/client/settings-resource.ts';
import type { AlbumNames } from '../web/src/protocol/admin.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import type { JsonValue, Me, Server } from '../web/src/protocol/types.ts';

function names(changes: Partial<AlbumNames> = {}): AlbumNames {
  const to = 'Mira/Tide (2011)';
  return {
    albumName: 'Tide',
    artistName: 'Mira',
    from: ['In/tide'],
    to,
    songCount: 2,
    files: [
      {
        kind: 'song',
        songId: 'a',
        old: 'In/tide/a.mp3',
        new: `${to}/01 A.mp3`,
      },
      {
        kind: 'lyrics',
        songId: 'a',
        old: 'In/tide/a.lrc',
        new: `${to}/01 A.lrc`,
      },
      {
        kind: 'song',
        songId: 'b',
        old: 'In/tide/b.mp3',
        new: `${to}/02 B.mp3`,
      },
      {
        kind: 'picture',
        songId: null,
        old: 'In/tide/cover.jpg',
        new: `${to}/cover.jpg`,
      },
    ],
    staying: [],
    stayingCount: 0,
    sharedFolders: [],
    otherAccess: null,
    ...changes,
  };
}
function proposal(
  id = 'first',
  details: AlbumNames = names(),
  changes: Partial<Proposal> = {},
): Proposal {
  return {
    id,
    kind: 'path',
    source: 'naming',
    entityType: 'album',
    entityId: `album-${id}`,
    state: 'open',
    origin: 'In/tide',
    confidence: 'medium',
    libraryId: 'fixture',
    imageHash: 'unused',
    imageExt: 'path',
    imageUrl: null,
    foundAtMs: 1,
    decidedAtMs: null,
    publication: { state: 'none', attempts: 0, error: null, updatedAtMs: null },
    files: null,
    refusal: null,
    forecast: null,
    details: { names: details as unknown as JsonValue },
    ...changes,
  };
}
const waiting = {
  state: 'pending',
  attempts: 0,
  error: null,
  updatedAtMs: 1,
} as const;
const cue = { path: 'In/tide/tide.cue', reason: 'names_old_files' } as const;

Deno.test('file names: a row says what moves, what stays, and what breaks', () => {
  assertEquals(namesHeading(proposal()), {
    title: 'Tide',
    about: 'Mira, 2 songs. 4 files move.',
  });
  const staying = names({ staying: [cue], stayingCount: 1 });
  assertEquals(
    namesHeading(proposal('x', staying)).about,
    "Mira, 2 songs. 4 files move, 1 stays. tide.cue names the old files, and won't find them any more.",
  );
  assertEquals(
    namesHeading(proposal('x', staying, { state: 'accepted' })).about,
    "Mira, 2 songs. 4 files moved, 1 stayed. tide.cue names the old files, and won't find them any more.",
  );
  const two = names({
    staying: [cue, { ...cue, path: 'In/tide/all.m3u' }],
    stayingCount: 2,
  });
  assertEquals(
    namesHeading(proposal('x', two)).about,
    "Mira, 2 songs. 4 files move, 2 stay. 2 cue sheets or playlists name the old files, and won't find them any more.",
  );
  const bare = proposal('x', names(), { details: {} });
  assertEquals(albumNames(bare), null);
  assertEquals(namesHeading(bare).title, 'File names');
});

Deno.test('file names: a short list is whole, a long one opens with a button', () => {
  assertEquals(namesRows(names(), false), {
    folder: { old: 'In/tide/', new: 'Mira/Tide (2011)/' },
    files: [
      { old: 'a.mp3', new: '01 A.mp3', isLyrics: false },
      { old: 'a.lrc', new: '01 A.lrc', isLyrics: true },
      { old: 'b.mp3', new: '02 B.mp3', isLyrics: false },
      { old: 'cover.jpg', new: 'cover.jpg', isLyrics: false },
    ],
    staying: [],
    stayTitle: 'Stay where they are',
    stayNotes: [],
    toggle: null,
  });
  const long = names({
    staying: [cue, { path: 'In/tide/x.nfo', reason: 'unknown' }],
    stayingCount: 5,
    sharedFolders: ['In/tide'],
  });
  const closed = namesRows(long, false);
  assertEquals([closed.files.length, closed.staying, closed.toggle], [
    3,
    [],
    'Show all 9 files',
  ]);
  const open = namesRows(long, true);
  assertEquals([open.files.length, open.toggle], [4, 'Show fewer files']);
  assertEquals(open.staying, [
    {
      name: 'tide.cue',
      reason: "Names the old files, and won't find them any more",
    },
    { name: 'x.nfo', reason: "Melofon doesn't know this file" },
  ]);
  assertEquals(open.stayNotes, [
    'And 3 other files.',
    'Their folder stays, because it is not empty.',
    'Songs of other albums are in In/tide/ too, so everything else stays there.',
  ]);
  const moved = namesRows(long, true, true);
  assertEquals([moved.stayTitle, ...moved.stayNotes], [
    'Stayed where they were',
    'And 3 other files.',
    'Their folder stayed, because it was not empty.',
    'Songs of other albums were in In/tide/ too, so everything else stayed there.',
  ]);
});

Deno.test('file names: a cue sheet beside its album does not keep an old folder', () => {
  const to = 'Mira/Tide (2011)';
  const lists = (...folders: string[]) =>
    folders.map((folder) => ({
      path: `${folder}/tide.cue`,
      reason: 'names_old_files' as const,
    }));
  const notes = (...folders: string[]) =>
    namesRows(
      names({
        from: folders,
        to,
        staying: lists(...folders),
        stayingCount: folders.length,
      }),
      true,
    ).stayNotes;
  assertEquals(notes(to), []);
  assertEquals(notes(to, 'In'), [
    'Their folder stays, because it is not empty.',
  ]);
});

Deno.test('file names: several folders are named by what differs', () => {
  const discs = names({
    from: ['Mira/Tide/CD1', 'Mira/Tide/CD2'],
    files: [
      {
        kind: 'song',
        songId: 'a',
        old: 'Mira/Tide/CD2/a.mp3',
        new: 'Mira/Tide (2011)/2-01 A.mp3',
      },
      {
        kind: 'picture',
        songId: null,
        old: 'mira/artist.jpg',
        new: 'Mira/artist.jpg',
      },
    ],
  });
  const { folder, files } = namesRows(discs, false);
  assertEquals(folder.old, 'Mira/Tide/CD1/ and CD2/');
  assertEquals(files.map(({ old, new: now }) => [old, now]), [
    ['CD2/a.mp3', '2-01 A.mp3'],
    // Outside both folders, so it is written in full.
    ['mira/artist.jpg', 'Mira/artist.jpg'],
  ]);
  assertEquals(
    namesRows(names({ from: ['T/1', 'T/2', 'T/3', 'T/4', 'T/5'] }), false)
      .folder.old,
    'T/1/, 2/, 3/ and 2 others',
  );
  assertEquals(
    namesRows(names({ from: [''] }), false).folder.old,
    "The library's own folder",
  );
});

Deno.test('file names: the state says what an album waits for', () => {
  const pending = proposal('x', names(), { publication: waiting });
  const moves = { albumCount: 198, doneCount: 41, waitingFor: null };
  assertEquals(
    namesState(pending, { ...moves, waitingFor: 'scan' }),
    'Waiting for the scan. The files move by themselves when it ends.',
  );
  assertEquals(
    namesState(pending, { ...moves, waitingFor: 'interrupted' }),
    'Waiting. An earlier move has to be finished first.',
  );
  assertEquals(namesState(pending, moves), 'Moving, or waiting for its turn.');
  assertEquals(namesState(pending, null), 'Moving.');
  assertEquals(
    namesState({ ...pending, state: 'accepted' }, null),
    'Moving back.',
  );
  // The interrupted one itself has a message of its own.
  const error = { code: 'file_exists', message: 'Not finished yet.' };
  assertEquals(
    namesState({ ...pending, publication: { ...waiting, error } }, {
      ...moves,
      waitingFor: 'interrupted',
    }),
    '',
  );
  const state = (changes: Partial<Proposal>) =>
    namesState(proposal('x', names(), changes), null);
  assertEquals(state({}), '');
  assertEquals(state({ state: 'accepted' }), 'Moved.');
  assertEquals(state({ state: 'rejected' }), 'Dismissed.');
  assertEquals(
    state({ state: 'rejected', details: { isUndone: true } }),
    'Undone. The files have their old names again.',
  );

  assertEquals(movesText(moves), '41 of 198 albums done.');
  assertEquals(
    movesText({ ...moves, waitingFor: 'scan' }),
    '41 of 198 albums done. Waiting for the scan.',
  );
  // One album says it in its own row.
  const one = { albumCount: 1, doneCount: 0, waitingFor: null };
  assertEquals(movesText(one), null);
  // Until the scan ends, it can still be stopped.
  assertEquals(
    movesText({ ...one, waitingFor: 'scan' }),
    '1 album is waiting for the scan.',
  );
  assertEquals(movesText({ ...one, waitingFor: 'interrupted' }), null);
  assertEquals(movesText(null), null);
});

Deno.test('file names: a day is found in the calendar of this browser', () => {
  const { from, to } = dayRange('2026-12-30')!;
  assertEquals(new Date(from), new Date(2026, 11, 30));
  assertEquals(new Date(to), new Date(2026, 11, 31));
  for (
    const wrong of [
      '',
      'today',
      '2026-02-30',
      '2026-13-01',
      '0001-01-01',
      '0099-06-15',
    ]
  ) {
    assertEquals(dayRange(wrong), null, wrong);
  }
  const parse = (text: string) => parseProposalQuery(new URLSearchParams(text));
  const query = parse('filter=names&decided=1&day=2026-12-30');
  assertEquals(query.day, '2026-12-30');
  assertEquals(
    formatProposalQuery(query),
    '?filter=names&decided=1&day=2026-12-30',
  );
  // Only moved files have a day here.
  assertEquals(parse('filter=names&day=2026-12-30').day, undefined);
  assertEquals(parse('filter=tags&decided=1&day=2026-12-30').day, undefined);
  assertEquals(parse('filter=names&decided=1&day=soon').day, undefined);
  assertEquals(offeredProposalQuery(query, { refused: true, names: false }), {
    filter: 'all',
    offset: 0,
    openOnly: false,
  });
});

Deno.test('file names: the setting says what a template would do', () => {
  const preview = {
    albumCount: 240,
    renamedCount: 198,
    tidyCount: 14,
    unnamedCount: 28,
    examples: [],
    reasons: [
      { albumCount: 19, message: '19 have no year' },
      { albumCount: 9, message: '9 have an open tag fix' },
    ],
    unnamed: [],
    problem: null,
  };
  assertEquals(previewTexts(preview), [
    '198 of 240 albums would get other names, 14 are named like this already.',
    '28 albums get no suggestion: 19 have no year, 9 have an open tag fix.',
  ]);
  assertEquals(previewTexts({ ...preview, albumCount: 0 }), [
    'This library has no albums yet.',
  ]);
});

interface Call {
  path: string;
  method: string;
  body: unknown;
}
function fixture(answer: (call: Call) => unknown) {
  const calls: Call[] = [];
  const timers = new Set<() => void>();
  const ports: SettingsPorts & {
    clock: Parameters<typeof createAdminFileNames>[0]['clock'];
  } = {
    account: () =>
      ({ rights: ['admin.proposals', 'admin.libraries'] }) as unknown as Me,
    server: () =>
      ({
        api: {
          version: 1,
          features: [
            'proposals',
            'tag-fixes',
            'proposal-publication-status',
            'file-names',
          ],
        },
      }) as Server,
    api: {
      generation: 0,
      advanceGeneration: () => 0,
      async request<T>(path: string, options?: ApiOptions) {
        const call = {
          path,
          method: options?.method ?? 'GET',
          body: options?.body,
        };
        calls.push(call);
        await Promise.resolve();
        options?.signal?.throwIfAborted();
        return {
          data: structuredClone(answer(call)) as T,
          url: `https://music.example.invalid/api/v1${path}`,
        };
      },
    } as unknown as SettingsPorts['api'],
    events: { onChanged: () => () => {}, onReconnect: () => () => {} },
    clock: {
      now: Date.now,
      after(_ms, callback) {
        timers.add(callback);
        return () => timers.delete(callback);
      },
    },
  };
  return {
    ports,
    calls,
    /** Lets every wait pass. */
    tick() {
      for (const callback of [...timers]) {
        timers.delete(callback);
        callback();
      }
    },
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve));

Deno.test('file names: folders for somebody else take a second yes, and only for those albums', async () => {
  const shared = names({ otherAccess: 'Mira' });
  const stored = new Map([
    ['plain', proposal('plain')],
    ['shared', proposal('shared', shared)],
    ['other', proposal('other', shared)],
  ]);
  const t = fixture(({ path, method, body }) => {
    if (method === 'GET') {
      return {
        proposals: [...stored.values()],
        total: 3,
        offset: 0,
        limit: 50,
      };
    }
    const ids = path.endsWith('/proposals/accept')
      ? (body as { ids: string[] }).ids
      : [path.split('/')[3]];
    for (const id of ids) {
      stored.set(id, { ...stored.get(id)!, publication: waiting });
    }
    return path.endsWith('/proposals/accept')
      ? {
        results: ids.map((id) => ({
          id,
          proposal: stored.get(id),
          error: null,
        })),
      }
      : { proposal: stored.get(ids[0]) };
  });
  const review = createAdminProposals(t.ports).review(
    parseProposalQuery(new URLSearchParams('filter=names')),
  );
  await settle();
  assertEquals(t.calls[0].path.includes('kind=path'), true);
  review.selectPage(true);
  assertEquals(review.state.selected, ['plain', 'shared', 'other']);
  assertEquals(review.accessMissing(review.state.selected), [
    'shared',
    'other',
  ]);
  review.allowAccess(['shared', 'other'], true);
  assertEquals(review.accessMissing(review.state.selected), []);
  review.allowAccess(['other'], false);
  assertEquals(review.accessMissing(review.state.selected), ['other']);
  review.allowAccess(['other'], true);
  t.calls.length = 0;
  await review.run('accept', [...review.state.selected]);
  assertEquals(
    t.calls.filter(({ method }) => method === 'POST').map(({ body }) => body),
    [{ ids: ['plain'] }, {
      ids: ['shared', 'other'],
      isOtherAccessAllowed: true,
    }],
  );
  // What waits is no choice any more.
  assertEquals([review.state.selected, review.selectable()], [[], []]);
  review.dispose();

  assertEquals(needsAccess(proposal('x', shared)), true);
  assertEquals(
    needsAccess(proposal('x', shared, { state: 'accepted' })),
    false,
  );
  // An undo finds out when it is tried.
  assertEquals(
    needsAccess(proposal('x', names(), {
      state: 'accepted',
      publication: {
        ...waiting,
        state: 'failed',
        error: { code: 'folder_access', message: 'Why' },
      },
    })),
    true,
  );
});

Deno.test('file names: a second yes counts once, and Undo asks for its own', async () => {
  let stored = proposal('shared', names({ otherAccess: 'Mira' }));
  const t = fixture(({ method }) => {
    if (method === 'GET') {
      return { proposals: [stored], total: 1, offset: 0, limit: 50 };
    }
    stored = { ...stored, publication: waiting };
    return { proposal: stored };
  });
  const review = createAdminProposals(t.ports).review(
    parseProposalQuery(new URLSearchParams('filter=names')),
  );
  const sent = () =>
    t.calls.splice(0).filter(({ method }) => method === 'POST')
      .map(({ path, body }) => [path.split('/').at(-1), body]);
  await settle();
  review.allowAccess(['shared'], true);
  await review.run('accept', ['shared']);
  assertEquals(sent(), [['accept', { isOtherAccessAllowed: true }]]);

  // Moved. The way back can make other folders, which nobody was asked about.
  const none = proposal().publication;
  stored = { ...stored, state: 'accepted', publication: none };
  await review.refresh();
  assertEquals(review.accessMissing(['shared']), []);
  await review.run('revert', ['shared']);
  assertEquals(sent(), [['revert', {}]]);
  stored = {
    ...stored,
    publication: {
      ...waiting,
      state: 'failed',
      error: { code: 'folder_access', message: 'Why' },
    },
  };
  await review.refresh();
  assertEquals(review.accessMissing(['shared']), ['shared']);
  review.allowAccess(['shared'], true);
  assertEquals(review.accessMissing(['shared']), []);
  await review.run('revert', ['shared']);
  assertEquals(sent(), [['revert', { isOtherAccessAllowed: true }]]);
  review.dispose();
});

Deno.test('file names: a dismissed or undone suggestion asks for nothing', () => {
  const shared = names({ otherAccess: 'Mira' });
  const error = { code: 'folder_access', message: 'Why' };
  const failed = { ...waiting, state: 'failed', error } as const;
  assertEquals(
    needsAccess(proposal('x', names(), { publication: failed })),
    true,
  );
  for (const publication of [proposal().publication, failed]) {
    const row = proposal('x', shared, { state: 'rejected', publication });
    // Its row has no button that a yes could be for.
    assertEquals(tagFixCanDecide(row), false);
    assertEquals(needsAccess(row), false);
  }
});

Deno.test('file names: one yes, Undo and the button for several say what they do', async () => {
  const t = fixture(({ method }) =>
    method === 'GET'
      ? {
        proposals: [proposal()],
        total: 1,
        offset: 0,
        limit: 50,
      }
      : { proposal: proposal('first', names(), { publication: waiting }) }
  );
  const review = createAdminProposals(t.ports).review(
    parseProposalQuery(
      new URLSearchParams('filter=names&decided=1&day=2026-12-30'),
    ),
  );
  await settle();
  const { searchParams } = new URL(t.calls[0].path, 'https://x.invalid');
  const range = dayRange('2026-12-30')!;
  assertEquals(Object.fromEntries(searchParams), {
    offset: '0',
    kind: 'path',
    state: 'accepted',
    decidedFromMs: String(range.from),
    decidedToMs: String(range.to),
  });
  await review.run('accept', ['first']);
  await review.run('revert', ['first']);
  assertEquals(review.state.errors, {});
  assertEquals(
    t.calls.filter(({ method }) => method === 'POST').map(({ path, body }) => [
      path,
      body,
    ]),
    [
      ['/admin/proposals/first/accept', {}],
      ['/admin/proposals/first/revert', {}],
    ],
  );
  review.dispose();
  const tag = { kind: 'fields' } as const;
  const album = { kind: 'path' } as const;
  assertEquals(batchLabel([tag, tag]), 'Apply 2 fixes');
  assertEquals(batchLabel([album]), 'Move 1 album');
  assertEquals(batchLabel([album, album]), 'Move 2 albums');
  assertEquals(batchLabel([album, tag]), 'Accept 2');
});

Deno.test('file names: examples follow the template, and only Save keeps it', async () => {
  const start = '{album}/{title}';
  let saved = { isEnabled: false, template: start };
  const t = fixture(({ path, method, body }) => {
    if (path.endsWith('/preview')) {
      const { template } = body as { template: string };
      if (!template.includes('{album}')) {
        throw new ApiError(400, {
          code: 'invalid_field',
          message: 'One of the folders needs {album}',
        });
      }
      return { preview: { examples: [{ old: 'a', new: template }] } };
    }
    if (method === 'PATCH') saved = body as typeof saved;
    return { naming: saved };
  });
  const editor = createAdminFileNames(t.ports).editor('a b');
  await settle();
  assertEquals(t.calls.map(({ path }) => path), [
    '/admin/libraries/a%20b/naming',
    '/admin/libraries/a%20b/naming/preview',
  ]);
  assertEquals(editor.state.preview?.examples[0].new, start);
  assertEquals(editor.changed(), false);

  // One look for a word, not one for every letter.
  t.calls.length = 0;
  editor.write('{t');
  editor.write('{title}');
  t.tick();
  await settle();
  assertEquals(t.calls.length, 1);
  assertEquals([editor.state.templateError, editor.state.preview], [
    'One of the folders needs {album}',
    null,
  ]);
  editor.write('{album}/{track}');
  assertEquals(editor.state.templateError, null);
  t.tick();
  await settle();
  assertEquals(editor.state.preview?.examples[0].new, '{album}/{track}');
  assertEquals([editor.changed(), saved.template], [true, start]);

  editor.enable(true);
  assertEquals(await editor.save(), true);
  assertEquals(saved, { isEnabled: true, template: '{album}/{track}' });
  assertEquals(editor.changed(), false);
  editor.dispose();
});

Deno.test('file names: a failed save stays told until the next one', async () => {
  const saved = { isEnabled: false, template: '{album}/{title}' };
  const failed = new ApiError(500, { code: 'internal', message: 'No.' });
  let isBroken = true;
  const t = fixture(({ path, method, body }) => {
    if (path.endsWith('/preview')) return { preview: { examples: [] } };
    if (method !== 'PATCH') return { naming: saved };
    if (isBroken) throw failed;
    return { naming: body };
  });
  const editor = createAdminFileNames(t.ports).editor('a');
  await settle();
  editor.write('{album}/{track}');
  assertEquals(await editor.save(), false);
  t.tick();
  await settle();
  assertEquals([editor.state.isLooking, editor.state.saveError], [
    false,
    failed,
  ]);
  isBroken = false;
  assertEquals(await editor.save(), true);
  assertEquals(editor.state.saveError, null);
  editor.dispose();
});

Deno.test('file names: an empty page fills by itself when suggestions arrive', async () => {
  let proposals: Proposal[] = [];
  const t = fixture(() => ({ proposals, total: 0, offset: 0, limit: 50 }));
  const review = createAdminProposals(t.ports).review(
    parseProposalQuery(new URLSearchParams('filter=names')),
  );
  await settle();
  assertEquals(review.read.data?.ids, []);
  proposals = [proposal('first')];
  await review.refresh();
  assertEquals(review.read.data?.ids, ['first']);
  assertEquals(review.nextSuggestionsAvailable(), false);
  // From then on the rows stay where they are.
  proposals = [proposal('newer'), proposal('first')];
  await review.refresh();
  assertEquals(review.read.data?.ids, ['first']);
  assertEquals(review.nextSuggestionsAvailable(), true);
  review.dispose();
});
