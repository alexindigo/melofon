import { assertEquals } from '@std/assert';
import {
  type AlbumPlan,
  groupedReasons,
  type Neighbour,
  type PlacedAlbum,
  type PlacedSong,
  planNames,
  type Unnamed,
  unnamedText,
} from '../src/name-plans.ts';
import { defaultNamingTemplate, parseNamingTemplate } from '../src/naming.ts';

const song = (place: string, facts: Partial<PlacedSong> = {}): PlacedSong => ({
  id: place,
  place,
  title: 'One',
  artist: 'Mira',
  track: 1,
  disc: null,
  ...facts,
});
const album = (
  id: string,
  songs: PlacedSong[],
  facts: Partial<PlacedAlbum> = {},
): PlacedAlbum => ({
  id,
  songs,
  artistKind: 'tagged',
  artistName: 'Mira',
  name: 'Tide',
  year: 2011,
  ...facts,
});
const plan = async (
  albums: PlacedAlbum[],
  template = defaultNamingTemplate,
  fixes?: Map<string, string[]>,
  neighbours?: Neighbour[],
) =>
  Object.fromEntries(
    await planNames(parseNamingTemplate(template), albums, fixes, neighbours),
  );
const unnamed = (reason: Unnamed): AlbumPlan => ({ state: 'unnamed', reason });

Deno.test('plans tell tidy albums from those that get other names', async () => {
  assertEquals(
    await plan([
      album('tidy', [song('Mira/Tide (2011)/01 One.mp3')]),
      album('new', [
        song('Inbox/a.mp3'),
        song('Inbox/b.flac', { title: 'Two', track: 2 }),
      ], { name: 'Ebb' }),
    ]),
    {
      tidy: { state: 'tidy' },
      new: {
        state: 'renamed',
        folder: 'Mira/Ebb (2011)',
        artistFolder: 'Mira',
        names: [
          {
            songId: 'Inbox/a.mp3',
            old: 'Inbox/a.mp3',
            new: 'Mira/Ebb (2011)/01 One.mp3',
          },
          {
            songId: 'Inbox/b.flac',
            old: 'Inbox/b.flac',
            new: 'Mira/Ebb (2011)/02 Two.flac',
          },
        ],
      },
    },
  );
});

Deno.test('songs that have their name already stay while others move', async () => {
  const plans = await plan([
    album('a', [
      song('Mira/Tide (2011)/01 One.mp3'),
      song('Mira/Tide (2011)/2.mp3', { title: 'Two', track: 2 }),
    ]),
  ]);
  assertEquals(
    plans.a.state === 'renamed' && plans.a.names.map((name) => name.new),
    ['Mira/Tide (2011)/02 Two.mp3'],
  );
});

Deno.test('two albums never get one folder', async () => {
  const shared = unnamed({ code: 'shared_folder', path: 'Mira/Tide (2011)' });
  // Copies in two formats, and names that only some systems tell apart.
  assertEquals(
    await plan([
      album('flac', [song('FLAC/1.flac')]),
      album('mp3', [song('MP3/1.mp3')], { artistName: 'MIRA' }),
    ]),
    {
      flac: shared,
      mp3: unnamed({ code: 'shared_folder', path: 'MIRA/Tide (2011)' }),
    },
  );
  // The folder has songs of another album, even one that will leave it.
  assertEquals(
    (await plan([
      album('a', [song('Inbox/1.mp3')]),
      album('b', [song('Mira/Tide (2011)/x.mp3')], { name: 'Ebb' }),
    ])).a,
    shared,
  );
});

Deno.test('a difference in case or Unicode form alone is told and not offered', async () => {
  const only = unnamed({ code: 'only_case' });
  assertEquals(
    await plan([album('a', [song('mira/tide (2011)/01 one.mp3')])]),
    {
      a: only,
    },
  );
  assertEquals(
    await plan([
      album('a', [song('Mira/E\u0301te\u0301 (2011)/01 One.mp3')], {
        name: '\u00c9t\u00e9',
      }),
    ]),
    { a: only },
  );
});

Deno.test('a name that another song has is not offered', async () => {
  assertEquals(
    (await plan([
      album('a', [
        song('Mira/Tide (2011)/02 One.mp3'),
        song('Mira/Tide (2011)/03 One.mp3', { track: 2 }),
      ]),
    ])).a,
    unnamed({ code: 'name_taken', path: 'Mira/Tide (2011)/02 One.mp3' }),
  );
});

Deno.test('an open tag fix comes first if the names depend on it', async () => {
  const albums = [album('a', [song('x.mp3')])];
  const state = async (field: string, template?: string) =>
    (await plan(albums, template, new Map([['x.mp3', [field]]]))).a.state;
  for (
    const field of ['title', 'artists', 'album', 'albumArtists', 'trackNumber']
  ) assertEquals(await state(field), 'unnamed', field);
  assertEquals(await state('genre'), 'renamed');
  assertEquals(await state('title', '{album}/{track}'), 'renamed');
});

Deno.test('a folder for the artist is only one that holds nothing else', async () => {
  const folder = async (template: string, facts?: Partial<PlacedAlbum>) => {
    const { a } = await plan([album('a', [song('x.mp3')], facts)], template);
    return a.state === 'renamed' && a.artistFolder;
  };
  assertEquals(await folder('{albumArtist}/{album}/{title}'), 'Mira');
  assertEquals(
    await folder('Music/{albumArtist}/{year}/{album}/{title}'),
    'Music/Mira',
  );
  assertEquals(await folder('{albumArtist} - {album}/{title}'), null);
  assertEquals(await folder('{album}/{title}'), null);
  assertEquals(
    await folder('{albumArtist}/{album}/{title}', {
      artistKind: 'various',
      artistName: null,
    }),
    null,
  );
});

Deno.test('every reason is a sentence', async () => {
  assertEquals(
    [
      unnamedText({ code: 'missing_tag', field: 'year', songs: 3 }),
      unnamedText({ code: 'missing_tag', field: 'track', songs: 1 }),
      unnamedText({ code: 'missing_tag', field: 'track', songs: 2 }),
      unnamedText({ code: 'only_case' }),
    ],
    [
      'It has no year.',
      '1 song has no track number.',
      '2 songs have no track number.',
      "Only capital letters differ. Melofon can't change that yet.",
    ],
  );
  assertEquals(
    (await plan([album('a', [song('x.mp3')], { year: null })])).a,
    unnamed({ code: 'missing_tag', field: 'year', songs: 1 }),
  );
});

Deno.test('names: reasons are counted, the most frequent one first', () => {
  const year = { code: 'missing_tag', field: 'year', songs: 3 } as const;
  assertEquals(
    groupedReasons([
      { code: 'only_case' },
      year,
      { ...year, songs: 9 },
      { code: 'shared_folder', path: 'A' },
      { code: 'shared_folder', path: 'B' },
      { code: 'shared_folder', path: 'C' },
      { code: 'open_fix' },
    ]).map(({ message }) => message),
    [
      '3 would share a folder with another album',
      '2 have no year',
      "1 differs only in capital letters, which Melofon can't change yet",
      '1 has an open tag fix',
    ],
  );
  assertEquals(groupedReasons([]), []);
});

Deno.test('names: a neighbour counts like an album of which only the places are known', async () => {
  const one = album('a', [song('in/x.mp3')]);
  const names = await plan([one]);
  assertEquals(names.a.state, 'renamed');
  const [{ new: wanted }] =
    (names.a as Extract<AlbumPlan, { state: 'renamed' }>)
      .names;
  const folder = wanted.slice(0, wanted.lastIndexOf('/'));
  const beside = (place: string) =>
    plan([one], undefined, undefined, [{ albumId: 'b', id: 'y', place }]);
  assertEquals(
    (await beside(`${folder.toUpperCase()}/y.mp3`)).a,
    unnamed({ code: 'shared_folder', path: folder }),
  );
  assertEquals(await beside('in/y.mp3'), names);
});
