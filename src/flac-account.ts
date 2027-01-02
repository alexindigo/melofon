// Every byte of a FLAC file, before and after a save, read without the code
// that writes. Each metadata block is either one that the save is about, or the
// same as before.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { rawId3Tag } from './mp3-account.ts';
import { openLibraryFile } from './library-files.ts';

const PADDING = 1;
const COMMENTS = 4;
const PICTURE = 6;
const INVALID = 127;

interface FlacAccount {
  /** Type and hash of all other blocks, such as cue sheets, seek points (they
   * count from the first frame) and data of applications. */
  blocks: string[];
  pictures: string[];
  vendor: string | null;
  comments: string[];
  /** Everything from the first frame to the end of the file. */
  sound: string;
  hasFront: boolean;
}
/** Why nobody can speak for all of its bytes. */
export class UnknownFlacError extends Error {
  override name = 'UnknownFlacError';
}

/** `sound` can be left out, to look at the metadata of a long file. */
export async function accountForFlac(
  path: string,
  options: { sound: boolean } = { sound: true },
): Promise<FlacAccount> {
  using file = await openLibraryFile(path);
  const { size } = await file.stat();
  let position = 0;
  async function take(length: number) {
    if (position + length > size) throw new UnknownFlacError('It is cut off');
    const bytes = Buffer.alloc(length);
    for (let at = 0; at < length;) {
      const count = await file.read(bytes.subarray(at));
      if (count === null) throw new UnknownFlacError('It is cut off');
      at += count;
    }
    position += length;
    return bytes;
  }
  const account: FlacAccount = {
    blocks: [],
    pictures: [],
    vendor: null,
    comments: [],
    sound: '',
    hasFront: false,
  };
  let marker = await take(4);
  if (marker.toString('latin1', 0, 3) === 'ID3') {
    const head = Buffer.concat([marker, await take(6)]);
    const length = head[6] * 2097152 + head[7] * 16384 + head[8] * 128 +
      head[9];
    const { tag } = rawId3Tag(Buffer.concat([head, await take(length)]));
    if (!tag?.complete) throw new UnknownFlacError('Data in its ID3 tag');
    account.hasFront = true;
    marker = await take(4);
  }
  if (marker.toString('latin1') !== 'fLaC') {
    throw new UnknownFlacError('Data in front of FLAC');
  }
  for (let last = false; !last;) {
    const head = await take(4);
    last = head[0] >= 128;
    const type = head[0] & 127;
    const body = await take(head.readUIntBE(1, 3));
    if (type === INVALID) throw new UnknownFlacError('Unknown kind of block');
    if (type === PADDING) {
      if (body.some((byte) => byte)) {
        throw new UnknownFlacError('Data in its padding');
      }
    } else if (type === COMMENTS) {
      if (account.vendor !== null) throw new UnknownFlacError('Two comments');
      Object.assign(account, readComments(body));
    } else {
      (type === PICTURE ? account.pictures : account.blocks).push(
        `${type} ${createHash('sha256').update(body).digest('hex')}`,
      );
    }
  }
  if (position < size) {
    const start = await take(Math.min(2, size - position));
    if (start[0] !== 0xff || (start[1] & 0xfc) !== 0xf8) {
      throw new UnknownFlacError('Data in front of its sound');
    }
    if (!options.sound) return account;
    const hash = createHash('sha256').update(start);
    while (position < size) {
      hash.update(await take(Math.min(1024 * 1024, size - position)));
    }
    account.sound = hash.digest('hex');
  }
  return account;
}

/** As raw bytes: a value need not be proper text to be kept. Names mean the
 * same in small letters and capitals, and their order means nothing. */
function readComments(body: Buffer) {
  let at = 0;
  const text = () => {
    if (at + 4 > body.length) throw new UnknownFlacError('Damaged comments');
    const length = body.readUInt32LE(at);
    at += 4 + length;
    if (at > body.length) throw new UnknownFlacError('Damaged comments');
    return body.toString('latin1', at - length, at);
  };
  const vendor = text();
  if (at + 4 > body.length) throw new UnknownFlacError('Damaged comments');
  const count = body.readUInt32LE(at);
  at += 4;
  const comments: string[] = [];
  for (let n = 0; n < count; n++) {
    const comment = text();
    comments.push(comment.replace(/^[^=]*/, (name) => name.toUpperCase()));
  }
  if (at !== body.length) throw new UnknownFlacError('Data behind comments');
  return { vendor, comments };
}

/** Names that say nothing, and values that are empty, do not come through. */
export const ordinaryComments = ({ comments }: FlacAccount) =>
  comments.every((comment) => /^[ -<>-}]+=./s.test(comment));

/** `changed` names the comments that the save was about. */
export function onlyFlacTagsDiffer(
  before: FlacAccount,
  after: FlacAccount,
  changed: { comment(name: string): boolean; pictures: boolean },
): boolean {
  const others = ({ comments }: FlacAccount) =>
    comments.filter((comment) => !changed.comment(comment.split('=', 1)[0]))
      .sort();
  return before.sound === after.sound &&
    before.hasFront === after.hasFront &&
    isDeepStrictEqual(before.blocks, after.blocks) &&
    (changed.pictures || isDeepStrictEqual(before.pictures, after.pictures)) &&
    (before.vendor === null || before.vendor === after.vendor) &&
    isDeepStrictEqual(others(before), others(after));
}
