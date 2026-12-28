import { assertEquals, assertRejects } from '@std/assert';
import {
  lostTagReason,
  markedTagRefusal,
  markTagRefusal,
  tagRefusalText,
  TagWriteRefusedError,
} from '../src/tag-refusal.ts';
import { writeTags } from '../src/tags.ts';
import { oldTagFile, tagStructures } from './helpers/old-tags.ts';

Deno.test('tag refusal: a reason survives as the end of a job error, and nothing else is taken for one', () => {
  const text = `PublicationRefusedError: ${
    markTagRefusal('/music/a [b].mp3: refused', 'ape_tag')
  }`;
  assertEquals(markedTagRefusal(text), 'ape_tag');
  for (
    const other of [
      undefined,
      null,
      '',
      'failed [toString]',
      'failed [ape_tag] later',
      '/music/Song [ape].mp3',
    ]
  ) assertEquals(markedTagRefusal(other), undefined);
  assertEquals(
    tagRefusalText('ape_tag'),
    'The file was not changed. It has an APE tag that saving would alter.',
  );
});

Deno.test('tag refusal: the reason names the kind of tag that could not be kept', () => {
  const file = { format: 'MP3', tags: ['ID3v2.4'], lostChapters: false };
  assertEquals(lostTagReason(file), 'unrelated_tag');
  assertEquals(lostTagReason({ ...file, lostChapters: true }), 'chapters');
  assertEquals(
    lostTagReason({ ...file, tags: ['ID3v2.2', 'APEv2'] }),
    'ape_tag',
  );
  assertEquals(lostTagReason({ ...file, tags: ['ID3v2.2'] }), 'id3v22');
  assertEquals(lostTagReason({ ...file, format: 'WAV' }), 'wav_tags');
});

Deno.test('tag refusal: a song that ends inside a frame names its APE tag, not its audio', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'tag-refusal-cut-' });
  try {
    const path = `${dir}/song.mp3`;
    const { bytes } = (await tagStructures())['last frame cut, APE'];
    await Deno.writeFile(path, bytes);
    const refused = await assertRejects(
      () => writeTags(path, { text: { title: ['Song'] } }),
      TagWriteRefusedError,
    );
    assertEquals(refused.reason, 'ape_tag');
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (
  const [kind, reason] of [
    ['ape', 'ape_tag'],
    ['id3v22', 'id3v22'],
    ['chapters', 'chapters'],
    ['wav', 'wav_tags'],
  ] as const
) {
  Deno.test(`tag refusal ${kind}: title, cover and lyrics are refused with the reason, and no byte changes`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'tag-refusal-' });
    try {
      const { extension, bytes } = await oldTagFile(kind);
      const path = `${dir}/song.${extension}`;
      for (
        const change of [
          { text: { title: ['Song'] } },
          { lyrics: { text: 'Words' } },
          {
            picture: {
              bytes: await Deno.readFile(
                'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
              ),
              mime: 'image/jpeg',
            },
          },
        ]
      ) {
        await Deno.writeFile(path, bytes);
        const refused = await assertRejects(
          () => writeTags(path, change),
          TagWriteRefusedError,
        );
        assertEquals(refused.reason, reason);
        assertEquals(await Deno.readFile(path), new Uint8Array(bytes));
        assertEquals([...Deno.readDirSync(dir)].length, 1);
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}
