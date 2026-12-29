import { assert, assertEquals, assertThrows } from '@std/assert';
import {
  CleanupSessionError,
  suggestCleanup,
  validateCleanupName,
  validateCleanupSong,
  validateCleanupTextValue,
} from '../src/cleanup-session.ts';
import { eligibleCleanupFields } from '../src/cleanup-eligibility.ts';
import type { TextTags } from '../src/cleanup-rules.ts';

export const emptyTags: TextTags = {
  title: null,
  artists: null,
  album: null,
  albumArtists: null,
  genre: null,
  trackNumber: null,
};
const song = { ref: '', fileName: '_.mp3', tags: emptyTags };

function refuses(
  operation: () => unknown,
  code = 'invalid_field',
  field?: string,
) {
  const error = assertThrows(operation, CleanupSessionError);
  assertEquals(error.code, code);
  if (field !== undefined) assertEquals(error.field, field);
  return error;
}

Deno.test('cleanup suggestions: strict batch shapes, boundaries and structural errors', () => {
  assertEquals(suggestCleanup({ songs: [song] }).suggestions, [{
    ref: '',
    fields: {},
  }]);
  assertEquals(
    suggestCleanup({ songs: Array(500).fill(song) }).suggestions.length,
    500,
  );
  refuses(() => suggestCleanup({ songs: [] }), 'invalid_field', 'songs');
  refuses(() => suggestCleanup({ songs: Array(501).fill(song) }), 'too_large');
  for (const input of [null, [], true, 'songs', {}, { songs: null }]) {
    refuses(() => suggestCleanup(input));
  }
  refuses(
    () => suggestCleanup({ songs: [song], privateValue: 'secret' }),
    'unknown_field',
    'body',
  );
  for (const key of ['ref', 'fileName', 'tags']) {
    const input = { ...song } as Record<string, unknown>;
    delete input[key];
    refuses(() => validateCleanupSong(input));
    input[key] = 4;
    refuses(() => validateCleanupSong(input));
  }
  refuses(
    () => suggestCleanup({ songs: [{ ...song, privateKey: true }] }),
    'unknown_field',
    'songs[0]',
  );
  for (const key of Object.keys(emptyTags)) {
    const tags = { ...emptyTags } as Record<string, unknown>;
    delete tags[key];
    refuses(() => suggestCleanup({ songs: [{ ...song, tags }] }));
    tags[key] = [];
    refuses(() => suggestCleanup({ songs: [{ ...song, tags }] }));
  }
  refuses(
    () => validateCleanupSong({ ...song, tags: { ...emptyTags, secret: 1 } }),
    'unknown_field',
    'song.tags',
  );
});

Deno.test('cleanup text/name validation preserves exact arrays without normalization', () => {
  const values = ['', ' A/B ', 'A', 'A', 'e\u0301', '\u00e9'];
  assertEquals(validateCleanupTextValue(values, 'tags.title'), values);
  assertEquals(validateCleanupTextValue(null, 'tags.title'), null);
  assertEquals(validateCleanupTextValue(['x'.repeat(4096)], 'title'), [
    'x'.repeat(4096),
  ]);
  assertEquals(validateCleanupTextValue(['\u00e9'.repeat(2048)], 'title'), [
    '\u00e9'.repeat(2048),
  ]);
  for (const value of [[], '', {}, [null], [1], ['\0'], ['\n'], ['\uD800']]) {
    refuses(() => validateCleanupTextValue(value, 'title'));
  }
  refuses(
    () => validateCleanupTextValue(['\u00e9'.repeat(2049)], 'title'),
    'too_large',
    'title',
  );
  refuses(
    () => validateCleanupSong({ ...song, ref: 'x'.repeat(4097) }),
    'too_large',
  );
  for (const file of ['', '.', '..', 'a/b', 'a\\b', 'a\n', '\uDFFF']) {
    refuses(() => validateCleanupName(file));
  }
  assertEquals(validateCleanupName('x'.repeat(255)), 'x'.repeat(255));
  refuses(() => validateCleanupName('\u00e9'.repeat(128)), 'too_large');
});

Deno.test('cleanup suggestions: order, duplicate refs, empty fixes and shared format eligibility', () => {
  const tags = { ...emptyTags, title: [''], album: [' Album '] };
  const result = suggestCleanup({
    songs: [
      { ...song, ref: 'same', fileName: 'Artist - Song.mp3', tags },
      { ...song, ref: 'same', fileName: 'Artist - Song.M4A', tags },
      song,
    ],
  });
  assertEquals(result.suggestions.map((s) => s.ref), ['same', 'same', '']);
  assertEquals(result.ruleVersion, 1);
  assertEquals(result.suggestions[2].fields, {});
  assert(!result.suggestions[0].fields.title);
  assert(result.suggestions[1].fields.title);
  const fields = {
    title: { before: [''], after: ['Song'], reason: 'filename' as const },
    album: {
      before: [' Album '],
      after: ['Album'],
      reason: 'transport_characters' as const,
    },
  };
  assertEquals(eligibleCleanupFields(fields, 'mp3'), { album: fields.album });
  assertEquals(eligibleCleanupFields(fields, 'MP4'), fields);
  assertEquals(eligibleCleanupFields(fields, 'm4a'), fields);
  assert(fields.title, 'filter never mutates the pure rules result');
});

Deno.test('cleanup suggestions: WAV gets the same ones as MP3', () => {
  const tags = { ...emptyTags, title: [' Artist - Song '], album: [' Album '] };
  const { suggestions } = suggestCleanup({
    songs: ['mp3', 'wav', 'WAV'].map((extension) => ({
      ref: extension,
      fileName: `Song.${extension}`,
      tags,
    })),
  });
  assertEquals(Object.keys(suggestions[0].fields).sort(), ['album', 'title']);
  for (const { fields } of suggestions) {
    assertEquals(fields, suggestions[0].fields);
  }
  // An empty value could not be brought back there either.
  assertEquals(
    eligibleCleanupFields({
      title: { before: [''], after: ['Song'], reason: 'filename' },
    }, 'wav'),
    {},
  );
});
