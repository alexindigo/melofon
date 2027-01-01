// Every byte of a WAV file, before and after a save. A recording can be the
// only copy there is, so this reader shares nothing with the code that writes:
// what it cannot name is an error, and all that is not a tag must be the same.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { openLibraryFile } from './library-files.ts';

interface Account {
  /** Name, size and hash of all but the tags, in the order of the file. */
  kept: string[];
  /** The entries of the INFO list as they are. Null without a list. */
  info: { id: string; bytes: string }[] | null;
  hasId3: boolean;
  /** RIFF names this many bytes more than its chunks have. */
  sizeError: number;
}

export async function accountForWav(path: string): Promise<Account> {
  using file = await openLibraryFile(path);
  const { size } = await file.stat();
  let position = 0;
  /** Reading in one go from the first byte to the last leaves nothing out. */
  async function next(length: number, use: (bytes: Uint8Array) => void) {
    if (position + length > size) throw new Error('WAV ends too early');
    const buffer = new Uint8Array(Math.min(length, 1024 * 1024));
    for (let left = length; left > 0;) {
      const count = await file.read(
        buffer.subarray(0, Math.min(buffer.length, left)),
      );
      if (count === null) throw new Error('WAV ends too early');
      use(buffer.subarray(0, count));
      left -= count;
      position += count;
    }
  }
  async function take(length: number) {
    const parts: Buffer[] = [];
    await next(length, (bytes) => parts.push(Buffer.from(bytes)));
    return Buffer.concat(parts);
  }
  const account: Account = {
    kept: [],
    info: null,
    hasId3: false,
    sizeError: 0,
  };
  async function keep(name: string, length: number, start = new Uint8Array()) {
    const hash = createHash('sha256').update(start);
    await next(length, (bytes) => hash.update(bytes));
    account.kept.push(
      `${name} ${start.length + length} ${hash.digest('hex')}`,
    );
  }

  const head = await take(12);
  if (
    head.toString('latin1', 0, 4) + head.toString('latin1', 8) !== 'RIFFWAVE'
  ) {
    throw new Error('Not a WAV file');
  }
  const named = 8 + head.readUInt32LE(4);
  const end = Math.min(named, size);
  account.sizeError = named - end;
  while (position < end) {
    const left = end - position;
    const start = await take(Math.min(8, left));
    if (left < 8 || !start.readUInt32LE(0)) {
      await keep('space', end - position, start);
      break;
    }
    const id = start.toString('latin1', 0, 4);
    const length = start.readUInt32LE(4);
    if (/^id3 $/i.test(id)) {
      if (account.hasId3) throw new Error('Second ID3 tag in WAV');
      account.hasId3 = true;
      await take(length);
    } else if (id === 'LIST' && length >= 4) {
      const type = await take(4);
      if (type.toString('latin1') !== 'INFO') {
        await keep('LIST', length - 4, type);
      } else {
        if (account.info) throw new Error('Second INFO list in WAV');
        account.info = [];
        for (const last = position + length - 4; position < last;) {
          const entry = await take(8);
          const size = entry.readUInt32LE(4);
          account.info.push({
            id: entry.toString('latin1', 0, 4),
            bytes: Buffer.concat([entry, await take(size + size % 2)])
              .toString('base64'),
          });
          if (position > last) throw new Error('INFO entry leaves its list');
        }
      }
    } else await keep(id, length);
    if (length % 2 && position < end && (await take(1))[0]) {
      throw new Error('Data in a padding byte of WAV');
    }
  }
  if (position < size) await keep('behind', size - position);
  if (position !== size) throw new Error('WAV is not read to its end');
  return account;
}

/** `changed` names the INFO entries that the save was about, `hasId3` tells
 * whether there must be an ID3 tag now, and `sizeError` how wrong the size may
 * be, since an undo brings that back too. */
export function onlyTagsDiffer(
  before: Account,
  after: Account,
  changed: (id: string) => boolean,
  hasId3: boolean,
  sizeError = 0,
): boolean {
  const others = ({ info }: Account) =>
    info?.filter(({ id }) => !changed(id)) ?? null;
  return isDeepStrictEqual(before.kept, after.kept) &&
    isDeepStrictEqual(others(before), others(after)) &&
    after.hasId3 === hasId3 &&
    after.sizeError <= Math.max(before.sizeError, sizeError);
}
