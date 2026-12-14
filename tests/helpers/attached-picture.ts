import { assert, assertEquals } from '@std/assert';
import { Buffer } from 'node:buffer';
import {
  AV_DISPOSITION_ATTACHED_PIC,
  AVMEDIA_TYPE_VIDEO,
  Demuxer,
} from 'node-av';
import { writeTags } from '../../src/tags.ts';

const ALBUM = 'tests/fixtures/library/Fixture Artist/Fixture Album';
export type AttachedPictureKind = 'mp3' | 'flac' | 'audio' | 'video' | 'cover';

/** Reorder MP4 children without changing any media offsets. The
 * fixture has ordinary 32-bit boxes. Hide unwanted tracks as free space so
 * audio-only and cover-only inputs retain the original encoded bytes. */
function artworkFirstMp4(bytes: Uint8Array, kind: AttachedPictureKind) {
  const result = Buffer.from(bytes);
  function boxes(start: number, end: number) {
    const found: { start: number; end: number; type: string }[] = [];
    for (let at = start; at < end;) {
      const size = result.readUInt32BE(at);
      assert(
        size >= 8 && at + size <= end,
        'fixture requires 32-bit MP4 boxes',
      );
      found.push({
        start: at,
        end: at + size,
        type: result.toString('ascii', at + 4, at + 8),
      });
      at += size;
    }
    return found;
  }
  const moov = boxes(0, result.length).find((box) => box.type === 'moov');
  assert(moov);
  const children = boxes(moov.start + 8, moov.end);
  const artwork = children.find((box) => box.type === 'udta');
  assert(artwork, 'TagLib must write the cover metadata');
  for (const track of children.filter((box) => box.type === 'trak')) {
    const mdia = boxes(track.start + 8, track.end).find((box) =>
      box.type === 'mdia'
    );
    assert(mdia);
    const hdlr = boxes(mdia.start + 8, mdia.end).find((box) =>
      box.type === 'hdlr'
    );
    assert(hdlr);
    const handler = result.toString('ascii', hdlr.start + 16, hdlr.start + 20);
    if (kind === 'cover' || (kind === 'audio' && handler === 'vide')) {
      result.write('free', track.start + 4, 'ascii');
    }
  }
  const ordered = [
    ...children.filter((box) => box.type === 'mvhd'),
    artwork,
    ...children.filter((box) => box !== artwork && box.type !== 'mvhd'),
  ];
  result.set(
    Buffer.concat(ordered.map((box) => result.subarray(box.start, box.end))),
    moov.start + 8,
  );
  return result;
}

/** Real encoded fixtures plus TagLib artwork, never a media CLI. Validate
 * demuxed preconditions so a changed fixture cannot silently weaken a test. */
export async function attachedPictureFixture(
  path: string,
  kind: AttachedPictureKind,
) {
  const source = kind === 'mp3'
    ? `${ALBUM}/01 - First Song.mp3`
    : kind === 'flac'
    ? 'tests/fixtures/media/clip.flac'
    : `${ALBUM}/03 - Clip.mp4`;
  await Deno.copyFile(source, path);
  const picture = await Deno.readFile(`${ALBUM}/cover.jpg`);
  await writeTags(path, { picture: { bytes: picture, mime: 'image/jpeg' } });
  if (kind !== 'mp3' && kind !== 'flac') {
    await Deno.writeFile(
      path,
      artworkFirstMp4(await Deno.readFile(path), kind),
    );
  }
  await using input = await Demuxer.open(path);
  const pictures = input.streams.filter((stream) =>
    stream.codecpar.codecType === AVMEDIA_TYPE_VIDEO &&
    (stream.disposition & AV_DISPOSITION_ATTACHED_PIC) !== 0
  );
  assertEquals(
    pictures.length,
    1,
    'fixture must have one real attached picture',
  );
  const moving = input.streams.filter((stream) =>
    stream.codecpar.codecType === AVMEDIA_TYPE_VIDEO &&
    (stream.disposition & AV_DISPOSITION_ATTACHED_PIC) === 0
  );
  assertEquals(moving.length, kind === 'video' ? 1 : 0);
  assertEquals(input.audio() !== undefined, kind !== 'cover');
  if (kind === 'video') {
    assert(
      pictures[0].index < moving[0].index,
      'cover must precede moving video',
    );
    assertEquals([moving[0].codecpar.width, moving[0].codecpar.height], [
      160,
      120,
    ]);
    assert(
      pictures[0].codecpar.width !== 160 || pictures[0].codecpar.height !== 120,
      'cover dimensions must differ from moving video',
    );
  }
  return picture;
}
