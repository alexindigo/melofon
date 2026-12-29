import { assert, assertEquals } from '@std/assert';
import { Buffer } from 'node:buffer';
import { hasPlainTags } from '../src/tag-structure.ts';
import { tagFileProperties, writeTags } from '../src/tags.ts';
import {
  id3Tag,
  id3Text,
  mpegAudio,
  tagStructures,
} from './helpers/old-tags.ts';

const cover = await Deno.readFile(
  'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
);
const changes = {
  title: { text: { title: ['Song'] } },
  cover: { picture: { bytes: cover, mime: 'image/jpeg' } },
  lyrics: { lyrics: { text: 'Words' } },
};

Deno.test('tag structure: whatever looks plain can be saved, for every kind of file', async (t) => {
  const dir = await Deno.makeTempDir({ prefix: 'tag-structure-' });
  const plain: string[] = [];
  try {
    for (
      const [name, { extension, bytes }] of Object.entries(
        await tagStructures(),
      )
    ) {
      await t.step(name, async () => {
        const path = `${dir}/song.${extension}`;
        await Deno.writeFile(path, bytes);
        const values = await tagFileProperties(path).then(
          (properties) => Object.values(properties).flatMap((v) => v ?? []),
          () => [],
        );
        if (!await hasPlainTags(path, values)) return;
        plain.push(name);
        for (const change of Object.values(changes)) {
          await Deno.writeFile(path, bytes);
          await writeTags(path, change);
        }
      });
    }
    // And the look is worth something: ordinary files do not need a trial.
    for (
      const name of [
        'ID3v2.3, ordinary frames',
        'ID3v2.4, ordinary frames',
        'ID3v2.3, year',
        'ID3v2.4, recording time',
        'ID3v2.4 and ID3v1',
        'ID3v2.3, empty space',
        'ID3v2.4, empty space',
        'no tags',
        'flac',
        'm4a',
      ]
    ) assert(plain.includes(name), name);
    assertEquals(plain.filter((name) => /APE|2\.2|chapter|wav/.test(name)), []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** Every name in the TagLib that is shipped, whatever it is used for there. */
async function writerNames(): Promise<string[]> {
  const binary = Buffer.from(
    await Deno.readFile('node_modules/taglib-wasm/dist/taglib-wasi.wasm'),
  ).toString('latin1');
  const names = binary.match(/[A-Za-z][A-Za-z0-9_ :-]{2,40}(?=\0)/g)!
    .filter((name) => name === name.toUpperCase());
  // The end of one name can be the only place where another is stored.
  return [...new Set([...names, 'TITLE', 'ARTIST', 'ALBUM', 'DATE', 'WORK'])];
}

Deno.test('tag structure: a custom field looks plain only if no name of the writer can be meant', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'tag-structure-names-' });
  const path = `${dir}/song.mp3`;
  try {
    const audio = await mpegAudio();
    const numbers: Record<string, string> = {
      TRCK: '3/12',
      TPOS: '1/2',
      TBPM: '120',
      TCMP: '1',
      TDRC: '1999',
      TLAN: 'eng',
    };
    // One of each frame, so that a field with the name of any of them shows.
    const frames =
      ('TIT1 TIT2 TIT3 TPE1 TPE2 TPE3 TPE4 TALB TRCK TPOS TCON TCOM TEXT ' +
        'TCOP TENC TSSE TBPM TPUB TSRC TLAN TMED TKEY TCMP TSOA TSOP TSOT ' +
        'TSO2 TSOC TDRC').split(' ').map((id) =>
          [id, id3Text(numbers[id] ?? `Text of ${id}`)] as [string, Buffer]
        );
    const look = async (...fields: string[]) => {
      await Deno.writeFile(
        path,
        Buffer.concat([
          id3Tag(4, [
            ...frames,
            ...fields.map((name) =>
              ['TXXX', id3Text(`${name}\0Custom`)] as [string, Buffer]
            ),
          ]),
          audio,
        ]),
      );
      return await hasPlainTags(path, []);
    };
    assert(await look());
    await writeTags(path, changes.title);
    const names = await writerNames();
    assert(names.length > 300 && names.includes('MUSICBRAINZ_ALBUMID'));
    const plain: string[] = [];
    const refused: string[] = [];
    for (const name of names) {
      if (!await look(name)) continue;
      plain.push(name);
      await writeTags(path, changes.title).catch(() => refused.push(name));
    }
    assertEquals(refused, []);
    assertEquals(
      [
        'ALBUM',
        'TITLE',
        'LABEL',
        'COMMENT',
        'ALBUM ARTIST',
        'MUSICBRAINZ_ALBUMID',
        'URL:',
      ]
        .filter((name) => plain.includes(name)),
      [],
    );
    // Two spellings of one name.
    assertEquals(
      await look('MusicBrainz Album Id', 'MUSICBRAINZ_ALBUMID'),
      false,
    );
    // What taggers and players add to ordinary files needs no trial.
    for (
      const fields of [
        ['replaygain_track_gain', 'replaygain_track_peak'],
        ['MusicBrainz Album Id', 'MusicBrainz Artist Id', 'Acoustid Id'],
        ['MusicBrainz Album Type', 'MusicBrainz Album Release Country'],
        ['SCRIPT', 'BARCODE', 'ASIN', 'CATALOGNUMBER', 'ARTISTS'],
        ['originalyear'],
      ]
    ) {
      assert(await look(...fields), fields.join());
      await writeTags(path, changes.title);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
