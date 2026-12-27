// Generated songs and a cleanup service whose stages a test can hold.
import { Buffer } from 'node:buffer';
import { createCleanupFiles } from '../../src/cleanup-session.ts';
import { createMedia } from '../../src/media.ts';
import type { State } from '../../src/state.ts';
import { captureLogs } from './logging.ts';
import { tagged } from './tagged.ts';

export const songChanges = {
  before: { title: [' Artist - Private title '] },
  after: { title: ['Private title'] },
};

export async function songBytes(title = songChanges.before.title[0]) {
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-song-' });
  try {
    await tagged(`${dir}/song.mp3`, {
      TIT2: title,
      TPE1: 'Private artist',
      TALB: 'Private album',
    });
    return await Deno.readFile(`${dir}/song.mp3`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

export function wavBytes() {
  const samples = Buffer.alloc(44100);
  for (let at = 0; at < samples.length; at += 2) {
    samples.writeInt16LE(Math.round(Math.sin(at / 40) * 8000), at);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + samples.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(44100, 24);
  header.writeUInt32LE(88200, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples.length, 40);
  return new Uint8Array(Buffer.concat([header, samples]));
}

/** Every name below a folder, so a leftover at any depth is seen. */
export async function namesBelow(path: string, prefix = ''): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const entry of Deno.readDir(path)) {
      names.push(prefix + entry.name);
      if (entry.isDirectory) {
        names.push(
          ...await namesBelow(
            `${path}/${entry.name}`,
            `${prefix}${entry.name}/`,
          ),
        );
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return names.sort();
}

export function cleanupState(limits: { max?: number; concurrent?: number }) {
  const declarations = new Map<string, unknown>();
  const state = {
    declare(key: string, schema: unknown) {
      declarations.set(key, schema);
    },
    getTyped(key: string) {
      const values: Record<string, number> = {
        'cleanup.maxMegabytes': limits.max ?? 1,
        'cleanup.maxConcurrent': limits.concurrent ?? 2,
        'lookups.bodyIdleSeconds': 600,
      };
      return Promise.resolve(values[key]);
    },
  } as unknown as Pick<State, 'declare' | 'getTyped'>;
  return { state, declarations };
}

type Options = Parameters<typeof createCleanupFiles>[0];

export async function cleanupFixture(
  options:
    & Partial<Omit<Options, 'state' | 'log'>>
    & { max?: number; concurrent?: number } = {},
) {
  const dir = options.dataDir ??
    await Deno.realPath(await Deno.makeTempDir({ prefix: 'cleanup-files-' }));
  const { max, concurrent, ...overrides } = options;
  const { state, declarations } = cleanupState({ max, concurrent });
  const logs = captureLogs();
  const service = await createCleanupFiles({
    media: createMedia(),
    ...overrides,
    dataDir: dir,
    state,
    log: logs.log,
  });
  const song = await songBytes();
  return {
    dir,
    service,
    declarations,
    song,
    logs,
    left: () => namesBelow(`${dir}/cleanup`),
    send(input: Partial<Parameters<typeof service.file>[0]> = {}) {
      return service.file({
        name: 'Private name.mp3',
        changes: songChanges,
        body: new Blob([song]).stream(),
        ...input,
      });
    },
    async close() {
      await service.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

/** A body that hands over some bytes and then waits, like a slow client. */
export function heldBody(bytes: Uint8Array) {
  const reached = Promise.withResolvers<void>();
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(bytes);
        return;
      }
      reached.resolve();
      return new Promise(() => {});
    },
  }, { highWaterMark: 0 });
  return { stream, reached: reached.promise };
}
