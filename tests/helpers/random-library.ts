/** Random changes to the files of a library, the same for the same seed. The
 * tags link songs, albums and artists in every way in which one can change
 * because of another. */
import { pictured } from './pictured.ts';

/** Numbers from 0 to 1 (mulberry32). */
export function randomFrom(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ARTISTS = ['Ann', 'Bob', 'Cat'];
const ALBUMS = ['First', 'Second', 'First/CD1', 'First/CD2'];
const TRACKS = [1, 2, 3];

export async function exists(path: string): Promise<boolean> {
  return await Deno.stat(path).then(() => true, () => false);
}

export async function removeFiles(dir: string, name: RegExp): Promise<void> {
  for await (const entry of Deno.readDir(dir)) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory) await removeFiles(path, name);
    else if (name.test(entry.name)) await Deno.remove(path);
  }
}

/** Files with this extension below a folder, as far as it can be read. */
export async function filesIn(dir: string, extension: string) {
  const found: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory) found.push(...await filesIn(path, extension));
      else if (path.endsWith(extension)) found.push(path);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
  }
  return found.sort();
}

/** Puts a file or folder out of reach, or back. */
export async function toggleReach(path: string): Promise<void> {
  if (!await exists(path)) return;
  const { mode, isDirectory } = await Deno.stat(path);
  const reachable = isDirectory ? 0o755 : 0o644;
  await Deno.chmod(path, mode! & 0o400 ? 0 : reachable);
}

/** Touches nothing else: a scan would take that for changed. */
export async function bringBack(dir: string): Promise<void> {
  if (((await Deno.stat(dir)).mode! & 0o700) !== 0o700) {
    await Deno.chmod(dir, 0o755);
  }
  for await (const entry of Deno.readDir(dir)) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory) await bringBack(path);
    else if (entry.isFile && !((await Deno.stat(path)).mode! & 0o400)) {
      await Deno.chmod(path, 0o644);
    }
  }
}

/** ID3 frames for a song in this artist's folder. */
export function randomTags(
  random: () => number,
  artist: string,
  album: string,
  disc?: string,
): [string, string][] {
  const pick = <T>(values: readonly T[]) =>
    values[Math.floor(random() * values.length)];
  const some = (chance: number, ...tags: [string, string][]) =>
    random() < chance ? tags : [];
  const mbid = () => `00000000-0000-4000-8000-00000000000${pick([0, 1, 2])}`;
  const people = () => pick([...ARTISTS, 'Guest', 'Writer']);
  return [
    ['TIT2', `Title ${pick([0, 1, 2])}`],
    // Several values are several artists, and the first is the song's own.
    ['TPE1', pick([artist, artist, 'Guest', `${artist}\0${people()}`])],
    ...some(0.8, ['TPE2', pick([artist, artist, `${artist}\0${people()}`])]),
    ...some(0.9, ['TALB', pick([album, album, 'Compilation'])]),
    ...some(0.4, ['TCOM', people()]),
    ...some(0.2, ['TPE3', people()]),
    ...some(0.3, ['TXXX', `MusicBrainz Artist Id\0${mbid()}`]),
    ...some(0.2, ['TXXX', `MusicBrainz Album Artist Id\0${mbid()}`]),
    ...some(0.2, ['TSOP', `${artist}, sorted ${pick([0, 1])}`]),
    ...some(0.2, ['TSO2', `${artist}, sorted ${pick([0, 1])}`]),
    ...some(0.5, ['TCON', pick(['Rock', 'Jazz'])]),
    ...some(0.5, ['TDRC', pick(['1999', '2004'])]),
    ...some(0.2, ['USLT', 'eng\0Words in the file']),
    ...(disc ? [['TPOS', `${disc}/2`] as [string, string]] : []),
  ];
}

/** Changes below `root`, by name. Some of them may find nothing to change. */
export function fileChanges(root: string, random: () => number) {
  const pick = <T>(values: readonly T[]) =>
    values[Math.floor(random() * values.length)];
  const folder = () => `${pick(ARTISTS)}/${pick(ALBUMS)}`;
  let cut = 0;
  async function song() {
    const rel = folder();
    const [artist, album, disc] = rel.split('/');
    await Deno.mkdir(`${root}/${rel}`, { recursive: true });
    const path = `${root}/${rel}/${pick(TRACKS)}.mp3`;
    await pictured(
      path,
      random() < 0.2 ? new TextEncoder().encode(`picture ${cut}`) : undefined,
      randomTags(random, artist, album, disc?.slice(2)),
    );
    // Audio which nobody else has, so that no file is taken for a moved one.
    const { size } = await Deno.stat(path);
    await Deno.truncate(path, size - 100 * (++cut % 150 + 1));
  }
  async function toggle(rel: string, text: string) {
    const path = `${root}/${rel}`;
    if (!await exists(path.slice(0, path.lastIndexOf('/')))) return;
    if (await exists(path)) await Deno.remove(path);
    else await Deno.writeTextFile(path, text);
  }
  async function remove(rel: string) {
    const path = `${root}/${rel}`;
    if (await exists(path)) await Deno.remove(path, { recursive: true });
  }
  const changes: Record<string, () => Promise<unknown>> = {
    'write a song': song,
    'write another song': song,
    'write a third song': song,
    'remove a song': () => remove(`${folder()}/${pick(TRACKS)}.mp3`),
    'remove another song': () => remove(`${folder()}/${pick(TRACKS)}.mp3`),
    'cover on or off': () =>
      toggle(`${folder()}/cover.jpg`, `cover ${random()}`),
    'photo on or off': () =>
      toggle(`${pick(ARTISTS)}/artist.jpg`, `photo ${random()}`),
    'shared photo on or off': () =>
      toggle(`${folder()}/artist.png`, `shared ${random()}`),
    'lyrics on or off': () =>
      toggle(`${folder()}/${pick(TRACKS)}.lrc`, '[00:01.00]Words'),
    'remove a folder': () => remove(folder()),
    async 'move a folder'() {
      const [from, to] = [folder(), folder()];
      if (to.startsWith(from) || !await exists(`${root}/${from}`)) return;
      if (await exists(`${root}/${to}`)) return;
      await Deno.mkdir(`${root}/${to}/..`, { recursive: true });
      await Deno.rename(`${root}/${from}`, `${root}/${to}`);
    },
  };
  return {
    changes,
    /** A folder to scan, which need not exist. */
    folder: () => pick([pick(ARTISTS), folder(), folder()]),
  };
}
