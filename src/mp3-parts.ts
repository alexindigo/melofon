// Where in an MP3 the tags are: ID3v2 in front, then the sound, then an APE tag
// and ID3v1. Only fixed places are looked at, the sound is never searched.
import { Buffer } from 'node:buffer';
import { isReadFailure } from './acquisition.ts';
import { type ApeTag, apeTagLength, parseApeTag } from './ape-tag.ts';
import { openingLibraryCall, openLibraryFile } from './library-files.ts';

export interface Mp3Parts {
  /** All ID3v2 tags in front of the sound. */
  front: Uint8Array;
  /** Of the first of them, 0 without one. */
  id3Version: number;
  /** Its size reaches beyond the file. */
  frontDamaged: boolean;
  sound: { start: number; end: number };
  ape: ApeTag | null;
  /** There is an APE tag, but its parts do not fit together. */
  apeDamaged: boolean;
  /** ID3v1, with its extension. */
  legacy: Uint8Array;
}

export async function readRange(
  file: Deno.FsFile,
  start: number,
  end: number,
): Promise<Uint8Array> {
  const bytes = new Uint8Array(end - start);
  await file.seek(start, Deno.SeekMode.Start);
  for (let at = 0; at < bytes.length;) {
    const count = await file.read(bytes.subarray(at));
    if (count === null) throw new Error('File ended while it was read');
    at += count;
  }
  return bytes;
}

const ascii = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');

async function frontEnd(file: Deno.FsFile, size: number) {
  let end = 0;
  let version = 0;
  let damaged = false;
  while (end + 10 <= size) {
    const head = await readRange(file, end, end + 10);
    if (
      ascii(head.subarray(0, 3)) !== 'ID3'
    ) break;
    version ||= head[3];
    const next = end + 10 + head[6] * 2097152 + head[7] * 16384 +
      head[8] * 128 + head[9];
    if (next > size || head.subarray(6).some((byte) => byte > 127)) {
      damaged = true;
      break;
    }
    end = next;
  }
  return { end, version, damaged };
}

export async function mp3Parts(path: string): Promise<Mp3Parts> {
  using file = await openLibraryFile(path);
  const { size } = await file.stat();
  const { end: start, version, damaged } = await frontEnd(file, size);
  const tail = await readRange(file, Math.max(start, size - 355), size);
  const hasLegacy = ascii(tail.subarray(-128, -125)) === 'TAG' &&
    tail.length >= 128;
  const extended = hasLegacy && tail.length === 355 &&
    ascii(tail.subarray(0, 4)) === 'TAG+';
  const legacy = hasLegacy ? tail.slice(extended ? 0 : -128) : new Uint8Array();
  let end = size - legacy.length;
  let ape: ApeTag | null = null;
  let apeDamaged = false;
  // Like every reader: right in front of ID3v1 or at the very end.
  if (!extended && end - start >= 32) {
    try {
      const length = apeTagLength(await readRange(file, end - 32, end));
      if (length !== null) {
        if (length > end - start) throw new Error('Damaged APE tag');
        ape = parseApeTag(await readRange(file, end - length, end));
        end -= length;
        if (
          end - start >= 32 &&
          ascii(await readRange(file, end - 32, end - 24)) === 'APETAGEX'
        ) throw new Error('Doubled APE tag');
      }
    } catch (error) {
      if (isReadFailure(error)) throw error;
      ape = null;
      apeDamaged = true;
    }
  }
  return {
    front: await readRange(file, 0, start),
    id3Version: version,
    frontDamaged: damaged,
    sound: { start, end },
    ape,
    apeDamaged,
    legacy,
  };
}

/** Write bytes and stretches of `source`, one after the other. */
export async function assemble(
  target: string,
  source: string,
  parts: (Uint8Array | { start: number; end: number })[],
): Promise<void> {
  using from = await openLibraryFile(source);
  using to = await openingLibraryCall(
    target,
    () => Deno.open(target, { write: true, truncate: true }),
  );
  const write = async (bytes: Uint8Array) => {
    for (let at = 0; at < bytes.length;) {
      at += await to.write(bytes.subarray(at));
    }
  };
  for (const part of parts) {
    if (part instanceof Uint8Array) {
      await write(part);
      continue;
    }
    for (let at = part.start; at < part.end;) {
      const next = Math.min(part.end, at + 1024 * 1024);
      await write(await readRange(from, at, next));
      at = next;
    }
  }
}
