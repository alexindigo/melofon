import { assert, assertEquals, assertRejects } from '@std/assert';
import {
  coverFilesText,
  coverForecastText,
  createAdminProposals,
  type Proposal,
} from '../web/src/client/admin-proposals.ts';
import type { ApiOptions } from '../web/src/client/api.ts';
import type { Invalidations } from '../web/src/client/events.ts';
import {
  proposalError,
  proposalFieldChecked,
  proposalFields,
  proposalSongHeading,
  reasonText,
  refusedFixesText,
  tagFix,
  tagFixCanApply,
  tagFixCanDecide,
  tagFixChoiceLocked,
  tagFixSongLabel,
  tagFixState,
  tagTextDiff,
  visibleTagText,
} from '../web/src/client/proposal-fields.ts';
import {
  formatProposalQuery,
  offeredProposalFilters,
  offeredProposalQuery,
  parseProposalQuery,
  proposalDetailRoute,
  proposalFilters,
} from '../web/src/client/proposal-query.ts';
import {
  allProposalsSelected,
  applyFixesLabel,
  nextProposalRow,
  proposalBatchResults,
  proposalPageChanged,
  readProposalSong,
  toggleProposalSelection,
  unansweredProposalResults,
} from '../web/src/client/proposal-review.ts';
import type { SettingsPorts } from '../web/src/client/settings-resource.ts';
import { formatShellRoute, parseShellRoute } from '../web/src/client/shell.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import type { Me, Server, Song } from '../web/src/protocol/types.ts';

function fix(id = 'first'): Proposal {
  return {
    id,
    kind: 'fields',
    source: 'cleanup',
    entityType: 'song',
    entityId: `song-${id}`,
    state: 'open',
    origin: `fixture/${id}.mp3`,
    confidence: 'medium',
    libraryId: 'fixture',
    imageHash: 'unused',
    imageExt: 'fields',
    imageUrl: null,
    foundAtMs: 1,
    decidedAtMs: null,
    publication: { state: 'none', attempts: 0, error: null, updatedAtMs: null },
    details: {
      fields: {
        title: {
          before: ['Artist - Song (Official Video)'],
          after: ['Song'],
          reason: 'title_cleanup',
        },
        artists: {
          before: ['First', 'Second'],
          after: ['First', 'Other'],
          reason: 'filename',
        },
        genre: {
          before: ['People & Blogs'],
          after: null,
          reason: 'youtube_category',
        },
      },
    },
  };
}

function fixture() {
  const server = {
    api: {
      version: 1,
      features: ['proposals', 'tag-fixes', 'proposal-publication-status'],
    },
  } as Server;
  const account = { rights: ['admin.proposals'] } as Me;
  const stored = new Map(
    ['first', 'second', 'third'].map((id) => [id, fix(id)]),
  );
  const changed = new Set<(changes: Invalidations) => void>();
  const calls: { path: string; options?: ApiOptions }[] = [];
  const focused: string[] = [];
  let generation = 0;
  let failure: ((id: string) => void) | undefined;
  const ports: SettingsPorts = {
    account: () => account,
    server: () => server,
    api: {
      get generation() {
        return generation;
      },
      advanceGeneration: () => ++generation,
      request<T>(path: string, options?: ApiOptions) {
        calls.push({ path, options });
        const [pathname, query] = path.split('?');
        const id = decodeURIComponent(pathname.split('/')[3] ?? '');
        const action = pathname.split('/')[4];
        let data: unknown;
        function decide(id: string, action: string) {
          failure?.(id);
          const proposal = stored.get(id)!;
          if (action === 'reject') proposal.state = 'rejected';
          else {
            proposal.publication = {
              state: 'pending',
              attempts: 0,
              error: null,
              updatedAtMs: 1,
            };
          }
          if (action === 'accept') {
            proposal.details.selectedFields =
              (options?.body as { fields?: string[] })?.fields ??
                ['title', 'artists', 'genre'];
          }
          return structuredClone(proposal);
        }
        if (pathname === '/admin/proposals/accept') {
          data = {
            results: (options?.body as { ids: string[] }).ids.map((id) => {
              try {
                return { id, proposal: decide(id, 'accept'), error: null };
              } catch (error) {
                return {
                  id,
                  proposal: null,
                  error: {
                    code: (error as ApiError).code,
                    message: (error as Error).message,
                  },
                };
              }
            }),
          };
        } else if (action) data = { proposal: decide(id, action) };
        else if (id) data = { proposal: structuredClone(stored.get(id)) };
        else {
          const params = new URLSearchParams(query);
          const proposals = [...stored.values()].filter((proposal) =>
            !params.get('state') || proposal.state === params.get('state')
          );
          data = {
            proposals: structuredClone(proposals),
            total: proposals.length,
            offset: 0,
            limit: 50,
          };
        }
        return Promise.resolve({
          data: data as T,
          url: `http://melofon.home/api/v1${path}`,
          headers: new Headers(),
        });
      },
    },
    events: {
      onChanged(listener) {
        changed.add(listener);
        return () => {
          changed.delete(listener);
        };
      },
      onReconnect() {
        return () => {};
      },
    },
  };
  const songs: string[] = [];
  const admin = createAdminProposals({
    ...ports,
    song(id) {
      songs.push(id);
      if (id.endsWith('third')) {
        return Promise.reject(new ApiError(404, { code: 'not_found' }));
      }
      return Promise.resolve(
        {
          id,
          label: 'Song',
          artistLabel: 'Artist',
          albumLabel: 'Album',
        } as Song,
      );
    },
  });
  const query = parseProposalQuery(new URLSearchParams('filter=tags'));
  return {
    admin,
    ports,
    server,
    stored,
    calls,
    songs,
    focused,
    changed,
    query,
    fail(callback: typeof failure) {
      failure = callback;
    },
  };
}

Deno.test('Tag fixes parse exact ordered values, visible characters, text diffs and neutral reasons', () => {
  const proposal = fix();
  assert(tagFix(proposal));
  assert(!tagFix({ kind: 'fields', source: 'provider' }));
  assertEquals(
    proposalFields(proposal).map(({ field, reason }) => [field, reason]),
    [
      ['title', 'Downloaded title'],
      ['artists', 'Missing tags found in the file name'],
      ['genre', 'Video category'],
    ],
  );
  assertEquals(
    reasonText('transport_characters'),
    'Invisible characters or extra spaces',
  );
  assertEquals(reasonText('encoding_roundtrip'), 'Broken text encoding');
  assertEquals(reasonText('constructor'), 'Suggested tag correction');
  assertEquals(
    visibleTagText(' a\u200B  b\n\u00a0 '),
    '[space]a\\u{200B}[space][space]b\\u{A}\\u{A0}[space]',
  );
  const diff = tagTextDiff('abXcdYef', 'abcdef');
  assertEquals(diff.before, [
    { text: 'ab', changed: false },
    { text: 'X', changed: true },
    { text: 'cd', changed: false },
    { text: 'Y', changed: true },
    { text: 'ef', changed: false },
  ]);
  assertEquals(diff.after, [{ text: 'abcdef', changed: false }]);
  assertEquals(tagTextDiff('', 'New').after, [{ text: 'New', changed: true }]);
  assertEquals(tagTextDiff('same', 'same').before, [{
    text: 'same',
    changed: false,
  }]);
  const long = 'A very long generated value'.repeat(500);
  assertEquals(tagTextDiff(long, `${long}X`).after, [
    { text: long, changed: false },
    { text: 'X', changed: true },
  ]);
  assertEquals(tagTextDiff('abc', 'XbcY').after, [
    { text: 'X', changed: true },
    { text: 'bc', changed: false },
    { text: 'Y', changed: true },
  ]);
  assertEquals(proposalFields(proposal)[1].values.length, 2);
  assertEquals(proposalFields(proposal)[2].values[0].after, []);
  proposal.details.fields = {
    title: { before: null, after: [''], reason: 'unknown' },
    genre: { before: 2, after: null },
  };
  assertEquals(proposalFields(proposal).map((item) => item.field), ['title']);
  assertEquals(
    proposalFields({ kind: 'lyrics', details: proposal.details }),
    [],
  );
  assertEquals(proposalFields({ kind: 'fields', details: { fields: [] } }), []);
  assertEquals(
    tagFixSongLabel({
      label: 'File',
      artistLabel: 'Unknown artist',
      albumLabel: null,
    }),
    'File - Unknown artist',
  );
  assertEquals(
    tagFixSongLabel({
      label: 'Title',
      artistLabel: 'Artist',
      albumLabel: 'Album',
    }),
    'Title - Artist, Album',
  );
  proposal.details.selectedFields = ['title'];
  assertEquals(
    proposalFields(proposal)[0].selection,
    null,
  );
  assert(proposalFieldChecked(proposal, 'genre', undefined));
  assert(!proposalFieldChecked(proposal, 'genre', ['genre']));
  proposal.publication!.state = 'failed';
  // Nothing was put in place: the earlier choice shows, and can change.
  assert(!proposalFieldChecked(proposal, 'genre', undefined));
  assert(proposalFieldChecked(proposal, 'genre', []));
  assert(!tagFixChoiceLocked(proposal));
  // The file may have been replaced: only the same choice can be tried again.
  proposal.details.fieldPublication = { stagedFileHash: 'may-have-swapped' };
  assert(tagFixChoiceLocked(proposal));
  assert(!proposalFieldChecked(proposal, 'genre', []));
  assert(proposalFieldChecked(proposal, 'title', ['title']));
});

Deno.test('Tag fixes expose server publication truth, not queue success', () => {
  const proposal = fix();
  assertEquals(tagFixState(proposal), '');
  assert(tagFixCanDecide(proposal));
  proposal.publication!.state = 'pending';
  assertEquals(tagFixState(proposal), 'Applying');
  assert(!tagFixCanDecide(proposal));
  proposal.publication!.state = 'failed';
  assertEquals(tagFixState(proposal), 'Failed');
  assert(tagFixCanDecide(proposal));
  proposal.publication!.state = 'none';
  proposal.state = 'accepted';
  assertEquals(tagFixState(proposal), 'Applied');
  assert(!tagFixCanDecide(proposal));
  proposal.state = 'rejected';
  assertEquals(tagFixState(proposal), 'Dismissed');
  proposal.details.fieldPublication = { direction: 'revert', completed: true };
  assertEquals(tagFixState(proposal), 'Undone');
  proposal.state = 'edited';
  assertEquals(tagFixState(proposal), 'No longer current');
  assert(
    proposalError(new ApiError(409, { code: 'proposal_changed' })).includes(
      'left alone',
    ),
  );
  assert(
    proposalError(new ApiError(409, { code: 'library_read_only' })).includes(
      'read-only',
    ),
  );
  assertEquals(proposalError(new Error()), 'Request failed. Try again.');
});

Deno.test('Suggestion query round trips through address, including detail and Back filters', async () => {
  const { admin, query, calls } = fixture();
  for (const filter of proposalFilters) {
    const selection = {
      ...query,
      filter: filter.value,
      openOnly: false,
      offset: 50,
    };
    assertEquals(
      parseProposalQuery(
        new URLSearchParams(formatProposalQuery(selection).slice(1)),
      ),
      selection,
    );
    const route = {
      section: 'settings',
      view: 'proposals',
      id: 'safe/id',
      proposals: selection,
    } as const;
    assertEquals(parseShellRoute(formatShellRoute(route)), route);
    assertEquals(proposalDetailRoute(route, 'subset'), {
      ...route,
      id: 'subset',
    });
    const read = admin.list(50, true, filter.value);
    await read.refresh();
    read.dispose();
    const params = new URLSearchParams(calls.at(-1)!.path.split('?')[1]);
    const refused = filter.value === 'refused';
    assertEquals(params.get('refused'), refused ? 'true' : null);
    // Refused fixes are always open ones.
    assertEquals(params.get('state'), refused ? null : 'open');
    assertEquals(
      params.get('kind'),
      filter.value === 'all'
        ? null
        : ['tags', 'refused'].includes(filter.value)
        ? 'fields'
        : filter.value === 'lyrics'
        ? 'lyrics'
        : filter.value === 'names'
        ? 'path'
        : 'cover',
    );
    assertEquals(
      params.get('entityType'),
      filter.value === 'photos'
        ? 'artist'
        : filter.value === 'covers'
        ? 'album'
        : null,
    );
  }
  assertEquals(
    formatProposalQuery(
      parseProposalQuery(new URLSearchParams('filter=no&offset=-1')),
    ),
    '',
  );
  assertEquals(
    proposalDetailRoute({ section: 'library', view: 'songs' }, 'id'),
    {
      section: 'settings',
      view: 'proposals',
      id: 'id',
    },
  );
});

Deno.test('Tag selection and batch results preserve failures without implying applied state', () => {
  assertEquals(toggleProposalSelection(['a'], 'a', true), ['a']);
  assertEquals(toggleProposalSelection(['a'], 'b', true), ['a', 'b']);
  assertEquals(toggleProposalSelection(['a', 'b'], 'a', false), ['b']);
  assertEquals(
    proposalBatchResults(['a', 'b', 'c'], [
      { id: 'a', proposal: fix('a'), error: null },
      {
        id: 'b',
        proposal: null,
        error: { code: 'proposal_changed', message: 'Changed' },
      },
    ]),
    {
      selected: ['b', 'c'],
      errors: {
        b: 'The file has changed since this suggestion. It was left alone.',
      },
    },
  );
  const applied = 'This fix is already in the file. Use Undo to take it back.';
  assertEquals(
    proposalBatchResults(['a', 'b'], [{
      id: 'a',
      proposal: null,
      error: { code: 'proposal_applied', message: applied },
    }]),
    { selected: ['b'], errors: { a: applied } },
  );
  assertEquals(nextProposalRow(['a', 'b', 'c'], ['a']), 'b');
  assertEquals(nextProposalRow(['a', 'b', 'c'], ['c']), 'a');
  assertEquals(nextProposalRow(['a'], ['a']), 'a');
});

Deno.test('Review batches songs, pins rows, retains failed selection, observes writes and undo, and chooses next focus', async () => {
  const f = fixture();
  const review = f.admin.review(f.query, undefined, (id) => f.focused.push(id));
  try {
    await review.refresh();
    assertEquals(review.read.data?.ids, ['first', 'second', 'third']);
    assert(f.songs.includes('song-first') && f.songs.includes('song-second'));
    assertEquals(review.read.data!.rows.third.song, null);
    review.selectPage(true);
    f.fail((id) => {
      if (id === 'second') {
        throw new ApiError(409, { code: 'proposal_changed' });
      }
    });
    await review.run('accept', [...review.state.selected]);
    assertEquals(review.state.selected, ['second']);
    assert(review.state.errors.second.includes('left alone'));
    assertEquals(
      tagFixState(review.read.data!.rows.first.proposal),
      'Applying',
    );
    assert(f.calls.some((call) => call.path === '/admin/proposals/accept'));
    f.stored.get('first')!.state = 'accepted';
    f.stored.get('first')!.publication!.state = 'none';
    await review.refresh();
    assertEquals(review.read.data!.ids, ['first', 'second', 'third']);
    assertEquals(tagFixState(review.read.data!.rows.first.proposal), 'Applied');
    f.fail(undefined);
    await review.run('revert', ['first']);
    assertEquals(
      tagFixState(review.read.data!.rows.first.proposal),
      'Applying',
    );
    f.stored.get('first')!.state = 'rejected';
    f.stored.get('first')!.publication!.state = 'none';
    await review.refresh();
    assertEquals(
      tagFixState(review.read.data!.rows.first.proposal),
      'Dismissed',
    );
    assertEquals(f.focused.at(-1), 'second');
    review.select('second', false);
    assertEquals(review.state.selected, []);
  } finally {
    review.dispose();
  }
  assertEquals(f.changed.size, 0);
});

Deno.test('Review sends chosen fields, retries failed writes, reports read-only once, dismisses, and fences stale sessions', async () => {
  const f = fixture();
  const review = f.admin.review(f.query, 'first');
  try {
    await review.refresh();
    review.selectField('first', 'genre', false);
    review.selectField('first', 'artists', false);
    assertEquals(review.selectedFields(fix()), ['title']);
    await review.run('accept', ['first'], true);
    assertEquals(
      f.calls.find((call) => call.path.endsWith('/first/accept'))?.options
        ?.body,
      { fields: ['title'] },
    );
    f.stored.get('first')!.publication!.state = 'failed';
    await review.refresh();
    const reloaded = f.admin.review(f.query, 'first');
    try {
      await reloaded.refresh();
      assertEquals(
        reloaded.selectedFields(reloaded.read.data!.rows.first.proposal),
        ['title'],
      );
      reloaded.selectField('first', 'genre', true);
      assertEquals(
        reloaded.selectedFields(reloaded.read.data!.rows.first.proposal),
        ['title', 'genre'],
      );
    } finally {
      reloaded.dispose();
    }
    await review.run('accept', ['first'], true);
    assertEquals(
      tagFixState(review.read.data!.rows.first.proposal),
      'Applying',
    );
    f.stored.get('first')!.publication!.state = 'none';
    f.fail(() => {
      throw new ApiError(409, { code: 'library_read_only' });
    });
    await review.run('accept', ['first']);
    assert(review.state.readOnly);
    assert(review.readOnlyFor('first'));
    assertEquals(review.state.errors, {});
    f.fail(undefined);
    await review.run('reject', ['first']);
    assertEquals(review.read.data!.rows.first.proposal.state, 'rejected');
    const calls = f.calls.length;
    f.ports.api.advanceGeneration();
    await review.run('accept', ['first']);
    assertEquals(f.calls.length, calls);
  } finally {
    review.dispose();
  }
});

Deno.test('Read-only admission is scoped to its library, not the whole review page', async () => {
  const f = fixture();
  f.stored.get('third')!.libraryId = 'other-library';
  const review = f.admin.review(f.query);
  try {
    await review.refresh();
    review.selectPage(true);
    f.fail((id) => {
      if (id === 'first') {
        throw new ApiError(409, { code: 'library_read_only' });
      }
    });
    await review.run('accept', [...review.state.selected]);
    assert(review.state.readOnly);
    assert(review.readOnlyFor('first'));
    assert(review.readOnlyFor('second'));
    assert(!review.readOnlyFor('third'));
    assertEquals(review.state.errors, {});
    assertEquals(review.state.selected, ['first']);
  } finally {
    review.dispose();
  }
});

Deno.test('Batches are chunked at 200, and dismiss runs each visible selected ID independently', async () => {
  const f = fixture();
  f.stored.clear();
  for (let i = 0; i < 201; i++) f.stored.set(String(i), fix(String(i)));
  const review = f.admin.review(f.query);
  try {
    await review.refresh();
    review.selectPage(true);
    await review.run('accept', [...review.state.selected]);
    assertEquals(
      f.calls.filter((call) => call.path === '/admin/proposals/accept')
        .map((call) => (call.options?.body as { ids: string[] }).ids.length),
      [200, 1],
    );
    assertEquals(review.state.selected, []);
    for (const item of f.stored.values()) item.publication!.state = 'none';
    await review.refresh();
    review.selectPage(true);
    f.fail((id) => {
      if (id === '1') throw new ApiError(409, { code: 'proposal_changed' });
    });
    await review.run('reject', [...review.state.selected]);
    assertEquals(review.state.selected, ['1']);
    assertEquals(f.stored.get('0')!.state, 'rejected');
    assertEquals(f.stored.get('2')!.state, 'rejected');
    assert(review.state.errors['1'].includes('left alone'));
  } finally {
    review.dispose();
  }
});

Deno.test('Older servers cannot apply or undo tag fixes; legacy proposals remain readable', async () => {
  const f = fixture();
  f.server.api.features = ['proposals'];
  const review = f.admin.review(f.query);
  try {
    await review.refresh();
    assert(!review.enabled());
    assertEquals(review.selectable(), []);
    review.selectPage(true);
    assertEquals(review.state.selected, []);
    const count = f.calls.length;
    await review.run('accept', ['first']);
    await review.run('revert', ['first']);
    assertEquals(f.calls.length, count);
    await assertRejects(() => f.admin.revert('first'), ApiError);
  } finally {
    review.dispose();
  }
});

Deno.test('Review song reads rejoin an invalidated batch, but do not mistake errors or session changes for missing songs', async () => {
  let calls = 0;
  const song = {
    id: 's',
    label: 'Renamed song',
    artistLabel: 'Artist',
    albumLabel: 'Album',
    albumId: 'album',
  } as Song;
  const signal = new AbortController().signal;
  assertEquals(
    await readProposalSong(
      () => {
        if (++calls === 1) {
          return Promise.reject(
            new DOMException('Catalog invalidated', 'AbortError'),
          );
        }
        return Promise.resolve(song);
      },
      's',
      signal,
      () => true,
    ),
    song,
  );
  assertEquals(calls, 2);
  assertEquals(
    await readProposalSong(
      () => Promise.reject(new ApiError(404, { code: 'not_found' })),
      's',
      signal,
      () => true,
    ),
    null,
  );
  await assertRejects(
    () =>
      readProposalSong(
        () => Promise.reject(new ApiError(500, { code: 'internal_error' })),
        's',
        signal,
        () => true,
      ),
    ApiError,
  );
  await assertRejects(
    () =>
      readProposalSong(() => Promise.resolve(song), 's', signal, () => false),
    DOMException,
  );
  const aborted = new AbortController();
  aborted.abort();
  await assertRejects(
    () =>
      readProposalSong(
        () => Promise.resolve(song),
        's',
        aborted.signal,
        () => true,
      ),
    DOMException,
  );
  assertEquals(proposalSongHeading(fix(), song), {
    title: 'Renamed song',
    context: 'Artist, Album',
    label: 'Renamed song - Artist, Album',
    albumId: 'album',
  });
  const heading = proposalSongHeading(fix('an-opaque-id'), null);
  assertEquals(heading.title, 'Artist - Song (Official Video)');
  assertEquals(heading.context, 'No longer in the library');
  assert(!JSON.stringify(heading).includes('an-opaque-id'));
  const empty = fix();
  empty.details.fields = {
    title: { before: [''], after: ['Recovered title'] },
  };
  assertEquals(proposalSongHeading(empty, null).title, 'Recovered title');
});

Deno.test('Withdrawn page members retain their place without poisoning the whole list or allowing writes', async () => {
  const f = fixture();
  const review = f.admin.review(f.query);
  try {
    await review.refresh();
    review.selectPage(true);
    f.stored.delete('first');
    const request = f.ports.api.request;
    f.ports.api.request = (path, options) =>
      path === '/admin/proposals/first'
        ? Promise.reject(new ApiError(404, { code: 'not_found' }))
        : request(path, options);
    await review.refresh();
    assertEquals(review.read.error, null);
    assertEquals(review.read.data!.ids, ['first', 'second', 'third']);
    assert(review.read.data!.rows.first.unavailable);
    assertEquals(review.state.selected, ['second', 'third']);
    assert(!review.selectable().includes('first'));
  } finally {
    review.dispose();
  }
});

Deno.test('Inline field selection is per row, and batch applies never include unchecked fields', async () => {
  const f = fixture();
  const review = f.admin.review(f.query);
  try {
    await review.refresh();
    assert(!review.fieldsExpanded('first'));
    review.toggleFields('first');
    assert(review.fieldsExpanded('first'));
    assert(!review.fieldsExpanded('second'));
    review.selectField('first', 'genre', false);
    assertEquals(review.excludedFields('first'), ['genre']);
    assertEquals(review.excludedFields('second'), undefined);
    review.selectPage(true);
    await review.run('accept', [...review.state.selected]);
    assertEquals(
      f.calls.find((call) => call.path.endsWith('/first/accept'))?.options
        ?.body,
      { fields: ['title', 'artists'] },
    );
    assertEquals(
      f.calls.find((call) => call.path === '/admin/proposals/accept')?.options
        ?.body,
      { ids: ['second', 'third'] },
    );
  } finally {
    review.dispose();
  }
});

Deno.test('Select all compares current selectable IDs, not stale selection counts', () => {
  assertEquals(allProposalsSelected(['old'], ['new']), false);
  assertEquals(allProposalsSelected([], []), false);
  assertEquals(allProposalsSelected(['a', 'old'], ['a']), true);
  assertEquals(allProposalsSelected(['b', 'a'], ['a', 'b']), true);
});

Deno.test('Apply label uses singular only for one fix', () => {
  assertEquals(applyFixesLabel(1), 'Apply 1 fix');
  assertEquals(applyFixesLabel(2), 'Apply 2 fixes');
  assertEquals(applyFixesLabel(24), 'Apply 24 fixes');
});

Deno.test('Interrupted later batch retains every confirmed result, marks only unanswered outcomes unknown, and rereads', async () => {
  const f = fixture();
  f.stored.clear();
  for (let index = 0; index < 201; index++) {
    f.stored.set(String(index), fix(String(index)));
  }
  const request = f.ports.api.request;
  let batches = 0;
  let reread = false;
  f.ports.api.request = (path, options) => {
    if (path === '/admin/proposals/accept' && ++batches === 2) {
      return Promise.reject(new Error('connection lost after sending'));
    }
    if (batches === 2 && path.startsWith('/admin/proposals?')) reread = true;
    return request(path, options);
  };
  f.fail((id) => {
    if (id === '0') throw new ApiError(409, { code: 'proposal_changed' });
  });
  const review = f.admin.review(f.query);
  try {
    await review.refresh();
    review.selectPage(true);
    await review.run('accept', [...review.state.selected]);
    assertEquals(review.state.selected, ['0', '200']);
    assertEquals(Object.keys(review.state.errors), ['0', '200']);
    assert(review.state.errors['0'].includes('left alone'));
    assert(review.state.errors['200'].toLowerCase().includes('unknown'));
    assert(reread);
    assertEquals(tagFixState(review.read.data!.rows['1'].proposal), 'Applying');
  } finally {
    review.dispose();
  }
});

Deno.test('Pinned rows expose explicit fresh suggestions even after the total shrinks to one page', async () => {
  const f = fixture();
  const request = f.ports.api.request;
  f.ports.api.request = async <T>(path: string, options?: ApiOptions) => {
    const response = await request<T>(path, options);
    if (!path.startsWith('/admin/proposals?')) return response;
    const data = response.data as {
      proposals: Proposal[];
      total: number;
      limit: number;
    };
    data.proposals = data.proposals.slice(0, 2);
    data.limit = 2;
    return response;
  };
  const review = f.admin.review(f.query);
  try {
    await review.refresh();
    assertEquals(review.read.data!.ids, ['first', 'second']);
    await review.run('reject', ['first']);
    assertEquals(review.read.data!.ids, ['first', 'second']);
    assertEquals(review.read.data!.total, 2);
    assertEquals(review.nextSuggestionsAvailable(), true);
    await review.loadNext(() => {
      throw new Error('offset zero must reload in place');
    });
    assertEquals(review.read.data!.ids, ['second', 'third']);
    await review.run('reject', ['second', 'third']);
    assertEquals(review.read.data!.ids, ['second', 'third']);
    assertEquals(review.nextSuggestionsAvailable(), true);
    await review.loadNext(() => {});
    assertEquals(review.read.data!.ids, []);
  } finally {
    review.dispose();
  }
});

Deno.test('Page identity and unanswered results preserve exact IDs and known server errors', () => {
  assertEquals(proposalPageChanged(['a', 'b'], ['b', 'a']), true);
  assertEquals(proposalPageChanged(['a'], ['b']), true);
  assertEquals(proposalPageChanged(['a'], ['a']), false);
  assertEquals(proposalPageChanged([], []), false);
  const [unknown] = unansweredProposalResults(['ok', 'error', 'lost'], [
    { id: 'ok', proposal: fix('ok'), error: null },
    {
      id: 'error',
      proposal: null,
      error: { code: 'proposal_changed', message: 'changed' },
    },
  ]);
  assertEquals(unknown.id, 'lost');
  assertEquals(unknown.error?.code, 'outcome_unknown');
});

Deno.test('Fresh suggestions at a nonzero offset navigate to the first page, never silently change the address', async () => {
  const f = fixture();
  const review = f.admin.review({ ...f.query, offset: 50 });
  try {
    await review.refresh();
    const offsets: number[] = [];
    await review.loadNext((offset) => offsets.push(offset));
    assertEquals(offsets, [0]);
    assertEquals(review.read.data!.ids, ['first', 'second', 'third']);
  } finally {
    review.dispose();
  }
});

Deno.test('proposals: a cover says how many songs have it and how many cannot', () => {
  const song = { songId: 's', title: 'Song', code: 'ape_tag', message: 'No' };
  const files = {
    songCount: 12,
    changedCount: 10,
    refused: [song, { ...song, songId: 't' }],
    waitingCount: 0,
  };
  assertEquals(
    coverFilesText(files),
    "10 of 12 songs have this cover, 2 can't be changed.",
  );
  assertEquals(
    coverFilesText({ ...files, refused: [], waitingCount: 2 }),
    '10 of 12 songs have this cover, 2 not saved yet.',
  );
  assertEquals(
    coverFilesText({
      songCount: 1,
      changedCount: 1,
      refused: [],
      waitingCount: 0,
    }),
    '1 of 1 song has this cover.',
  );
});

Deno.test('proposals: a fix that its file cannot take can only be dismissed', () => {
  const refused = {
    ...fix(),
    refusal: { code: 'ape_tag', message: 'It has an APE tag.' },
  };
  assertEquals([tagFixCanApply(refused), tagFixCanDecide(refused)], [
    false,
    true,
  ]);
  assertEquals(tagFixCanApply(fix()), true);
  assertEquals(refusedFixesText(1), "1 song has a fix that can't be saved.");
  assertEquals(
    refusedFixesText(12),
    "12 songs have fixes that can't be saved.",
  );
  assertEquals(
    proposalError(new ApiError(409, { code: 'file_refused', message: 'Why' })),
    'Why',
  );
});

Deno.test('proposals: a server that does not tell refused fixes apart shows all of them, under their name', () => {
  const query = parseProposalQuery(
    new URLSearchParams('filter=refused&decided=1&offset=50'),
  );
  assertEquals(offeredProposalFilters({ refused: true, names: true }), [
    ...proposalFilters,
  ]);
  assertEquals(
    offeredProposalFilters({ refused: false, names: false }).map(({ value }) =>
      value
    ),
    ['all', 'covers', 'photos', 'lyrics', 'tags'],
  );
  assertEquals(
    offeredProposalQuery(query, { refused: true, names: true }),
    query,
  );
  assertEquals(offeredProposalQuery(query, { refused: false, names: false }), {
    filter: 'tags',
    openOnly: false,
    offset: 0,
  });
  const tags = { ...query, filter: 'tags' } as const;
  assertEquals(
    offeredProposalQuery(tags, { refused: false, names: false }),
    tags,
  );
});

Deno.test('proposals: a cover tells before Accept which songs it cannot reach', () => {
  const song = { songId: 's', title: 'Song', code: 'ape_tag', message: 'Why' };
  const text = (songCount: number, refused: number) =>
    coverForecastText({
      imageExt: 'png',
      forecast: { songCount, refused: Array(refused).fill(song) },
    });
  assertEquals(
    text(2, 2),
    'This cover can be saved as cover.png, but not into the files.',
  );
  assertEquals(
    text(12, 2),
    "2 of 12 songs can't be changed. The others get this cover, and it is saved as cover.png.",
  );
  assertEquals(text(12, 0), null);
  // Older servers don't tell.
  assertEquals(coverForecastText({ imageExt: 'png' }), null);
});
