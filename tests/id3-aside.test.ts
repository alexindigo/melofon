import { assert, assertEquals, assertRejects } from '@std/assert';
import { Buffer } from 'node:buffer';
import { Demuxer } from 'node-av';
import { setFramesAside } from '../src/id3-aside.ts';
import { TagWriteRefusedError } from '../src/tag-refusal.ts';
import { readTextTags, snapshotTextTags, writeTags } from '../src/tags.ts';
import {
  id3Tag,
  id3Text,
  mpegAudio,
  type StoredFrame,
} from './helpers/old-tags.ts';

const PNG = new Uint8Array(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
));
const audio = await mpegAudio();
const latin1 = (text: string) => Buffer.from(text, 'latin1');
const title: StoredFrame = ['TIT2', id3Text('Artist - Song')];

/** Frames of a saved file as they are on disk, read without our own parser. */
function framesOf(file: Uint8Array): [string, string][] {
  const bytes = Buffer.from(file);
  assertEquals([...bytes.subarray(0, 6)], [73, 68, 51, 4, 0, 0]);
  const safe = (at: number) =>
    bytes[at] * 2097152 + bytes[at + 1] * 16384 + bytes[at + 2] * 128 +
    bytes[at + 3];
  const result: [string, string][] = [];
  for (let at = 10; at < 10 + safe(6) && bytes[at];) {
    const size = safe(at + 4);
    result.push([
      bytes.subarray(at, at + 4).toString(),
      bytes.subarray(at + 10, at + 10 + size).toString('latin1'),
    ]);
    at += 10 + size;
  }
  return result;
}

/** [versions, frames]. All of them were seen in old collections. */
const odd: Record<string, [(3 | 4)[], StoredFrame[]]> = {
  'a year under its older name': [[4], [['TYER', id3Text('1999')]]],
  'a year and a day under older names': [[4], [
    ['TYER', id3Text('1999')],
    ['TDAT', id3Text('0412')],
  ]],
  'a genre by number and name': [[3, 4], [['TCON', id3Text('(17)Rock')]]],
  'a genre by number': [[3, 4], [['TCON', id3Text('17')]]],
  'two comments in different languages': [[3, 4], [
    ['COMM', latin1('\0eng\0One')],
    ['COMM', latin1('\0deu\0Zwei')],
  ]],
  'two comments in one language': [[3, 4], [
    ['COMM', latin1('\0eng\0One')],
    ['COMM', latin1('\0eng\0Two')],
  ]],
  'two artist links': [[3, 4], [
    ['WOAR', latin1('http://example.invalid/1')],
    ['WOAR', latin1('http://example.invalid/2')],
  ]],
  'a custom field named like a frame': [[3, 4], [
    ['TPE2', id3Text('Band')],
    ['TXXX', id3Text('ALBUM ARTIST\0Other band')],
  ]],
  'custom fields that differ in case': [[3, 4], [
    ['TXXX', id3Text('Mood\0a')],
    ['TXXX', id3Text('MOOD\0b')],
  ]],
  'an empty composer': [[3, 4], [['TCOM', id3Text('')]]],
  'two composer frames': [[3, 4], [
    ['TCOM', id3Text('One')],
    ['TCOM', id3Text('Two')],
  ]],
  'the size of the file and recording dates': [[3, 4], [
    ['TSIZ', id3Text('123456')],
    ['TRDA', id3Text('4th to 7th of June')],
  ]],
  'old volume tables': [[3, 4], [
    ['RVAD', latin1('\x03\x10\0\x10\0\x10')],
    ['EQUA', latin1('\x10\x80\x10\0\x10')],
  ]],
};

for (const [name, [versions, frames]] of Object.entries(odd)) {
  Deno.test(`old frames: ${name} comes through every save as it was`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'id3-aside-' });
    const path = `${dir}/song.mp3`;
    try {
      for (const version of versions) {
        const bytes = Buffer.concat([
          id3Tag(version, [title, ...frames, ['TBPM', id3Text('120')]]),
          audio,
        ]);
        for (
          const change of [
            { text: { title: ['Song'] } },
            { picture: { bytes: PNG, mime: 'image/png' } },
            { lyrics: { text: 'Words' } },
          ]
        ) {
          await Deno.writeFile(path, bytes);
          await writeTags(path, change);
          const saved = await Deno.readFile(path);
          const names = new Set(frames.map(([id]) => id));
          assertEquals(
            framesOf(saved).filter(([id]) => names.has(id) && id !== 'TPE2'),
            frames.filter(([id]) => id !== 'TPE2').map(([id, data]) => [
              id,
              Buffer.from(data).toString('latin1'),
            ]),
          );
          assert(Buffer.from(saved).includes(audio));
          const input = await Demuxer.open(path);
          assertEquals(
            input.metadata.title,
            'text' in change ? 'Song' : 'Artist - Song',
          );
          await input.close();
          // And once more, from what this writer made.
          await writeTags(path, { text: { title: ['Again'] } });
          assertEquals((await readTextTags(path)).title, ['Again']);
        }
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test('old frames: a genre by number can itself be changed, and undone', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'id3-aside-genre-' });
  const path = `${dir}/song.mp3`;
  try {
    for (const version of [3, 4] as const) {
      await Deno.writeFile(
        path,
        Buffer.concat([
          id3Tag(version, [title, ['TCON', id3Text('(17)Rock')]]),
          audio,
        ]),
      );
      const { genre } = await readTextTags(path);
      const snapshot = await snapshotTextTags(path, ['genre']);
      await writeTags(path, { text: { genre: ['Pop'] } });
      assertEquals((await readTextTags(path)).genre, ['Pop']);
      await writeTags(path, {
        text: snapshot.values,
        expectedText: { genre: ['Pop'] },
        restoreText: snapshot,
      });
      assertEquals((await readTextTags(path)).genre, genre);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('old frames: only what needs it is set aside, never what is about to change', () => {
  const tag = (...frames: StoredFrame[]) =>
    new Uint8Array(id3Tag(4, [title, ...frames]));
  const names = (bytes: Uint8Array, change = /^$/) =>
    setFramesAside(bytes, (id) => change.test(id)).aside.map(({ id }) => id);
  const plain = tag(
    ['COMM', latin1('\0engiTunNORM\0 1')],
    ['COMM', latin1('\0eng\0Hi')],
    ['TXXX', id3Text('replaygain_track_gain\0-3 dB')],
    ['TCON', id3Text('Rock')],
  );
  assertEquals(names(plain), []);
  assertEquals(setFramesAside(plain, () => false).rest, plain);
  const genre = tag(['TCON', id3Text('17')], ['TYER', id3Text('1999')]);
  assertEquals(names(genre), ['TCON', 'TYER']);
  assertEquals(names(genre, /^TCON$/), ['TYER']);
  // Packed as a whole: TagLib gets it as it is.
  const packed = tag(['TYER', id3Text('1999')]);
  packed[5] = 0x80;
  assertEquals(names(packed), []);
});

Deno.test('old frames: a packed text frame refuses for good', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'id3-aside-packed-' });
  const path = `${dir}/song.mp3`;
  try {
    const tag = Buffer.from(id3Tag(3, [title, ['TCOM', id3Text('Composer')]]));
    tag[tag.indexOf('TCOM') + 9] = 0x80; // It says that it is compressed.
    const bytes = new Uint8Array(Buffer.concat([tag, audio]));
    await Deno.writeFile(path, bytes);
    const error = await assertRejects(
      () => writeTags(path, { text: { title: ['Song'] } }),
      TagWriteRefusedError,
    );
    assertEquals(error.reason, 'unrelated_tag');
    assertEquals(await Deno.readFile(path), bytes);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
