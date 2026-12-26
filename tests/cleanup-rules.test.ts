import { assertEquals } from '@std/assert';
import {
  cleanTitle,
  cleanupRules,
  downloadEvidence,
  filenameTags,
  namesOnlyVersion,
  nonemptyTextValues,
  repairEncoding,
  stripTransportChars,
  type TextTags,
  undecodedBytes,
} from '../src/cleanup-rules.ts';
import cases from './fixtures/cleanup-iput.json' with { type: 'json' };

const empty: TextTags = {
  title: null,
  artists: null,
  album: null,
  albumArtists: null,
  genre: null,
  trackNumber: null,
};

Deno.test('cleanup: retained iPut cases with explicit library-safety differences', () => {
  const differences: Record<number, { title: string; why: string }> = {
    3: {
      title: cases.titles[3][0],
      why:
        'Without download evidence, dotted credits and capitalization are real title text.',
    },
    5: {
      title: cases.titles[5][0],
      why: 'Without download evidence, all capitals are not a defect.',
    },
    6: {
      title: cases.titles[6][0],
      why: 'Without download evidence, a final dot belongs to the title.',
    },
    7: {
      title: cases.titles[7][0],
      why:
        'A present title is never erased merely because it resembles a download ID.',
    },
  };
  for (const [index, [raw, artist, iput]] of cases.titles.entries()) {
    const expected = differences[index]?.title ?? iput;
    assertEquals(
      cleanTitle(raw, artist),
      expected,
      differences[index]?.why ?? raw,
    );
    assertEquals(cleanTitle(expected, artist), expected);
  }
  // Unlike iPut, invisible cleanup never changes full-width punctuation or the
  // ideographic space without download evidence.
  assertEquals(
    stripTransportChars(
      ' \uFF02Deai\uF022\u200B\uFF02\uFF1A\u00A0\u3000日本語\uFEFF ',
    ),
    '\uFF02Deai\uFF02\uFF1A\u00A0\u3000日本語',
  );
  assertEquals(stripTransportChars('\u{F0123}\u200D'), '\u200D');
});

Deno.test('cleanup: iPut filename cases without guessed albums or split credits', () => {
  for (const [file, artists, title, track] of cases.filenames) {
    // iPut's dotted-credit split is download-only now. A .mp4 extension is not
    // evidence, so this real name remains whole instead of inventing an artist.
    const dotted = file === 'Сима Чернышёва. Перевал.mp4';
    assertEquals(filenameTags(file as string), {
      title: dotted
        ? ['Сима Чернышёва. Перевал']
        : title === null
        ? null
        : [title],
      artists: dotted ? null : artists,
      trackNumber: track === null ? null : [track],
    });
  }
  assertEquals(filenameTags('Artist & Guest - Title.mp3').artists, [
    'Artist & Guest',
  ]);
});

Deno.test('cleanup: before values, multiplicity, reasons, and library-only rules', () => {
  const tags: TextTags = {
    ...empty,
    title: ['Artist - A TITLE (cover)'],
    artists: [' Artist ', 'Guest'],
    album: [' YouTube '],
    albumArtists: ['Various Artists'],
    genre: ['Music'],
  };
  const changes = cleanupRules(tags, '09 - Performer - Filename title.mp3');
  assertEquals(changes.artists, {
    before: [' Artist ', 'Guest'],
    after: ['Artist', 'Guest'],
    reason: 'transport_characters',
  });
  assertEquals(changes.album?.after, ['YouTube']);
  assertEquals(changes.albumArtists, undefined);
  assertEquals(changes.genre, undefined);
  assertEquals(changes.trackNumber?.after, ['9']);
  assertEquals(
    cleanupRules({ ...empty, title: ['Kept'] }, '_.mp3').title,
    undefined,
  );
  for (const category of cases.categories) {
    assertEquals(
      cleanupRules({ ...empty, genre: [category] }, '_.mp3').genre,
      category.trim() === category ? undefined : {
        before: [category],
        after: [category.trim()],
        reason: 'transport_characters',
      },
    );
    assertEquals(
      cleanupRules({
        ...empty,
        title: ['Song [Official Video]'],
        genre: [category],
      }, '_.mp3').genre?.after,
      null,
    );
  }
  // No aliases, no uploader substitution, no sort/compilation/music-video edits.
  assertEquals(
    cleanupRules({ ...empty, artists: ['@uploader'] }, '_.mp3').artists,
    undefined,
  );
  // Missing, empty and display fallback are never conflated in the before value.
  assertEquals(cleanupRules(empty, 'Artist - Title.mp3').title?.before, null);
  assertEquals(
    cleanupRules({ ...empty, title: [''] }, 'Artist - Title.mp3').title?.before,
    [''],
  );
  assertEquals(cleanupRules({ ...empty, title: ['3n45pdZUlfg'] }, '_.mp3'), {});
  assertEquals(
    cleanupRules({
      ...empty,
      title: ['Artist, Guest - TITLE NAME'],
      artists: ['Artist', 'Guest'],
    }, '_.mp3').title?.after,
    ['TITLE NAME'],
  );
});

Deno.test('cleanup: exact encoding round trips, not transliteration or recasing', () => {
  const examples = [
    ['FranÃ§ais', 'Français'],
    ['BeyoncÃ©', 'Beyoncé'],
    ['ÐŸÑ€Ð¸Ð²ÐµÑ‚', 'Привет'],
    ['Ïðèâåò', 'Привет'],
    ['Óêðà¿íà', 'Україна'],
    ['Ñðáè¼à', 'Србија'],
    ['Êèíî', 'Кино'],
  ];
  for (const [broken, expected] of examples) {
    assertEquals(repairEncoding(broken), expected, broken);
    assertEquals(
      cleanupRules({ ...empty, album: [broken] }, '_.mp3').album,
      { before: [broken], after: [expected], reason: 'encoding_roundtrip' },
    );
  }
  for (
    const correct of [
      'Français',
      'Édith Piaf',
      'München',
      'Straße',
      'Niño',
      'Beyoncé',
      'João',
      'Dvořák',
      'Český',
      'Привет',
      'Україна',
      'Србија',
      'Ђорђе',
      'Mixed Привет',
      'FranÃ',
      'Ã©',
      'Ã©Ã©',
      'ðŸŽµ',
      'Óêðà¿íà Guest',
      'ÄÖÜ',
      'ÅÄÖ',
      'ÁÂÃÄ',
    ]
  ) assertEquals(repairEncoding(correct), null, correct);
});

// All titles are text-only fixtures, not assertions about a recording or edition.
const curatedTitles = [
  'Rainy Day Women #12 & 35',
  '#1 Crush',
  '#41',
  '#SELFIE',
  'S.O.S.',
  'R.E.S.P.E.C.T.',
  'T.N.T.',
  'Mr.',
  'Goodbye...',
  'Theme [Alternative]',
  'PART II',
  '"Heroes"',
  'Firestarter',
  'HUMBLE.',
  '99 Luftballons',
  '1999',
  '7 Years',
  '4 Minutes',
  'Nothing Compares 2 U',
  '2 + 2 = 5',
  'B.O.B.',
  'D.A.N.C.E.',
  'U.N.I.T.Y.',
  'Y.M.C.A.',
  'L.O.V.E.',
  'P.Y.T. (Pretty Young Thing)',
  'M.A.A.D City',
  'DNA.',
  'LOVE.',
  'OK',
  'SOS',
  'XXX.',
  'II',
  'IV',
  'Symphony No. 9',
  'Piano Sonata XIV',
  'Heroes [Alternative]',
  'Song [Performance]',
  'The "A" Team',
  "'39",
  'Rock ' + "'n' Roll",
  '...Baby One More Time',
  'Björk',
  'Évidemment',
  'Ça plane pour moi',
  'Über den Wolken',
  '¿Quién?',
  'João e Maria',
  'Dvořák',
  'Миллион алых роз',
  'Группа крови',
  'Щедрик',
  'Ђорђе',
  'می\u200Cخواهم',
  '愛をこめて花束を',
  '第9話：旅立ち',
  '春よ、来い',
  '아리랑',
  'ألف ليلة وليلة',
];

Deno.test('cleanup: at least forty curated titles and the review corpus stay unchanged without evidence', () => {
  assertEquals(curatedTitles.length >= 40, true);
  for (const title of curatedTitles) {
    assertEquals(
      cleanupRules({
        ...empty,
        title: [title],
        artists: ['X'],
        trackNumber: ['1'],
      }, `${title}.mp3`),
      {},
      title,
    );
  }
  assertEquals(
    cleanupRules({
      ...empty,
      title: ['Firestarter'],
      artists: ['X'],
      trackNumber: ['1'],
    }, 'The Prodigy - Firestarter (Live).mp3'),
    {},
  );
  assertEquals(
    cleanupRules({
      ...empty,
      title: ['99 Luftballons'],
      artists: ['X'],
    }, '99 Luftballons.mp3'),
    {},
  );
  assertEquals(
    cleanupRules({
      ...empty,
      title: ['Intro - Part One'],
      trackNumber: ['1'],
    }, '01 Intro - Part One.mp3'),
    {},
  );
});

Deno.test('cleanup: filename hints need their specific evidence and cannot replace a present title', () => {
  const bare = cleanupRules(empty, '04 Mr. Brightside.mp3');
  assertEquals(bare.artists, undefined);
  assertEquals(bare.title?.after, ['Mr. Brightside']);
  assertEquals(bare.trackNumber?.after, ['4']);
  assertEquals(filenameTags('Mr. Brightside.mp3').artists, null);
  assertEquals(filenameTags('99 Luftballons.mp3').trackNumber, null);
  assertEquals(filenameTags('99 - Song.mp3').trackNumber, ['99']);
  assertEquals(filenameTags('99. Song.mp3').trackNumber, ['99']);
  assertEquals(filenameTags('07 Song.mp3').trackNumber, ['7']);
  assertEquals(filenameTags('Alternative.mp3').title, ['Alternative']);
  assertEquals(filenameTags('Firestarter.mp3').title, ['Firestarter']);
  assertEquals(filenameTags('Performance.mp3').title, ['Performance']);
  for (const title of ['99 Luftballons', '3n45pdZUlfg', 'Firestarter']) {
    assertEquals(
      cleanupRules({
        ...empty,
        title: [title],
        artists: ['X'],
        trackNumber: ['1'],
      }, 'Other - A completely different title.mp3').title,
      undefined,
    );
  }
  const tagged = { ...empty, title: ['Song'], trackNumber: ['1'] };
  assertEquals(cleanupRules(tagged, 'Artist - Song.mp3').artists?.after, [
    'Artist',
  ]);
  assertEquals(
    cleanupRules(tagged, 'Artist - Song (Live).mp3').artists,
    undefined,
  );
  assertEquals(
    cleanupRules({
      ...empty,
      title: ['99 Luftballons'],
      artists: ['X'],
    }, '99 - Luftballons.mp3').trackNumber,
    undefined,
  );
});

Deno.test('cleanup: download-only rules still preserve numeric hashes, leading hashtags, acronyms and Roman numerals', () => {
  for (
    const title of [
      'Rainy Day Women #12 & 35',
      '#1 Crush',
      '#41',
      '#SELFIE',
      'T.N.T.',
      'S.O.S.',
      'R.E.S.P.E.C.T.',
    ]
  ) {
    assertEquals(cleanTitle(`${title} [Official Video]`, ''), title);
  }
  assertEquals(cleanTitle('PART II [Official Video]', ''), 'Part II');
  assertEquals(cleanTitle('SYMPHONY XIV [Official Video]', ''), 'Symphony XIV');
  assertEquals(
    cleanTitle('Deai. TITLE NAME [Official Video]', 'Deai'),
    'Title name',
  );
  assertEquals(cleanTitle('Theme [Alternative]', ''), 'Theme [Alternative]');
  assertEquals(cleanTitle('Song [d9cdLIPERbs]', ''), 'Song');
  assertEquals(cleanTitle('Song #music [Official Video]', ''), 'Song');
  assertEquals(
    cleanTitle('Song (Live #music 4K) [Official Video]', ''),
    'Song (Live #music 4K)',
  );
});

Deno.test('cleanup: download evidence is original and specific, not a word or a random-looking title alone', () => {
  for (
    const title of [
      'Song [Official Video]',
      'Song (Official Music Video)',
      'Song [4K]',
      'Song [1080p]',
      'Song HD720p',
      '@uploader Song',
      'Song - on Deezer',
      'Song - on iTunes',
    ]
  ) {
    assertEquals(downloadEvidence('_.mp3', title), true, title);
  }
  assertEquals(downloadEvidence('d9cdLIPERbs.mp3'), true);
  for (
    const title of [
      'Firestarter',
      'Theme [Alternative]',
      'Song [Performance]',
      '3n45pdZUlfg',
      'Song 4K',
    ]
  ) {
    assertEquals(downloadEvidence('_.mp3', title), false, title);
  }
  assertEquals(
    cleanupRules({
      ...empty,
      title: ['3n45pdZUlfg'],
      genre: ['Entertainment'],
    }, '_.mp3').genre,
    undefined,
  );
  for (const marker of ['[1080p]', '(HD720p)', '[4K-50FPS]']) {
    assertEquals(cleanTitle(`Song ${marker}`, ''), 'Song', marker);
  }
});

Deno.test('cleanup: encoding runs on original bytes before transport cleanup, including artist comparisons', () => {
  const encoded = [
    '\u00D0\u00AD\u00D1\u0082\u00D0\u00BE\u00D1\u0082',
    '\u00D0\u00AD\u00D1\u201A\u00D0\u00BE\u00D1\u201A',
  ];
  for (const raw of encoded) {
    assertEquals(repairEncoding(raw), 'Этот');
    assertEquals(
      cleanupRules({
        ...empty,
        title: [raw],
        artists: [raw],
        album: [raw],
        albumArtists: [raw],
        genre: [raw],
        trackNumber: ['1'],
      }, '_.mp3'),
      Object.fromEntries(
        ['title', 'artists', 'album', 'albumArtists', 'genre'].map((field) => [
          field,
          { before: [raw], after: ['Этот'], reason: 'encoding_roundtrip' },
        ]),
      ),
    );
    assertEquals(
      cleanupRules({
        ...empty,
        title: [`${raw} - Song`],
        artists: [raw],
        trackNumber: ['1'],
      }, '_.mp3').title?.after,
      ['Song'],
    );
  }
  const meaningful = 'a\u200C\u200D\u200E\u200F\uFE0F\u{E0100}\u3000b';
  assertEquals(
    stripTransportChars(`\uFEFF \u00AD${meaningful}\u200B `),
    meaningful,
  );
  assertEquals(stripTransportChars(' \u00A0A  \u00A0 B\u00A0 '), 'A B');
});

Deno.test('cleanup: preserve French interior NBSP and unadmitted byte-like fragments', () => {
  assertEquals(stripTransportChars('Qui\u00a0?'), 'Qui\u00a0?');
  assertEquals(stripTransportChars('\u00a0Qui\u00a0?\u00a0'), 'Qui\u00a0?');
  assertEquals(stripTransportChars('Qui\u00a0\u00a0?'), 'Qui ?');
  assertEquals(cleanupRules({ ...empty, title: ['Qui\u00a0?'] }, '_.mp3'), {});
  const short = '\u00D0\u00AD\u00D1\u0082\u00D0\u00BE';
  assertEquals(repairEncoding(short), null);
  assertEquals(
    cleanupRules({ ...empty, title: [short], artists: [short] }, '_.mp3'),
    {},
  );
});

Deno.test('cleanup: distinguishing qualifiers remain intact', () => {
  for (
    const qualifier of [
      '(cover @performer #music 4K)',
      '(live 4K)',
      '(French version #music)',
      '(feat. Guest @guest)',
      '(contest edit 720p)',
      '(extended mix 4K)',
    ]
  ) assertEquals(cleanTitle(`Song ${qualifier}`, ''), `Song ${qualifier}`);
});
Deno.test('cleanup evidence: absolute basenames count, folder names never do', () => {
  assertEquals(downloadEvidence('/music/@channel Song.mp3'), true);
  assertEquals(
    cleanupRules({ ...empty, artists: ['Artist'] }, '/music/@channel Song.mp3')
      .title?.after,
    ['Song'],
  );
  for (const folder of ['@channel', 'Collection (Official Video)', 'HD1080p']) {
    assertEquals(downloadEvidence(`/music/${folder}/Song.mp3`), false);
    assertEquals(
      cleanupRules(
        { ...empty, title: ['SHOUTING TITLE'] },
        `/music/${folder}/Song.mp3`,
      ),
      {},
    );
  }
  assertEquals(downloadEvidence('/music/Song.mp3', '@channel Song'), true);
});

Deno.test('cleanup values: empty replacements are removed without reordering surviving values', () => {
  assertEquals(nonemptyTextValues(null), null);
  assertEquals(nonemptyTextValues(['']), null);
  assertEquals(nonemptyTextValues(['Rock', '', 'Pop', 'Rock']), [
    'Rock',
    'Pop',
    'Rock',
  ]);
});

Deno.test('cleanup values: already-empty values are not cleanup evidence', () => {
  for (const field of ['album', 'genre', 'artists'] as const) {
    for (const values of [[''], ['A', '']]) {
      assertEquals(cleanupRules({ ...empty, [field]: values }, '_.m4a'), {});
    }
    assertEquals(
      cleanupRules({ ...empty, [field]: ['\u200B'] }, '_.m4a')[field]?.after,
      null,
    );
    assertEquals(
      cleanupRules({ ...empty, [field]: ['A\u200B', ''] }, '_.m4a')[field]
        ?.after,
      ['A'],
    );
  }
});

Deno.test('cleanup: a song named after its artist keeps its name in front of a version', () => {
  for (
    const [artist, version] of [
      ['Black Sabbath', 'Live'],
      ['Iron Maiden', '2015 Remaster'],
      ['Black Sabbath', '2009 Remastered Version'],
      ['Motörhead', 'Live at Hammersmith'],
      ['Living in a Box', '12" Mix'],
      ['Talk Talk', '(Extended Version)'],
      ['Wet Wet Wet', 'Radio Edit'],
      ['Legião Urbana', 'Ao Vivo'],
      ['Los Lobos', 'En Vivo'],
      ['Кино', 'Концертная запись'],
    ]
  ) {
    const title = `${artist} - ${version}`;
    const tags = { ...empty, artists: [artist], trackNumber: ['1'] };
    assertEquals(cleanupRules({ ...tags, title: [title] }, '_.mp3'), {}, title);
    // The file name is no better evidence for a song called "Live".
    assertEquals(
      cleanupRules(tags, `${title}.mp3`).title?.after,
      [title],
      title,
    );
  }
  assertEquals(
    cleanTitle('Black Sabbath - Live [Official Video]', 'Black Sabbath'),
    'Black Sabbath - Live',
  );
  for (
    const song of [
      'Paranoid',
      'Live Forever',
      'Paranoid (Live)',
      '1999',
      'Paranoid (2009 Remaster)',
    ]
  ) assertEquals(cleanTitle(`Artist - ${song}`, 'Artist'), song);
});

Deno.test('cleanup: ambiguous file names give no track, artist or title', () => {
  const none = { title: null, artists: null, trackNumber: null };
  for (
    const file of [
      '311 - Down',
      '1999 - Prince',
      'Queen - News of the World - 01 - We Will Rock You',
      'Beethoven - Symphony No. 5 - I. Allegro',
      'Track 01',
    ]
  ) assertEquals(filenameTags(`${file}.mp3`), none, file);
  // A placeholder, a disc or the album is not the performer.
  for (
    const left of ['Unknown Artist', 'Various Artists', 'CD1', 'Greatest Hits']
  ) {
    const album = { ...empty, album: ['Greatest hits'] };
    const bare = cleanupRules(album, `${left} - Song.mp3`);
    assertEquals([bare.artists, bare.title?.after], [undefined, ['Song']]);
    assertEquals(
      cleanupRules({ ...album, title: ['Song'] }, `${left} - Song.mp3`),
      {},
    );
  }
  const tagged = { ...empty, artists: ['X'] };
  assertEquals(
    cleanupRules({ ...tagged, title: ['Song'] }, '101 - Song.mp3'),
    {},
  );
  assertEquals(
    cleanupRules(
      { ...tagged, title: ["'03 Bonnie & Clyde"] },
      '03 Bonnie & Clyde.mp3',
    ),
    {},
  );
  assertEquals(
    cleanupRules({ ...empty, artists: ['311'] }, '311 - Down.mp3').title?.after,
    ['Down'],
  );
  assertEquals(filenameTags('007 - Theme.mp3').trackNumber, ['7']);
});

Deno.test('cleanup: broken text without a safe repair keeps every byte', () => {
  const latin1 = (text: string) =>
    [...new TextEncoder().encode(text)].map((byte) => String.fromCharCode(byte))
      .join('');
  const cp1252 = (text: string) =>
    new TextDecoder('windows-1252').decode(new TextEncoder().encode(text));
  // Their bytes include NBSP and soft hyphen, alone, doubled or at the end.
  for (
    const text of ['歌舞伎町の女王', '봄날', 'Voilà 日本', 'à la carte 歌']
  ) {
    for (const broken of [latin1(text), cp1252(text)]) {
      assertEquals(
        cleanupRules({ ...empty, album: [broken] }, '_.mp3'),
        {},
        text,
      );
    }
  }
  assertEquals(stripTransportChars(' Do\u00ADnau\u00A0'), 'Donau');
  assertEquals(
    stripTransportChars(' Café  Übergrö\u00ADße '),
    'Café Übergröße',
  );
});

Deno.test('cleanup: version words and undecoded bytes are recognized on their own', () => {
  for (const text of ['Live', 'Pt. 2', '2011 Remaster', '(Live)', 'Dub Mix']) {
    assertEquals(namesOnlyVersion(text), true, text);
  }
  for (const text of ['Liverpool', '1999', 'Partners', 'Song (Live)', '']) {
    assertEquals(namesOnlyVersion(text), false, text);
  }
  for (const text of ['Ã\u00A0 la', 'æ­Œ', '\u00C5\u0092', '°¡³ª´Ù']) {
    assertEquals(undecodedBytes(text), true, text);
  }
  for (const text of ['', 'Song', 'Café', 'Do\u00ADnau', 'Où ?', 'Привет']) {
    assertEquals(undecodedBytes(text), false, text);
  }
});
