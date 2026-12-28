import { assert, assertEquals } from '@std/assert';
import { hasPlainTags } from '../src/tag-structure.ts';
import { tagFileProperties, writeTags } from '../src/tags.ts';
import { tagStructures } from './helpers/old-tags.ts';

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
