// Before a change is offered: can this file take it? The writer itself answers,
// on a private copy in the data folder. Nothing is written into a library.
import { Buffer } from 'node:buffer';
import { chmod, mkdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { isCancelled } from './acquisition.ts';
import { availableBytes } from './cleanup-staging.ts';
import type { Store } from './store/index.ts';
import type { SaveAnswer, SavedFile } from './store/saves.ts';
import {
  type TagRefusal,
  TagWriteRefusedError,
  tagWriterVersion,
} from './tag-refusal.ts';
import { flacParts } from './flac-parts.ts';
import { hasPlainTags } from './tag-structure.ts';
import { isWav, wavForTrial, wavParts } from './wav-parts.ts';
import { type TagChange, tagFileProperties, writeTags } from './tags.ts';
import {
  openingLibraryCall,
  openLibraryFile,
  statLibraryFile,
} from './library-files.ts';

export const fileOf = ({ size, mtime }: Deno.FileInfo): SavedFile => ({
  size,
  mtimeMs: mtime?.getTime() ?? 0,
});

export async function savedFile(path: string): Promise<SavedFile> {
  return fileOf(await statLibraryFile(path));
}

/** What the writer said about this very file before. Undefined when it was not
 * asked, or the file or the writer is another one now. */
export async function knownAnswer(
  store: Pick<Store, 'saves'>,
  songId: string,
  change: string,
  file: SavedFile,
): Promise<TagRefusal | null | undefined> {
  return currentReason(await store.saves.answer(songId, change), file);
}

function currentReason(known: SaveAnswer | null, file: SavedFile) {
  return known?.writer === tagWriterVersion && known.size === file.size &&
      known.mtimeMs === file.mtimeMs
    ? known.reason
    : undefined;
}

export async function rememberRefusal(
  store: Pick<Store, 'saves'>,
  songId: string,
  change: string,
  file: SavedFile,
  reason: TagRefusal | null,
): Promise<void> {
  await store.saves.remember(songId, change, {
    ...file,
    writer: tagWriterVersion,
    reason,
  });
}

/** Enough audio for the writer's fingerprint of what stays the same. */
const AUDIO_PART = 64 * 1024;
const LARGEST_END = 32 * 1024 * 1024;

/** Where the tags of an MP3 end and where those behind the audio begin. A save
 * never touches what is between, so a trial needs only a piece of it. */
export function mp3TagParts(
  head: Uint8Array,
  tail: Uint8Array,
  size: number,
): { start: number; end: number } | null {
  let start = 0;
  if (Buffer.from(head.subarray(0, 3)).toString('latin1') === 'ID3') {
    if (head.length < 10 || head.subarray(6, 10).some((byte) => byte > 127)) {
      return null;
    }
    start = 10 + head[6] * 2097152 + head[7] * 16384 + head[8] * 128 + head[9];
  } else if (head[0] !== 0xff || (head[1] & 0xe0) !== 0xe0) return null;
  const end = Buffer.from(tail);
  let behind = 0;
  for (const footer of [end.subarray(-32), end.subarray(-160, -128)]) {
    if (
      footer.length === 32 &&
      footer.subarray(0, 8).toString('latin1') === 'APETAGEX'
    ) behind = footer.readUInt32LE(12) + 32 + 160;
  }
  if (behind > LARGEST_END) return null;
  const first = start + AUDIO_PART;
  const last = size - Math.max(behind, AUDIO_PART);
  return first < last ? { start: first, end: last } : null;
}

async function copyRange(
  from: Deno.FsFile,
  to: Deno.FsFile,
  start: number,
  end: number,
  signal?: AbortSignal,
) {
  await from.seek(start, Deno.SeekMode.Start);
  const buffer = new Uint8Array(256 * 1024);
  for (let at = start; at < end;) {
    signal?.throwIfAborted();
    const count = await from.read(
      buffer.subarray(0, Math.min(buffer.length, end - at)),
    );
    if (count === null) throw new Error('File changed during its trial copy');
    for (let written = 0; written < count;) {
      written += await to.write(buffer.subarray(written, count));
    }
    at += count;
  }
}

/** What a trial copy is made of: stretches of the song, or bytes. */
export type TrialPart = [start: number, end: number] | Uint8Array;
export const trialLength = (parts: TrialPart[]) =>
  parts.reduce(
    (sum, part) =>
      sum + (part instanceof Uint8Array ? part.length : part[1] - part[0]),
    0,
  );

export async function trialRanges(path: string): Promise<TrialPart[]> {
  if (await isWav(path)) {
    const parts = wavForTrial(await wavParts(path));
    if (parts) {
      return parts.map((part) =>
        part instanceof Uint8Array ? part : [part.start, part.end]
      );
    }
  }
  const flac = await flacParts(path).catch(() => null);
  if (flac) {
    const { start, end } = flac.frames;
    return start + 2 * AUDIO_PART < end
      ? [[0, start + AUDIO_PART], [end - AUDIO_PART, end]]
      : [[0, end]];
  }
  using file = await openLibraryFile(path);
  const { size } = await file.stat();
  const head = new Uint8Array(10);
  const tail = new Uint8Array(Math.min(160, size));
  const fill = async (bytes: Uint8Array) => {
    for (let at = 0; at < bytes.length;) {
      const count = await file.read(bytes.subarray(at));
      if (count === null) return;
      at += count;
    }
  };
  await fill(head);
  await file.seek(size - tail.length, Deno.SeekMode.Start);
  await fill(tail);
  const parts = mp3TagParts(head, tail, size);
  return parts ? [[0, parts.start], [parts.end, size]] : [[0, size]];
}

export async function copyForTrial(
  path: string,
  copy: string,
  ranges: TrialPart[],
  signal?: AbortSignal,
): Promise<void> {
  using from = await openLibraryFile(path);
  using to = await openingLibraryCall(
    copy,
    () => Deno.open(copy, { createNew: true, write: true, mode: 0o600 }),
  );
  for (const part of ranges) {
    if (part instanceof Uint8Array) {
      for (let at = 0; at < part.length;) {
        at += await to.write(part.subarray(at));
      }
    } else await copyRange(from, to, part[0], part[1], signal);
  }
}

export interface SaveCheckAnswer {
  /** null: it can be saved. Undefined: nobody knows, so the save decides. */
  reason: TagRefusal | null | undefined;
  /** A refusal was found, or one from before is over: lists that leave out what
   * is refused look different now. */
  news: boolean;
}
export type SaveCheck = ReturnType<typeof createSaveCheck>;

export function createSaveCheck(options: {
  store: Pick<Store, 'saves'>;
  dataDir: string;
  writeTags?: typeof writeTags;
  availableBytes?: typeof availableBytes;
}) {
  const { store } = options;
  const directory = join(resolve(options.dataDir), 'save-check');
  let ready: Promise<void> | undefined;
  let last: Promise<unknown> = Promise.resolve();

  /** The folder holds only trial copies. Whatever is in it was left by a kill. */
  async function prepare() {
    await Deno.remove(directory, { recursive: true }).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
    await mkdir(directory, { mode: 0o700 });
    await chmod(directory, 0o700);
  }

  async function trial(
    path: string,
    change: TagChange,
    signal?: AbortSignal,
  ): Promise<TagRefusal | null | undefined> {
    try {
      await (ready ??= prepare());
    } catch {
      ready = undefined;
      return;
    }
    const copy = join(directory, `${crypto.randomUUID()}${extname(path)}`);
    try {
      const ranges = await trialRanges(path);
      const length = trialLength(ranges);
      // The writer makes a second copy, with whatever is added to it.
      const added = change.picture?.bytes.length ?? 0;
      const needed = BigInt(2 * length + 2 * added + 1024 * 1024);
      if (
        await (options.availableBytes ?? availableBytes)(directory) < needed
      ) return;
      await copyForTrial(path, copy, ranges, signal);
      await (options.writeTags ?? writeTags)(copy, change, signal);
      return null;
    } catch (error) {
      signal?.throwIfAborted();
      if (isCancelled(error)) throw error;
      return error instanceof TagWriteRefusedError ? error.reason : undefined;
    } finally {
      await Deno.remove(copy).catch(() => {});
    }
  }

  async function looksPlain(path: string) {
    try {
      const values = Object.values(await tagFileProperties(path));
      return await hasPlainTags(path, values.flatMap((value) => value ?? []));
    } catch {
      return false;
    }
  }

  async function check(
    song: { id: string; path: string },
    change: TagChange,
    name: string,
    signal?: AbortSignal,
  ): Promise<SaveCheckAnswer> {
    signal?.throwIfAborted();
    const file = await savedFile(song.path);
    const before = await store.saves.answer(song.id, name);
    const known = currentReason(before, file);
    if (known !== undefined) return { reason: known, news: false };
    /** What was known is over, and there is nothing to keep instead. */
    const withoutAnswer = async (reason: null | undefined) => {
      if (before) await store.saves.forget(song.id, name);
      return { reason, news: !!before?.reason };
    };
    if (await looksPlain(song.path)) return await withoutAnswer(null);
    const reason = await trial(song.path, change, signal);
    const now = await savedFile(song.path);
    if (
      reason === undefined || now.size !== file.size ||
      now.mtimeMs !== file.mtimeMs
    ) return await withoutAnswer(undefined);
    await rememberRefusal(store, song.id, name, file, reason);
    return { reason, news: !!reason || !!before?.reason };
  }

  return {
    /** Remove what a killed server left. */
    async start() {
      await (ready ??= prepare()).catch(() => {
        ready = undefined;
      });
    },
    /** One trial at a time, whoever asks. */
    ask(
      song: { id: string; path: string },
      change: TagChange,
      name: string,
      signal?: AbortSignal,
    ): Promise<SaveCheckAnswer> {
      const answer = last.then(() => check(song, change, name, signal));
      last = answer.catch(() => {});
      return answer;
    },
  };
}
