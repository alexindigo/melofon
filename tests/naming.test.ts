import { assert, assertEquals, assertThrows } from '@std/assert';
import {
  type AlbumFacts,
  defaultNamingTemplate,
  nameAlbum,
  NamingTemplateError,
  parseNamingTemplate,
  pathKey,
  type SongFacts,
} from '../src/naming.ts';

const album = (facts: Partial<AlbumFacts> = {}): AlbumFacts => ({
  artistKind: 'tagged',
  artistName: 'The Paper Kites',
  name: 'Harbour Lights',
  year: 2011,
  ...facts,
});
const song = (facts: Partial<SongFacts> = {}): SongFacts => ({
  id: facts.title ?? 'song',
  title: 'First Snow',
  artist: 'The Paper Kites',
  track: 1,
  disc: null,
  suffixes: ['.mp3'],
  ...facts,
});
/** The folder and the names, or the whole answer when there are none. */
function names(
  songs: SongFacts[],
  facts: Partial<AlbumFacts> = {},
  template = defaultNamingTemplate,
) {
  const result = nameAlbum(parseNamingTemplate(template), album(facts), songs);
  return 'problem' in result
    ? result
    : [result.folder, ...result.stems.values()];
}
/** Only the file names, where there have to be some. */
function files(...args: Parameters<typeof names>): string[] {
  const result = names(...args);
  assert(Array.isArray(result), JSON.stringify(result));
  return result.slice(1);
}
const bytes = (text: string) => new TextEncoder().encode(text).length;

Deno.test('names follow the default template', () => {
  assertEquals(
    names([song(), song({ title: 'Low Tide', track: 12, disc: 1 })]),
    ['The Paper Kites/Harbour Lights (2011)', '01 First Snow', '12 Low Tide'],
  );
});

Deno.test('names keep every script', () => {
  const cases: [artist: string, album: string, title: string][] = [
    ['Группа Причал', 'Тихая вода', 'Ёлка и «снег»'],
    ['港の灯', '静かな海', '第一話「雪」'],
    ['Sigur Fjörður', 'Þögn', 'Ævintýri nº 1'],
    ['فرقة الميناء', 'ليل', 'أغنية'],
    ['Emoji 👩‍👩‍👧', '🌊', "It's 50% (live) & more!"],
  ];
  for (const [artistName, name, title] of cases) {
    assertEquals(names([song({ title })], { artistName, name }), [
      `${artistName}/${name} (2011)`,
      `01 ${title}`,
    ]);
  }
});

Deno.test('names replace what a file system refuses', () => {
  const cases: [value: string, folder: string, file: string][] = [
    ['AC/DC', 'AC_DC', 'AC_DC'],
    ['a<b>c:d"e\\f|g?h*i', 'a_b_c_d_e_f_g_h_i', 'a_b_c_d_e_f_g_h_i'],
    ['nul\0tab\tnew\nline\x7f\x85', 'nul_tab_new_line__', 'nul_tab_new_line__'],
    ['two\u2028lines', 'two_lines', 'two_lines'],
    ['  Spaces  ', 'Spaces', 'Spaces'],
    // A trailing dot is harmless in front of an extension.
    ['R.E.M.', 'R.E.M_', 'R.E.M.'],
    ['...', '_._', '_..'],
    ['..', '__', '_.'],
    ['.hidden', '_hidden', '_hidden'],
    ['CON', 'CON_', 'CON_'],
    ['aux.live', 'aux_.live', 'aux_.live'],
    ['Com1 ', 'Com1_', 'Com1_'],
    ['LPT\u00b9', 'LPT\u00b9_', 'LPT\u00b9_'],
    ['Console', 'Console', 'Console'],
    ['?', '_', '_'],
    ['broken \ud800 half', 'broken \ufffd half', 'broken \ufffd half'],
  ];
  for (const [value, folder, file] of cases) {
    assertEquals(
      names([song({ title: value })], { name: value }, '{album}/{title}'),
      [folder, file],
      JSON.stringify(value),
    );
  }
});

Deno.test('names are written in one Unicode form', () => {
  assertEquals(
    names([song({ title: 'Cafe\u0301' })], { name: 'E\u0301te\u0301' }),
    ['The Paper Kites/\u00c9t\u00e9 (2011)', '01 Caf\u00e9'],
  );
});

Deno.test('long names are cut between characters and keep number, year and suffix', () => {
  const family = '👩‍👩‍👧';
  const texts = [
    'a'.repeat(400),
    '雪'.repeat(200),
    'e\u0323\u0302'.repeat(200),
  ];
  for (const text of [...texts, family.repeat(40)]) {
    const suffixes = ['.flac', `.lyrics-${'0'.repeat(64)}.lrc`] as const;
    const result = nameAlbum(
      parseNamingTemplate(defaultNamingTemplate),
      album({ name: text, artistName: text }),
      [song({ title: text, suffixes })],
    );
    assert('stems' in result);
    const [stem] = result.stems.values();
    const [artist, folder] = result.folder.split('/');
    for (const suffix of suffixes) assert(bytes(stem + suffix) <= 255);
    assert(bytes(stem + suffixes[1]) > 225, 'no more is cut than needed');
    assert(bytes(artist) <= 255 && bytes(artist) > 225);
    assert(bytes(folder) <= 255 && bytes(folder) > 225);
    assert(stem.startsWith('01 '));
    assert(folder.endsWith(' (2011)'));
    const whole = text.normalize('NFC');
    assert(whole.startsWith(stem.slice(3)));
    if (text.startsWith(family)) {
      assertEquals(stem.slice(3).replaceAll(family, ''), '');
    }
  }
});

Deno.test('a field that is there as often as it can be never leaves a name empty', () => {
  const template = parseNamingTemplate(
    `${'{album}'.repeat(16)}${'a'.repeat(60)}/${'{title}'.repeat(16)}${
      'b'.repeat(60)
    }`,
  );
  const long = '\u{20000}'.repeat(300);
  const named = nameAlbum(template, album({ name: long }), [song({
    title: long,
    suffixes: ['.mp3', `.lyrics-${'0'.repeat(64)}.lrc`],
  })]);
  assert('folder' in named);
  for (const name of [named.folder, ...named.stems.values()]) {
    assert(name.startsWith('\u{20000}'), name);
  }
});

Deno.test('one character that is too long is still cut to fit', () => {
  const [stem] = files([
    song({ title: `e${'\u0301'.repeat(300)}` }),
  ]);
  assert(bytes(`${stem}.mp3`) <= 255);
  assert(stem.startsWith('01 \u00e9'));
});

Deno.test('compilations and artists follow the album rules', () => {
  const songs = [song(), song({ title: 'Low Tide', artist: 'Mira', track: 2 })];
  const folder = (facts: Partial<AlbumFacts>) => {
    const result = names(songs, facts);
    return Array.isArray(result) ? result[0] : result;
  };
  assertEquals(
    folder({ artistKind: 'various', artistName: null }),
    'Various Artists/Harbour Lights (2011)',
  );
  assertEquals(
    folder({ artistKind: 'shared', artistName: 'Mira' }),
    'Mira/Harbour Lights (2011)',
  );
  assertEquals(folder({ artistKind: 'unknown', artistName: null }), {
    problem: 'missing_tag',
    field: 'albumArtist',
    songIds: ['song', 'Low Tide'],
  });
  assertEquals(
    names(songs, {}, '{album}/{track} {artist} - {title}'),
    [
      'Harbour Lights',
      '01 The Paper Kites - First Snow',
      '02 Mira - Low Tide',
    ],
  );
});

Deno.test('albums of several discs show the disc', () => {
  const discs = [
    song({ disc: 1 }),
    song({ title: 'Low Tide', disc: 2 }),
  ];
  assertEquals(files(discs), ['1-01 First Snow', '2-01 Low Tide']);
  assertEquals(
    files(discs, {}, '{album}/{disc}.{track} {title}'),
    ['1.01 First Snow', '2.01 Low Tide'],
  );
  // The second disc alone still says so.
  assertEquals(files([discs[1]]), ['2-01 Low Tide']);
  assertEquals(
    files([...discs, song({ title: 'Ebb', disc: 10 })]),
    ['01-01 First Snow', '02-01 Low Tide', '10-01 Ebb'],
  );
  assertEquals(names([...discs, song({ title: 'Ebb', track: 2 })]), {
    problem: 'missing_tag',
    field: 'disc',
    songIds: ['Ebb'],
  });
  // Without a track number in the names nobody needs the disc.
  assertEquals(
    files([...discs, song({ title: 'Ebb' })], {}, '{album}/{title}'),
    ['First Snow', 'Low Tide', 'Ebb'],
  );
  // One disc needs no disc number, even where the template shows it.
  assertEquals(
    files([song()], {}, '{album}/{disc}-{track}'),
    ['1-01'],
  );
});

Deno.test('track numbers of one album have the same width', () => {
  assertEquals(
    files([song(), song({ title: 'Low Tide', track: 104 })]),
    ['001 First Snow', '104 Low Tide'],
  );
});

Deno.test('an album without a needed tag gets no names at all', () => {
  const complete = song({ title: 'Low Tide', track: 2 });
  const cases: [Partial<SongFacts>, Partial<AlbumFacts>, string][] = [
    [{ title: null }, {}, 'title'],
    [{ title: ' \u00a0 ' }, {}, 'title'],
    [{ track: null }, {}, 'track'],
    [{ track: 0 }, {}, 'track'],
    [{}, { name: null }, 'album'],
    [{}, { year: null }, 'year'],
    [{}, { year: 0 }, 'year'],
  ];
  for (const [facts, albumFacts, field] of cases) {
    const result = names([song({ ...facts, id: 'bad' }), complete], albumFacts);
    assert(!Array.isArray(result) && result.problem === 'missing_tag');
    assertEquals(result.field, field);
    assertEquals(
      result.songIds,
      Object.keys(facts).length ? ['bad'] : ['bad', 'Low Tide'],
    );
  }
  // What the template doesn't use may be missing.
  assertEquals(
    names([song({ track: null })], { year: null }, '{album}/{title}'),
    ['Harbour Lights', 'First Snow'],
  );
});

Deno.test('two songs never get one name, nor names that some systems mix up', () => {
  const cases: [string, string][] = [
    ['Intro', 'Intro'],
    ['Intro', 'INTRO'],
    ['Stra\u00dfe', 'STRASSE'],
    ['\u00e9t\u00e9', 'e\u0301te\u0301'],
    ['\u039f\u0394\u039f\u03a3', '\u03bf\u03b4\u03bf\u03c3'],
    ['What?', 'What*'],
  ];
  for (const [first, second] of cases) {
    // Their lyrics would be the same file, whatever the songs end in.
    const songs = [
      song({ id: 'one', title: first, suffixes: ['.mp3'] }),
      song({ id: 'two', title: second, suffixes: ['.flac'] }),
      song({ id: 'three', title: 'Other' }),
    ];
    assertEquals(names(songs, {}, '{album}/{title}'), {
      problem: 'same_name',
      songIds: ['one', 'two'],
    }, `${first} ${second}`);
  }
});

Deno.test('songs that differ only in what is cut off get no names', () => {
  const songs = ['', 'b'].map((end) =>
    song({ id: `song${end}`, title: `${'a'.repeat(400)}${end}` })
  );
  assertEquals(names(songs, {}, '{album}/{title}'), {
    problem: 'same_name',
    songIds: ['song', 'songb'],
  });
});

Deno.test('path keys ignore case and Unicode form, and nothing else', () => {
  assertEquals(pathKey('Caf\u00e9/A.MP3'), pathKey('cafe\u0301/a.mp3'));
  assert(pathKey('Cafe/a.mp3') !== pathKey('Caf\u00e9/a.mp3'));
  assert(pathKey('a b') !== pathKey('a  b'));
});

Deno.test('templates that could mix or split albums are refused', () => {
  const cases: [template: string, code: string][] = [
    ['', 'folder_name'],
    ['{title}', 'album_missing'],
    ['{albumArtist}/{track} {title}', 'album_missing'],
    ['{album}/{year}', 'song_missing'],
    ['{album}/{artist}/{title}', 'song_field_in_folder'],
    ['{album}/CD{disc}/{title}', 'song_field_in_folder'],
    ['{album}/{composer} {title}', 'unknown_field'],
    ['{album}/{} {title}', 'unknown_field'],
    ['{album}/{title', 'braces'],
    ['{album}/title}', 'braces'],
    ['/{album}/{title}', 'folder_name'],
    ['{album}//{title}', 'folder_name'],
    ['../{album}/{title}', 'folder_name'],
    ['.{album}/{title}', 'folder_name'],
    ['{album} /{title}', 'folder_name'],
    ['{album}/{title}.', 'folder_name'],
    ['{album}\\{title}', 'characters'],
    ['{album}: {year}/{title}', 'characters'],
    ['{album}\n/{title}', 'characters'],
    ['{album}\ud800/{title}', 'characters'],
    [`${'a'.repeat(61)}{album}/{title}`, 'too_long'],
    [`${'a/'.repeat(8)}{album}/{title}`, 'too_long'],
    [`${'{album}'.repeat(17)}/{title}`, 'too_long'],
    [`{album}/${'{title}'.repeat(17)}`, 'too_long'],
  ];
  for (const [template, code] of cases) {
    const error = assertThrows(
      () => parseNamingTemplate(template),
      NamingTemplateError,
      undefined,
      template,
    );
    assertEquals(error.code, code, template);
  }
});

Deno.test('fixed text and depth are up to the user', () => {
  assertEquals(
    names(
      [song()],
      {},
      'Music/{year}/{albumArtist} - {album}/{track}. {title}',
    ),
    ['Music/2011/The Paper Kites - Harbour Lights', '01. First Snow'],
  );
});
