// A stop while the kernel works on a write to a file of a library and doesn't
// come back: the file is a full pipe which nobody reads. In a process of its
// own, since a write on the main thread would stop that altogether.
import fs from 'node:fs/promises';
import { writeCandidateImage } from '../../src/images.ts';
import {
  isLibraryStopped,
  setLibraries,
  stopLibraryCalls,
} from '../../src/library-files.ts';
import { createLibraryUpload } from '../../src/library-upload.ts';
import type { ScanService } from '../../src/scan.ts';
import type { State } from '../../src/state.ts';
import { librariesAt } from '../helpers/library-files.ts';
import { captureLogs } from '../helpers/logging.ts';

const [root, what] = Deno.args;
const music = `${root}/music`, pipe = `${root}/pipe`;
await Deno.mkdir(music);
await new Deno.Command('mkfifo', { args: [pipe] }).output();
const { open } = Deno, openNode = fs.open;
// Keeps the pipe open. How much fits into it differs, so it is filled until it
// takes no more.
using _reader = await open(pipe, { read: true, write: true });
await new Deno.Command('dd', {
  args: ['if=/dev/zero', `of=${pipe}`, 'bs=4096', 'oflag=nonblock'],
  stderr: 'null',
}).output();

const writing = Promise.withResolvers<void>();
/** Tells when the kernel has the write, if anybody can still be told. */
function telling<T extends object>(file: T): T {
  for (const name of ['write', 'writeFile'] as const) {
    const own = (file as Record<string, unknown>)[name];
    if (typeof own !== 'function') continue;
    Object.assign(file, {
      [name](...args: unknown[]) {
        const answer = own.apply(file, args);
        setTimeout(writing.resolve, 50);
        return answer;
      },
    });
  }
  return file;
}
const isNew = (path: unknown) => /\.part$|\/\.write-/.test(String(path));
Deno.open = async (path, options) => {
  const file = await open(path, options);
  if (!isNew(path)) return file;
  file.close();
  return telling(await open(pipe, { write: true }));
};
fs.open = async (path, ...rest) => {
  const file = await openNode(path, ...rest);
  if (!isNew(path)) return file;
  await file.close();
  return telling(await openNode(pipe, 'w'));
};

setLibraries(librariesAt(music));
const bytes = new Uint8Array(200_000);
const uploads = await createLibraryUpload({
  libraries: {
    listForWriting: () =>
      Promise.resolve([
        { id: 'music', name: 'Music', path: music, available: true },
      ]),
  },
  state: {
    declare() {},
    getTyped: () => Promise.resolve(600),
  } as unknown as Pick<State, 'declare' | 'getTyped'>,
  media: { probe: () => Promise.resolve({ hasAudio: true }) },
  scan: { request: () => Promise.resolve() } as unknown as Pick<
    ScanService,
    'request'
  >,
  log: captureLogs().log,
});
const work = what === 'upload'
  ? uploads.put({
    libraryId: 'music',
    path: 'song.mp3',
    body: new Blob([bytes]).stream(),
  })
  : writeCandidateImage({ path: music }, bytes, 'png');
const ended = work.then(() => 'stored', () => 'ended');
await writing.promise;
uploads.cancel();
stopLibraryCalls();
await uploads.close();
console.log(`${await ended}, stopped: ${isLibraryStopped()}`);
Deno.exit(0);
