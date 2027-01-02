import { assertEquals } from '@std/assert';
import { withApiIdentity } from '../layers/melofon/discovery.ts';
import {
  mergeEvent,
  mergeLibraryEvents,
  type PendingEvents,
  projectEvent,
  projectEvents,
} from '../layers/melofon/events.ts';

Deno.test('withApiIdentity adds API discovery separately from the build version', () => {
  assertEquals(withApiIdentity({ version: '0.1.0' }), {
    version: '0.1.0',
    api: {
      version: 1,
      features: [
        'podcasts-write',
        'shares',
        'playlists-write',
        'playlists-versioned',
        'radio-write',
        'radio-stream',
        'personal',
        'bookmarks',
        'downloads',
        'admin-users-delete',
        'proposals',
        'proposal-publication-status',
        'tag-fixes',
        'proposal-refusals',
        'songs-batch',
        'queue-move-relative',
        'speaker-transfer-precondition',
        'speaker-pair-cancel',
        'library-upload',
        'podcast-episode-stream',
        'cleanup-files',
        'queue-play-entry',
        'podcast-progress',
        'queue-episodes',
        'file-names',
        'queue-remove-guarded',
      ],
    },
  });
});

Deno.test('projectEvents keeps the catalog event and projects native podcast changes', () => {
  const catalog = {
    collection: 'libraries',
    change: { ids: '*', aspects: ['catalog'] },
  } satisfies NonNullable<ReturnType<typeof projectEvent>>;
  const podcasts = {
    collection: 'podcasts',
    change: { ids: ['podcast-1'], aspects: [] },
  } satisfies NonNullable<ReturnType<typeof projectEvent>>;
  assertEquals(projectEvents(['library'], { radio: ['station'] }), [catalog]);
  assertEquals(projectEvents(['library'], { podcasts: ['podcast-1'] }), [
    catalog,
    podcasts,
    { collection: 'podcast-episodes', change: { ids: '*', aspects: [] } },
  ]);
  assertEquals(
    projectEvents(['library'], {
      podcasts: ['podcast-1'],
      episodes: ['episode-1'],
    }),
    [
      catalog,
      podcasts,
      {
        collection: 'podcast-episodes',
        change: { ids: ['episode-1'], aspects: [] },
      },
    ],
  );
});

Deno.test('mergeLibraryEvents projects only allow-listed entity keys and caps IDs', () => {
  const pending: PendingEvents = new Map();
  mergeLibraryEvents(pending, undefined, 2);
  mergeLibraryEvents(pending, { library: ['source'], unknown: ['id'] }, 2);
  assertEquals(pending.size, 0);
  mergeLibraryEvents(pending, { playlists: ['a', 'a'] }, 2);
  assertEquals(pending.get('playlists'), { ids: ['a'], aspects: [] });
  mergeLibraryEvents(pending, {
    playlists: ['b', 'c'],
    radioStations: ['radio-a'],
  }, 2);
  assertEquals(pending.get('playlists'), { ids: '*', aspects: [] });
  assertEquals(pending.get('radio-stations'), {
    ids: ['radio-a'],
    aspects: [],
  });
});

Deno.test('projectEvent uses the native allow-list and a single broad marker', () => {
  for (
    const name of [
      'update',
      'database',
      'pairing',
      'spotify',
      'lastfm',
      'future',
      'toString',
    ]
  ) assertEquals(projectEvent(name), undefined);
  assertEquals(projectEvent('volume', ['1']), {
    collection: 'players',
    change: { ids: ['1'], aspects: ['volume'] },
  });
  assertEquals(projectEvent('outputs', []), {
    collection: 'speakers',
    change: { ids: '*', aspects: [] },
  });
  assertEquals(projectEvent('shares', ['share-1']), {
    collection: 'shares',
    change: { ids: ['share-1'], aspects: [] },
  });
  assertEquals(projectEvent('bookmarks', ['song']), {
    collection: 'bookmarks',
    change: { ids: ['song'], aspects: [] },
  });
  assertEquals(projectEvent('proposals', ['proposal-id']), {
    collection: 'proposals',
    change: { ids: ['proposal-id'], aspects: [] },
  });
});

Deno.test('mergeEvent deduplicates ids and aspects and keeps aspects after going broad', () => {
  const pending: PendingEvents = new Map();
  mergeEvent(
    pending,
    'players',
    { ids: ['1', '2', '1'], aspects: ['list'] },
    2,
  );
  assertEquals(pending.get('players'), { ids: ['1', '2'], aspects: ['list'] });
  mergeEvent(pending, 'players', { ids: ['3'], aspects: ['volume'] }, 2);
  mergeEvent(
    pending,
    'players',
    { ids: ['3'], aspects: ['volume', 'state'] },
    2,
  );
  assertEquals(pending.get('players'), {
    ids: '*',
    aspects: ['list', 'volume', 'state'],
  });
});
