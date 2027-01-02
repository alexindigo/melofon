// Where a FLAC file has its metadata, and an ID3v2 tag that does not belong
// there but stands in front of many old ones.
import { Buffer } from 'node:buffer';
import { mp3Parts, readRange } from './mp3-parts.ts';
import { openLibraryFile } from './library-files.ts';

export interface FlacParts {
  /** An ID3v2 tag in front, or nothing. */
  front: Uint8Array;
  /** The marker and all metadata blocks. */
  metadata: Uint8Array;
  /** From the first frame to the end of the file, with whatever is there. */
  frames: { start: number; end: number };
  /** ID3v1 behind the frames, or nothing. */
  legacy: Uint8Array;
}

const LARGEST_METADATA = 256 * 1024 * 1024;

export async function flacParts(path: string): Promise<FlacParts | null> {
  const { front, sound, legacy } = await mp3Parts(path);
  using file = await openLibraryFile(path);
  const { size } = await file.stat();
  let at = sound.start;
  if (
    at + 4 > size ||
    Buffer.from(await readRange(file, at, at + 4)).toString() !== 'fLaC'
  ) return null;
  at += 4;
  for (let last = false; !last;) {
    if (at + 4 > size) throw new Error('Truncated FLAC metadata');
    const head = await readRange(file, at, at + 4);
    last = head[0] >= 128;
    at += 4 + head[1] * 65536 + head[2] * 256 + head[3];
    if (at > size || at - sound.start > LARGEST_METADATA) {
      throw new Error('Truncated FLAC metadata');
    }
  }
  return {
    front,
    metadata: await readRange(file, sound.start, at),
    frames: { start: at, end: size },
    legacy,
  };
}
