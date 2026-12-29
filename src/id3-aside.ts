// Frames that TagLib would merge, reword or drop on any save, whatever the
// change is about. It gets the tag without them, and they are put back as they
// were.
import { Buffer } from 'node:buffer';
import {
  frameTextValues,
  id3TagSize,
  type StoredFrame,
  storedId3Frames,
} from './id3-text.ts';
import { customName } from './tag-structure.ts';

/** Names of ID3v2.3 that the next version replaced. TagLib converts them only
 * in a tag of their own version. */
const olderNames = new Set(
  ['EQUA', 'IPLS', 'RVAD', 'TDAT', 'TIME', 'TORY', 'TRDA', 'TSIZ', 'TYER'],
);
/** Those which it shows in the newer version alone, although it kept them in
 * neither. Compared as text, never by what it shows. */
export const onlyInNewer = ['TRDA', 'TSIZ'];
/** Those of them which it drops even there. */
const droppedNames = new Set(['EQUA', 'RVAD', ...onlyInNewer]);

const repeats = (values: string[]) => new Set(values).size < values.length;

function values({ id, data }: StoredFrame): string[] {
  const language = id === 'COMM' || id === 'USLT' ? 3 : 0;
  const described = language || id === 'TXXX';
  return frameTextValues(
    data.subarray(1 + language),
    data[0],
    described ? 2 : 1,
  );
}

/** All frames of one name stay together, since their order has a meaning. */
function wouldChange(id: string, frames: StoredFrame[], version: number) {
  if ((version === 4 ? olderNames : droppedNames).has(id)) return true;
  if (id === 'COMM' || id === 'USLT') {
    return repeats(frames.map((frame) => values(frame)[0].toUpperCase()));
  }
  if (id === 'TXXX') {
    const names = frames.map((frame) => values(frame)[0].toUpperCase());
    return repeats(names) || !names.every(customName);
  }
  if (id[0] === 'W') return frames.length > 1;
  if (id[0] !== 'T') return false;
  const texts = frames.flatMap(values);
  return frames.length > 1 || texts.includes('') ||
    // Numbers stand for names here.
    id === 'TCON' && texts.some((text) => /^\d+$|\(/.test(text)) ||
    id === 'TCMP' && !/^[01]$/.test(texts[0]);
}

export function id3TagBytes(
  version: number,
  frames: StoredFrame[],
): Uint8Array {
  const parts = frames.flatMap(({ id, flags, data }) => {
    const head = Buffer.alloc(10);
    head.write(id, 'latin1');
    if (version === 3) head.writeUInt32BE(data.length, 4);
    else head.set(syncSafe(data.length), 4);
    head[9] = flags;
    return [head, data];
  });
  const size = parts.reduce((sum, bytes) => sum + bytes.length, 0);
  return new Uint8Array(Buffer.concat([
    Buffer.from(['I', 'D', '3'].map((c) => c.charCodeAt(0))),
    Buffer.from([version, 0, 0, ...syncSafe(size)]),
    ...parts,
  ]));
}
const syncSafe = (size: number) => [21, 14, 7, 0].map((n) => size >> n & 127);

/** `selected` tells the frames that the change is about: they are not kept. */
export function setFramesAside(
  tag: Uint8Array,
  selected: (id: string) => boolean,
): { rest: Uint8Array; aside: StoredFrame[] } {
  const untouched = { rest: tag, aside: [] };
  // Several tags, and tags packed as a whole, are left to TagLib as they are.
  if (id3TagSize(tag) !== tag.length || tag[5]) return untouched;
  const frames = storedId3Frames(tag);
  if (frames.some(({ flags }) => flags)) return untouched;
  const names = new Set(
    [...Map.groupBy(frames, ({ id }) => id)].filter(([id, group]) =>
      !selected(id) && wouldChange(id, group, tag[3])
    ).map(([id]) => id),
  );
  if (!names.size) return untouched;
  return {
    rest: id3TagBytes(tag[3], frames.filter(({ id }) => !names.has(id))),
    aside: frames.filter(({ id }) => names.has(id)),
  };
}

/** The saved tag, with these frames behind its own. */
export function putFramesBack(
  tag: Uint8Array,
  aside: StoredFrame[],
): Uint8Array {
  if (!aside.length) return tag;
  return id3TagBytes(4, [...storedId3Frames(tag), ...aside]);
}

/** The tag as TagLib shows the same of it in every version. */
export function withoutHidden(tag: Uint8Array): Uint8Array {
  if (id3TagSize(tag) !== tag.length || tag[5]) return tag;
  const frames = storedId3Frames(tag);
  const shown = frames.filter(({ id }) => !onlyInNewer.includes(id));
  return shown.length === frames.length ? tag : id3TagBytes(tag[3], shown);
}
