// A song keeps its ID when its file gets another name. Whoever keeps a path for
// longer than one step opens it here.

export type SongPath = (id: string) => Promise<string | null>;

/** Settles like the question, or as soon as nobody needs the answer. */
async function unlessAborted<T>(
  question: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return await question;
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([question, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** Opens a song where it was, and only if that fails where the catalog has it
 * now. The catalog can be waiting for a slow disk, and a song that is still in
 * its place must not wait with it. */
export async function openSong<T>(
  songPath: SongPath | undefined,
  song: { id: string; path: string },
  open: (path: string) => Promise<T | null>,
  signal?: AbortSignal,
): Promise<T | null> {
  for (let { path } = song;;) {
    let failure: { error: unknown } | undefined;
    try {
      const opened = await open(path);
      if (opened !== null) return opened;
    } catch (error) {
      failure = { error };
    }
    signal?.throwIfAborted();
    const now = await unlessAborted(
      Promise.resolve(songPath?.(song.id)),
      signal,
    );
    if (!now || now === path) {
      if (failure) throw failure.error;
      return null;
    }
    path = now;
  }
}
