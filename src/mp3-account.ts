// Which bytes of an MP3 nobody can speak for? A comparison before and after a
// save proves something only when it starts from all bytes of the file, so this
// reads them on its own: none of the code that converts or edits tags is used.
import { Buffer } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';
import { mp3Parts, readRange } from './mp3-parts.ts';
import { openLibraryFile } from './library-files.ts';

export interface RawFrame {
  id: string;
  /** Both flag bytes, 0 in ID3v2.2. */
  flags: number;
  body: Uint8Array;
}
export interface RawTag {
  version: number;
  frames: RawFrame[];
  /** Everything behind the frames is empty space. */
  complete: boolean;
}

/** The first tag of these bytes and its length. Null when it is damaged: the
 * readers of its frames refuse that with a reason of their own. */
export function rawId3Tag(
  bytes: Uint8Array,
): { tag: RawTag | null; length: number } {
  const version = bytes[3];
  const length = 10 + bytes[6] * 2097152 + bytes[7] * 16384 + bytes[8] * 128 +
    bytes[9];
  let body = bytes.subarray(10, length);
  // What is packed as a whole is taken apart by its own reader.
  if (version === 3 && bytes[5] & 0x80) {
    body = body.filter((byte, at) => byte !== 0 || body[at - 1] !== 255);
  }
  const old = version === 2;
  const [idSize, headSize] = old ? [3, 6] : [4, 10];
  let at = 0;
  if (!old && bytes[5] & 0x40) {
    if (body.length < 4) return { tag: null, length };
    at = version === 3
      ? 4 + Buffer.from(body).readUInt32BE(0)
      : body[0] * 2097152 + body[1] * 16384 + body[2] * 128 + body[3];
    if (at > body.length) return { tag: null, length };
  }
  const frames: RawFrame[] = [];
  while (at < body.length && body[at] !== 0) {
    const head = Buffer.from(body.subarray(at, at + headSize));
    if (head.length < headSize) return { tag: null, length };
    const size = old
      ? head.readUIntBE(3, 3)
      : version === 3
      ? head.readUInt32BE(4)
      : head[4] * 2097152 + head[5] * 16384 + head[6] * 128 + head[7];
    const start = at + headSize;
    if (!size || start + size > body.length) return { tag: null, length };
    frames.push({
      id: head.toString('latin1', 0, idSize),
      flags: old ? 0 : head.readUInt16BE(8),
      body: body.subarray(start, at = start + size),
    });
  }
  return {
    tag: {
      version,
      frames,
      complete: body.subarray(at).every((byte) => byte === 0),
    },
    length,
  };
}

/** Where the first byte that means nothing to anybody is. What stands behind
 * the sound needs no name: a save copies and compares it like the sound. */
export async function unknownBytes(path: string): Promise<string | undefined> {
  const { front, frontDamaged, sound } = await mp3Parts(path);
  if (frontDamaged) return;
  if (front.length) {
    const { tag, length } = rawId3Tag(front);
    if (length !== front.length) return 'a second ID3v2 tag';
    if (tag && !tag.complete) return 'data in the empty space of its tag';
  }
  using file = await openLibraryFile(path);
  for (let at = sound.start; at < sound.end;) {
    const next = Math.min(sound.end, at + 64 * 1024);
    const bytes = await readRange(file, at, next);
    const first = bytes.findIndex((byte) => byte !== 0);
    if (first < 0) {
      at = next;
      continue;
    }
    const [sync, second] = await readRange(
      file,
      at + first,
      Math.min(sound.end, at + first + 2),
    );
    return sync === 0xff && (second & 0xe0) === 0xe0
      ? undefined
      : 'data in front of its sound';
  }
}

const facts = ({ id, flags, body }: RawFrame) =>
  JSON.stringify([id, flags, Buffer.from(body).toString('base64')]);

/** A tag, and the same one in two parts: every frame is in one of them. */
export function sameFrames(
  whole: Uint8Array,
  part: Uint8Array,
  single: { id: string; flags: number; data: Uint8Array }[],
): boolean {
  const [all, some] = [rawId3Tag(whole).tag, rawId3Tag(part).tag];
  return !!all?.complete && !!some?.complete &&
    isDeepStrictEqual(
      all.frames.map(facts).sort(),
      [
        ...some.frames,
        ...single.map(({ id, flags, data }) => ({ id, flags, body: data })),
      ].map(facts).sort(),
    );
}

/** Every frame of an ID3v2.2 tag is in the renamed one, in the same place and
 * with the same contents. Pictures have the longer name of their type. */
export function sameContents(old: Uint8Array, renamed: Uint8Array): boolean {
  const [before, after] = [rawId3Tag(old), rawId3Tag(renamed)];
  if (
    before.length !== old.length || after.length !== renamed.length ||
    !before.tag?.complete || !after.tag?.complete ||
    before.tag.frames.length !== after.tag.frames.length
  ) return false;
  return before.tag.frames.every(({ id, body }, at) => {
    const now = after.tag!.frames[at];
    if (id !== 'PIC') return Buffer.from(now.body).equals(body);
    const behind = body.subarray(4);
    return now.id === 'APIC' && now.body[0] === body[0] &&
      Buffer.from(now.body.subarray(now.body.indexOf(0, 1) + 1)).equals(behind);
  });
}
