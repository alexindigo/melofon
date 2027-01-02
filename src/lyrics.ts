// One core source/parser owner for scan, both lyrics protocols and unifying.
import { Buffer } from 'node:buffer';
import { basename, dirname, extname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { IAudioMetadata, ILyricsTag } from 'music-metadata';
import type { Store } from './store/index.ts';
import { createState, type State } from './state.ts';
import { imageHash, libraryImagesWritable } from './images.ts';
import { acquire, isCancelled, isReadFailure } from './acquisition.ts';
import { lyricsMetadata } from './lyrics-metadata.ts';
import { openSong } from './song-file.ts';
import {
  parseLyricsEntries,
  parseLyricsEntry,
} from './lookups/lyrics-values.ts';
import type { Candidate, LocalVersion } from './store/candidates.ts';
import type { SongFileFacts } from './store/catalog.ts';
import {
  libraryCall,
  listFolderNow,
  openLibraryFile,
  statLibraryFile,
} from './library-files.ts';

export interface LyricsCue {
  start: number;
  end?: number;
  text: string;
  byteStart: number;
  byteEnd: number;
}
interface LyricsText {
  start?: number;
  end?: number;
  text: string;
}
export interface LyricsVocal extends LyricsText {
  agentId: string;
  cues: LyricsCue[];
}
export interface LyricsLine extends LyricsText {
  cues?: LyricsCue[];
  /** Attributed layers have their own text/cue coordinates. The line keeps the
   * combined fallback text, and uses either simple cues or vocal layers. */
  vocals?: LyricsVocal[];
}
export interface LyricsAgent {
  id: string;
  role: 'main' | 'voice' | 'bg' | 'group';
  name?: string;
}
export interface LyricsEntry {
  language: string;
  synced: boolean;
  kind?: 'main' | 'translation' | 'pronunciation';
  agents?: LyricsAgent[];
  offset?: number;
  artist?: string;
  title?: string;
  lines: LyricsLine[];
}
export interface LyricsSource {
  origin: string;
  entry: LyricsEntry;
  managed?: boolean;
  /** Exact bytes/native facts are retained with backups, not just displayed text. */
  bytes?: string;
  native?: unknown;
}
export type Lyrics = ReturnType<typeof createLyrics>;
const timePattern = '(?:\\d{1,2}:)?\\d{1,2}:\\d{1,2}(?:\\.\\d{1,3})?';
const millis = (text: string) =>
  Math.round(
    text.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) * 1000,
  );
const utf8 = (text: string) => new TextEncoder().encode(text).length;
const backgroundTag = /^\[bg:\s*(.*)\]\s*$/;

function enhancedLine(text: string): Pick<LyricsLine, 'text' | 'cues'> | null {
  const markers = [...text.matchAll(new RegExp(`<(${timePattern})>`, 'g'))];
  if ([...text.matchAll(/<\d[^>]*(?:>|$)/g)].length !== markers.length) {
    return null;
  }
  if (!markers.length) return { text };
  let value = text.slice(0, markers[0].index);
  const cues: LyricsCue[] = [];
  let lastEnd: number | undefined;
  for (let i = 0; i < markers.length; i++) {
    const marker = markers[i];
    const word = text.slice(
      marker.index! + marker[0].length,
      markers[i + 1]?.index ?? text.length,
    );
    const start = millis(marker[1]);
    if (word === '') {
      if (i === markers.length - 1) lastEnd = start;
      continue;
    }
    const byteStart = utf8(value);
    value += word;
    cues.push({ start, text: word, byteStart, byteEnd: utf8(value) - 1 });
  }
  // Only an explicit trailing word marker supplies an end. Line timing never
  // manufactures word durations. When present, complete all ends from cues.
  if (lastEnd !== undefined && cues.length) {
    for (let i = 0; i < cues.length; i++) {
      cues[i].end = Math.max(
        cues[i].start,
        Math.min(lastEnd, cues[i + 1]?.start ?? lastEnd),
      );
    }
  }
  return { text: value, ...(cues.length ? { cues } : {}) };
}

function shiftCues(cues: LyricsCue[], shift: number): LyricsCue[] {
  return cues.map((cue) => ({
    ...cue,
    start: cue.start + shift,
    ...(cue.end !== undefined ? { end: cue.end + shift } : {}),
  }));
}

function orderedCues(cues: LyricsCue[], start = 0): boolean {
  return cues.every((cue, i) => cue.start >= (i ? cues[i - 1].start : start));
}

function appendBackground(vocal: LyricsVocal, part: LyricsVocal): void {
  const shift = utf8(vocal.text) + 1;
  vocal.text += ` ${part.text}`;
  for (const cue of part.cues) {
    vocal.cues.push({
      ...cue,
      byteStart: cue.byteStart + shift,
      byteEnd: cue.byteEnd + shift,
    });
  }
}

/** Navidrome 18205366 model/lyrics_lrc.go: timed standalone [bg:] tags
 * attach to the preceding timed row. No tags or timing are guessed. */
function addBackground(lines: LyricsLine[], background: LyricsVocal): void {
  if (!orderedCues(background.cues)) return;
  for (const line of lines) {
    const shift = line.start! - lines[0].start!;
    const start = background.cues[0].start + shift;
    if (start < 0) continue;
    const bg = {
      ...background,
      start,
      cues: shiftCues(background.cues, shift),
    };
    const priorBg = line.vocals?.at(-1);
    if (priorBg) {
      if (bg.cues[0].start < priorBg.cues.at(-1)!.start) continue;
      appendBackground(priorBg, bg);
    } else {
      line.vocals = line.cues
        ? [{ agentId: 'main', text: line.text, cues: line.cues }, bg]
        : [bg];
      delete line.cues;
    }
    line.text = line.text ? `${line.text} ${bg.text}` : bg.text;
  }
}

/** LRC ids/timing follow Navidrome model/lyrics_lrc.go; bad structured input is
 * missing rather than being displayed as literal broken markup (H6 row 3). */
export function parseLyrics(
  text: string,
  structured = false,
  language = 'xxx',
  vocalLayers = false,
): LyricsEntry | null {
  const exact = parseSerializedLyrics(text);
  if (exact) return exact;
  if (text.includes('\r\n')) {
    text = text.replaceAll('\r\n', '\n');
    const normalized = parseSerializedLyrics(text);
    if (normalized) return normalized;
  }
  text = text.replace(/^\ufeff/, '').replaceAll('\r', '\n');
  if (!text.trim() || text.includes('\0')) return null;
  const result: LyricsEntry = { language, synced: false, lines: [] };
  const timestamp = new RegExp(`^\\[(${timePattern})\\]`);
  let sawTiming = false;
  let preceding: LyricsLine[] = [];
  for (let row of text.split('\n')) {
    if (vocalLayers) {
      const bg = backgroundTag.exec(row);
      // Only intercept tags the legacy parser already recognizes as metadata.
      if (bg && !bg[1].includes(']')) {
        const part = enhancedLine(bg[1]);
        if (part?.cues?.length) {
          addBackground(preceding, {
            agentId: 'bg',
            text: part.text,
            cues: part.cues,
          });
        }
        continue;
      }
    }
    const id = /^\[(ar|ti|lang|offset):([^\]]*)\]\s*$/i.exec(row);
    if (id) {
      if (id[1].toLowerCase() === 'lang') result.language = id[2] || language;
      if (id[1].toLowerCase() === 'ar') result.artist = id[2];
      if (id[1].toLowerCase() === 'ti') result.title = id[2];
      if (id[1].toLowerCase() === 'offset') {
        if (!/^[+-]?\d+$/.test(id[2]) || !Number.isSafeInteger(Number(id[2]))) {
          return null;
        }
        result.offset = Number(id[2]);
      }
      continue;
    }
    if (/^\[[A-Za-z][^:\]]*:[^\]]*\]\s*$/.test(row)) continue;
    const starts: number[] = [];
    let match: RegExpExecArray | null;
    while ((match = timestamp.exec(row)) !== null) {
      starts.push(millis(match[1]));
      row = row.slice(match[0].length);
    }
    if (starts.length) {
      sawTiming = true;
      const line = enhancedLine(row);
      if (!line) return null;
      if (line.cues && !orderedCues(line.cues, starts[0])) return null;
      preceding = [];
      for (const start of starts) {
        const shift = start - starts[0];
        const timed = {
          start,
          text: line.text,
          ...(line.cues ? { cues: shiftCues(line.cues, shift) } : {}),
        };
        result.lines.push(timed);
        if (vocalLayers) preceding.push(timed);
      }
    } else {
      if (/^\[\d|<\d/.test(row) || (structured && row.trim())) return null;
      result.lines.push({ text: row });
    }
  }
  if (sawTiming) {
    // Unstamped blank separators are not timed lines; explicit empty [time]
    // lines remain, including their exact timestamp.
    result.lines = result.lines.filter((line) => line.start !== undefined).sort(
      (a, b) => a.start! - b.start!,
    );
    result.synced = true;
    if (result.lines.some((line) => line.vocals)) {
      result.agents = [{ id: 'main', role: 'main' }, { id: 'bg', role: 'bg' }];
    }
  } else if (structured) return null;
  return result.lines.length ? result : null;
}

function sylt(tag: ILyricsTag): LyricsEntry | null {
  if (!tag.syncText?.length) return null;
  const synced = tag.timeStampFormat === 2;
  const lines: LyricsLine[] = [];
  for (const part of tag.syncText) {
    if (
      synced &&
      (part.timestamp === undefined || !Number.isSafeInteger(part.timestamp))
    ) return null;
    if (!lines.length || part.text.startsWith('\n')) {
      lines.push({
        ...(synced ? { start: part.timestamp, cues: [] } : {}),
        text: '',
      });
    }
    const line = lines.at(-1)!;
    const text = part.text.replace(/^\n/, '');
    const byteStart = utf8(line.text);
    line.text += text;
    if (text && synced) {
      line.cues!.push({
        start: part.timestamp!,
        text,
        byteStart,
        byteEnd: utf8(line.text) - 1,
      });
    }
  }
  for (const line of lines) if (!line.cues?.length) delete line.cues;
  return {
    language: tag.language || 'xxx',
    synced,
    lines: synced ? lines.sort((a, b) => a.start! - b.start!) : lines,
  };
}

/** Native tags retain raw LRC, all languages and SYLT timestamp format 1. The
 * common lyrics projection discards enhanced markers and cannot be the owner. */
export function embeddedLyrics(
  metadata: IAudioMetadata,
  vocalLayers = false,
): LyricsSource[] {
  const sources: LyricsSource[] = [];
  const tags = Object.values(metadata.native).flat();
  for (const tag of tags) {
    if (!/^(USLT|ULT|SYLT|LYRICS|©lyr)$/i.test(tag.id)) continue;
    const value = tag.value as ILyricsTag | string;
    if (tag.id === 'SYLT' && pairedLyricsText(value as ILyricsTag, tags)) {
      continue;
    }
    const entry = typeof value === 'string'
      ? parseLyrics(value, false, 'xxx', vocalLayers)
      : tag.id === 'SYLT'
      ? sylt(value)
      : parseLyrics(
        value.text ?? '',
        false,
        value.language || 'xxx',
        vocalLayers,
      );
    if (entry && !(typeof value === 'string' && inId3Lyrics(value, tags))) {
      sources.push({ origin: 'embedded', entry, native: tag });
    }
  }
  return sources;
}

/** An APE tag repeats the words of ID3, without their language. */
function inId3Lyrics(text: string, tags: IAudioMetadata['native'][string]) {
  return tags.some(({ id, value }) =>
    (id === 'USLT' || id === 'ULT') && (value as ILyricsTag).text === text
  );
}

/** Only suppress the generated SYLT projection when its USLT actually agrees.
 * Other descriptors, word-level timing and unrelated legacy entries survive. */
function pairedLyricsText(
  tag: ILyricsTag,
  tags: IAudioMetadata['native'][string],
) {
  if (
    tag.timeStampFormat !== 2 || tag.contentType !== 1 ||
    !/^(?:melofon-v1:\d+)?$/.test(tag.descriptor ?? '')
  ) return false;
  return tags.some((other) => {
    if (!/^(USLT|ULT)$/.test(other.id)) return false;
    const value = other.value as ILyricsTag;
    if (
      (value.descriptor ?? '') !== (tag.descriptor ?? '') ||
      value.language !== tag.language
    ) return false;
    const entry = parseLyrics(value.text ?? '', false, value.language);
    return entry?.synced && isDeepStrictEqual(
      tag.syncText,
      entry.lines.map((line) => ({
        text: `\n${line.text}`,
        timestamp: line.start,
      })),
    );
  });
}

export async function lyricsHash(entry: LyricsEntry) {
  // Text identity deliberately excludes container, language spelling and timing;
  // a synced and unsynced copy of the same words is not a local text conflict.
  return await imageHash(
    new TextEncoder().encode(
      entry.lines.map((line) => line.text.normalize('NFC').trimEnd()).join('\n')
        .trim(),
    ),
  );
}

/** What a text says: the same for every timing, language label and way to break
 * its lines. Unlike `lyricsHash` it is never stored. */
export function lyricsWords(entry: LyricsEntry): string {
  return entry.lines.map((line) => line.text).join(' ').normalize('NFC')
    .replace(/\s+/g, ' ').trim();
}

/** A song's lyrics by the place that holds them, the shown one first: the song
 * itself, then the files Melofon wrote beside it, then each other file. The
 * texts of one place, such as several languages, belong together. */
export function lyricsPlaces(all: LyricsSource[]): LyricsSource[][] {
  const embedded = all.filter((source) => source.origin === 'embedded');
  const managed = all.filter((source) => source.managed);
  const others = all.filter((source) =>
    source.origin !== 'embedded' && !source.managed
  );
  return [embedded, managed, ...others.map((source) => [source])]
    .filter((place) => place.length > 0);
}

/** The places between which someone has to choose. None if the shown place says
 * everything that the others say; otherwise those which are not just a part of
 * another one. Of equal ones the last counts. */
export function differingPlaces(places: LyricsSource[][]): LyricsSource[][] {
  const words = places.map((place) =>
    new Set(place.map((source) => lyricsWords(source.entry)))
  );
  if (words.every((said) => said.isSubsetOf(words[0]))) return [];
  return places.filter((_, at) =>
    !words.some((other, index) =>
      index !== at && words[at].isSubsetOf(other) &&
      (words[at].size < other.size || index > at)
    )
  );
}

/** The texts of a stored or new proposal. */
function lyricsOf(details: Candidate['details'] | undefined): LyricsEntry[] {
  const { entry, entries } = (details?.lyrics ?? {}) as {
    entry?: LyricsEntry;
    entries?: LyricsEntry[];
  };
  return entries ?? (entry ? [entry] : []);
}

/** Whether these texts can be proposed and chosen together. */
export function fitTogether(entries: LyricsEntry[], maxBytes: number): boolean {
  return utf8(JSON.stringify({ entries })) <= maxBytes &&
    serializedBytes(entries) <= maxBytes;
}

/** What the texts take up in the song. */
export function serializedBytes(entries: LyricsEntry[]): number {
  return entries.reduce((sum, entry) => sum + utf8(serializeLyrics(entry)), 0);
}

type LyricsVersion = Pick<LocalVersion, 'imageHash' | 'details'>;

/** One place as a proposal: its text, or all of its different ones together. If
 * they are too long for one choice, each is a proposal of its own. */
export async function lyricsVersions(
  place: LyricsSource[],
  maxBytes: number,
): Promise<LyricsVersion[]> {
  const usable = place.filter(({ entry }) => {
    try {
      return !!parseLyricsEntry(entry);
    } catch {
      return false; // Nobody could choose it.
    }
  });
  // Several forms of the same words are one text, and the last of them counts.
  const texts = new Map(
    (usable.length ? usable : place.slice(-1)).map((source) => [
      lyricsWords(source.entry),
      source,
    ]),
  );
  if (texts.size > 1) {
    const entries = uniqueLyricsEntries(usable.map(({ entry }) => entry));
    if (fitTogether(entries, maxBytes)) {
      return [{
        imageHash: await lyricsCollectionHash(entries),
        details: { lyrics: { origin: place[0].origin, entries } },
      }];
    }
  }
  return await Promise.all([...texts.values()].map(async (source) => ({
    imageHash: await lyricsHash(source.entry),
    details: { lyrics: source },
  })));
}

/** Exact normalized identity is separate from the local words-only conflict key. */
export async function lyricsCollectionHash(entries: LyricsEntry[]) {
  return await imageHash(
    new TextEncoder().encode(JSON.stringify(parseLyricsEntries(entries))),
  );
}

export async function lyricsVariantHash(entry: LyricsEntry) {
  return await imageHash(
    new TextEncoder().encode(JSON.stringify(parseLyricsEntry(entry))),
  );
}

export function sameLyricsVariants(
  left: LyricsEntry[],
  right: LyricsEntry[],
): boolean {
  const facts = (entries: LyricsEntry[]) =>
    entries.map((entry) => JSON.stringify(parseLyricsEntry(entry))).sort();
  return isDeepStrictEqual(facts(left), facts(right));
}

/** Validate the complete kept proposal before applying any requested selection. */
export async function normalizeLyricsProposal(
  candidate: Pick<Candidate, 'source' | 'details' | 'imageHash'>,
  maxBytes: number,
): Promise<LyricsEntry[]> {
  const value = candidate.details.lyrics as
    | { entry?: unknown; entries?: unknown }
    | undefined;
  // Local source snapshots retain the original bytes separately from the
  // selectable text. Provider proposals still count their full envelope.
  const payload = candidate.source === 'local' && value
    ? { entry: value.entry, entries: value.entries }
    : value;
  if (!value || utf8(JSON.stringify(payload)) > maxBytes) {
    throw new Error('Candidate lyrics are missing or exceed lyrics.maxBytes');
  }
  if ('entry' in value && 'entries' in value) {
    throw new Error('Ambiguous lyrics proposal');
  }
  const entries = 'entries' in value
    ? parseLyricsEntries(value.entries)
    : [parseLyricsEntry(value.entry)];
  const hash = 'entries' in value
    ? await lyricsCollectionHash(entries)
    : await lyricsHash(entries[0]);
  if (hash !== candidate.imageHash) {
    throw new Error('Candidate lyrics hash differs');
  }
  return entries;
}

/** Accepted variants are unique; proposal hashing retains its original multiplicity. */
export function uniqueLyricsEntries(entries: LyricsEntry[]): LyricsEntry[] {
  const seen = new Set<string>();
  return parseLyricsEntries(entries).filter((entry) => {
    const identity = JSON.stringify(entry);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

export class LyricsSelectionError extends Error {
  override name = 'LyricsSelectionError';
  readonly code = 'invalid_selection';
}

export function selectLyricsEntries(
  entries: LyricsEntry[],
  indexes?: number[],
): LyricsEntry[] {
  if (indexes === undefined) return uniqueLyricsEntries(entries);
  if (
    !Array.isArray(indexes) || !indexes.length ||
    new Set(indexes).size !== indexes.length ||
    indexes.some((index) =>
      !Number.isSafeInteger(index) || index < 0 || index >= entries.length
    )
  ) throw new LyricsSelectionError('Invalid lyrics entry selection');
  const selected = new Set(indexes);
  return uniqueLyricsEntries(entries.filter((_, index) => selected.has(index)));
}

/** Read, and not usable by the user's own limit: nothing is left to find out. */
class OversizedSidecarError extends Error {
  override name = 'OversizedSidecarError';
}

const lyricsExtensions = ['elrc', 'lrc', 'txt'];

/** Whether a file of this name in the song's folder holds its lyrics. */
export function isLyricsSidecar(name: string, songPath: string): boolean {
  return (basename(name, extname(name)) ===
      basename(songPath, extname(songPath)) &&
    lyricsExtensions.includes(extname(name).slice(1).toLowerCase())) ||
    managedLyricsSidecarHash(name, songPath) !== undefined;
}

export const lyricsSidecars = async (path: string): Promise<string[]> =>
  sidecarsAmong(await listFolderNow(dirname(path)), path);

/** The lyrics of this song among the entries of its folder. */
export function sidecarsAmong(
  entries: readonly Deno.DirEntry[],
  path: string,
): string[] {
  const rank = lyricsExtensions;
  const paths: string[] = [];
  for (const entry of entries) {
    if (entry.isFile && isLyricsSidecar(entry.name, path)) {
      paths.push(`${dirname(path)}/${entry.name}`);
    }
  }
  return paths.sort((a, b) =>
    rank.indexOf(extname(a).slice(1).toLowerCase()) -
      rank.indexOf(extname(b).slice(1).toLowerCase()) || a.localeCompare(b)
  );
}

export function managedLyricsSidecarHash(
  path: string,
  mediaPath?: string,
): string | undefined {
  const name = basename(path);
  const stem = mediaPath ? basename(mediaPath, extname(mediaPath)) : undefined;
  if (stem !== undefined && !name.startsWith(`${stem}.lyrics-`)) {
    return undefined;
  }
  return (stem === undefined
    ? /\.lyrics-([a-f0-9]{64})\.(?:lrc|txt)$/.exec(name)
    : /^\.lyrics-([a-f0-9]{64})\.(?:lrc|txt)$/.exec(name.slice(stem.length)))
    ?.[1];
}

export async function lyricsSidecarPath(
  path: string,
  entry: LyricsEntry,
  multiple: boolean,
) {
  const stem = path.slice(0, -extname(path).length);
  return `${stem}${
    multiple ? `.lyrics-${await lyricsVariantHash(entry)}` : ''
  }${entry.synced ? '.lrc' : '.txt'}`;
}

function decode(bytes: Uint8Array) {
  const utf16 = bytes[0] === 255 && bytes[1] === 254
    ? 'utf-16le'
    : bytes[0] === 254 && bytes[1] === 255
    ? 'utf-16be'
    : undefined;
  return new TextDecoder(utf16 ?? 'utf-8', { fatal: true }).decode(bytes)
    .replace(/^\ufeff/, '');
}

/** A source snapshot owns its pre-read cap and parses exactly the bytes that
 * will be archived. Malformed text is still available to the backup owner. */
export async function readLyricsSidecar(
  path: string,
  limit: number,
  vocalLayers = false,
  mediaPath?: string,
) {
  const before = await libraryCall(path, () => Deno.lstat(path));
  if (!before.isFile || before.isSymlink) {
    throw new Error('Not a regular lyrics sidecar');
  }
  using file = await openLibraryFile(path);
  const stat = await file.stat();
  if (stat.ino !== before.ino || stat.dev !== before.dev) {
    throw new Error('Lyrics changed before read');
  }
  if (stat.size > limit) {
    throw new OversizedSidecarError('Sidecar exceeds lyrics.maxBytes');
  }
  const bytes = new Uint8Array(stat.size);
  let at = 0;
  while (at < bytes.length) {
    const n = await file.read(bytes.subarray(at));
    if (n === null) throw new Error('Truncated lyrics');
    at += n;
  }
  const after = await file.stat();
  if (
    after.size !== stat.size ||
    after.mtime?.getTime() !== stat.mtime?.getTime() ||
    after.ino !== stat.ino || after.dev !== stat.dev
  ) throw new Error('Lyrics changed during read');
  let entry: LyricsEntry | null = null;
  try {
    entry = parseLyrics(
      decode(bytes),
      !/\.txt$/i.test(path),
      'xxx',
      vocalLayers,
    );
    const hash = mediaPath
      ? managedLyricsSidecarHash(path, mediaPath)
      : undefined;
    if (hash && entry && await lyricsVariantHash(entry) !== hash) entry = null;
  } catch {
    // Preserve raw invalid bytes, including malformed managed content.
    entry = null;
  }
  return { bytes, entry, stat };
}

/** Human-readable fallback, also checked against the exact metadata header. */
function serializeLyricsFallback(entry: LyricsEntry): string {
  const stamp = (time: number) =>
    `${Math.floor(time / 60000).toString().padStart(2, '0')}:${
      (time % 60000 / 1000).toFixed(3).padStart(6, '0')
    }`;
  const ids = [
    entry.language !== 'xxx' ? `[lang:${entry.language}]` : '',
    entry.offset !== undefined ? `[offset:${entry.offset}]` : '',
    entry.artist !== undefined ? `[ar:${entry.artist}]` : '',
    entry.title !== undefined ? `[ti:${entry.title}]` : '',
  ].filter(Boolean);
  return [
    ...ids,
    ...entry.lines.map((line) => {
      if (!entry.synced) return line.text;
      const bytes = Buffer.from(line.text);
      let value = '';
      let at = 0;
      for (const cue of line.cues ?? []) {
        value += bytes.subarray(at, cue.byteStart).toString() +
          `<${stamp(cue.start)}>` +
          bytes.subarray(cue.byteStart, cue.byteEnd + 1).toString();
        at = cue.byteEnd + 1;
      }
      value += bytes.subarray(at).toString();
      const end = line.cues?.at(-1)?.end;
      if (end !== undefined) value += `<${stamp(end)}>`;
      return `[${stamp(line.start!)}]${value}`;
    }),
  ].join('\n');
}

/** Trust rich metadata only when it is canonical and describes the visible text. */
export function parseSerializedLyrics(text: string): LyricsEntry | null {
  const match = /^\[melofon-v1:([A-Za-z0-9_-]+)\]\n([\s\S]*)$/.exec(text);
  if (!match) return null;
  try {
    const json = Buffer.from(match[1], 'base64url').toString('utf8');
    const entry = parseLyricsEntry(JSON.parse(json));
    if (
      Buffer.from(JSON.stringify(entry)).toString('base64url') !== match[1] ||
      serializeLyricsFallback(entry) !== match[2]
    ) return null;
    return entry;
  } catch {
    return null;
  }
}

/** Ordinary LRC stays ordinary; otherwise retain every admitted domain fact. */
export function serializeLyrics(raw: LyricsEntry): string {
  const entry = parseLyricsEntry(raw);
  const fallback = serializeLyricsFallback(entry);
  if (isDeepStrictEqual(parseLyrics(fallback), entry)) return fallback;
  const metadata = Buffer.from(JSON.stringify(entry)).toString('base64url');
  return `[melofon-v1:${metadata}]\n${fallback}`;
}

/** USLT retains exact timing even when it exceeds SYLT's uint32 milliseconds. */
export function lyricsTagValue(entry: LyricsEntry) {
  return {
    text: serializeLyrics(entry),
    lang: entry.language,
    ...(entry.synced && entry.lines.every((line) => line.start! <= 0xffffffff)
      ? {
        synced: entry.lines.map((line) => ({
          timeMs: line.start!,
          text: `\n${line.text}`,
        })),
      }
      : {}),
  };
}

/** Whether lyrics which a scan has seen can be among what could not be read. A
 * drive which is away is no reason to look for all of its lyrics elsewhere. */
export function mayStillHaveLyrics(
  { path, hasLyrics, hasEmbeddedLyrics }: Pick<
    SongFileFacts,
    'path' | 'hasLyrics' | 'hasEmbeddedLyrics'
  >,
  unread: readonly string[],
): boolean {
  return hasLyrics &&
    unread.some((other) => other !== path || hasEmbeddedLyrics);
}

/** Whether a file is still the one which was scanned. */
export async function unchangedFile(
  { path, size, mtimeMs }: Pick<SongFileFacts, 'path' | 'size' | 'mtimeMs'>,
): Promise<boolean> {
  const stat = await statLibraryFile(path).catch(() => null);
  return size !== null && mtimeMs !== null && stat?.size === size &&
    stat.mtime?.getTime() === mtimeMs;
}

export function createLyrics(
  store: Store,
  state: Pick<State, 'declare' | 'getTyped'> = createState(store),
) {
  state.declare('lyrics.maxBytes', {
    type: 'integer',
    minimum: 1,
    default: 1048576,
  });
  state.declare('lyrics.legacyCandidates', {
    type: 'integer',
    minimum: 1,
    maximum: 10,
    default: 10,
  });
  const maxBytes = async () => Number(await state.getTyped('lyrics.maxBytes'));
  const sources = async (
    path: string,
    cachedEmbedded?: LyricsSource[],
    vocalLayers = false,
    maximum?: number,
    /** Told about every file that may hold lyrics but could not be read, so
     * that a scan doesn't take it for a song without them. */
    unreadable: (path: string, error: unknown) => void = () => {},
  ): Promise<LyricsSource[]> => {
    const limit = maximum ?? await maxBytes();
    let embedded: LyricsSource[] = cachedEmbedded ?? [];
    try {
      if (cachedEmbedded === undefined) {
        embedded = embeddedLyrics(
          await lyricsMetadata(path, limit),
          vocalLayers,
        );
      }
    } catch (error) { // Unreadable/oversized tag is missing.
      if (isReadFailure(error) || isCancelled(error)) unreadable(path, error);
    }
    const sides: LyricsSource[] = [];
    const sidecars = await lyricsSidecars(path).catch((error) => {
      unreadable(dirname(path), error);
      return [];
    });
    for (const sidecar of sidecars) {
      try {
        const { bytes, entry } = await readLyricsSidecar(
          sidecar,
          limit,
          vocalLayers,
          path,
        );
        if (entry) {
          sides.push({
            origin: sidecar,
            entry,
            managed: managedLyricsSidecarHash(sidecar, path) !== undefined,
            bytes: Buffer.from(bytes).toString('base64'),
          });
        }
      } catch (error) {
        /* Malformed, missing or unreadable: the next source can win. */
        if (
          !(error instanceof OversizedSidecarError ||
            error instanceof Deno.errors.NotFound)
        ) unreadable(sidecar, error);
      }
    }
    return [...embedded, ...sides];
  };
  const shown = (all: LyricsSource[]) =>
    (lyricsPlaces(all)[0] ?? []).map((source) => source.entry);
  const selected = async (
    id: string,
    path: string,
    vocalLayers = false,
  ): Promise<LyricsEntry[]> => {
    const local = shown(await sources(path, undefined, vocalLayers));
    if (local.length) return local;
    const candidate = await store.candidates.strongestOpen(
      'song',
      id,
      'lyrics',
    );
    return await proposed(candidate, await maxBytes());
  };
  /** Online proposals own a complete entry set, unlike local conflict backups.
   * Reuse admission validation and the live reader budget for kept values too. */
  const proposed = async (
    candidate: Candidate | null | undefined,
    limit: number,
  ): Promise<LyricsEntry[]> => {
    if (!candidate) return [];
    try {
      return await normalizeLyricsProposal(candidate, limit);
    } catch {
      return []; // A legacy/unusable proposal cannot become display data.
    }
  };
  return {
    maxBytes,
    sources,
    shown,
    async bySongId(id: string, vocalLayers = false): Promise<LyricsEntry[]> {
      const path = await store.catalog.songPath(id);
      if (path === null) return [];
      // None beside a file which has just moved does not mean that it has none.
      return await openSong(store.catalog, { id, path }, async (path) => {
        const found = await selected(id, path, vocalLayers);
        return found.length ? found : null;
      }) ?? [];
    },
    /** Which of these songs `bySongId` has nothing for. Right after a scan its
     * word is enough for songs with lyrics, and of the others only those files
     * are read which changed since. */
    async missing(
      ids: readonly string[],
      afterScan = false,
    ): Promise<{ missing: Set<string>; unrecorded: string[] }> {
      const missing = new Set<string>();
      /** Songs with lyrics which the last scan did not see. */
      const unrecorded: string[] = [];
      if (!ids.length) return { missing, unrecorded };
      const limit = await maxBytes();
      const without = [];
      for (const file of await store.catalog.songFileFacts({ songs: ids })) {
        if (file.hasLyrics && afterScan) continue;
        const embedded = afterScan && file.scanned && await unchangedFile(file)
          ? []
          : undefined;
        const unread: string[] = [];
        const found = await sources(
          file.path,
          embedded,
          false,
          limit,
          (path) => unread.push(path),
        );
        if (found.length) {
          if (!file.hasLyrics) unrecorded.push(file.id);
        } else if (!mayStillHaveLyrics(file, unread)) without.push(file.id);
      }
      const open = await store.candidates.strongestOpenLyrics(without);
      for (const id of without) {
        if (!(await proposed(open.get(id), limit)).length) missing.add(id);
      }
      return { missing, unrecorded };
    },
    async legacy(query: { artist?: string; title?: string }) {
      const limit = Number(await state.getTyped('lyrics.legacyCandidates'));
      for (const song of await store.catalog.songsForLyrics(query, limit)) {
        const entry = (await selected(song.id, song.path)).find((entry) =>
          entry.kind === undefined || entry.kind === 'main'
        );
        if (entry) {
          return {
            artist: query.artist ?? null,
            title: query.title ?? null,
            text: entry.lines.map((line) => line.text).join('\n'),
          };
        }
      }
      return null;
    },
    /** The versions between which someone has to choose, if there are several. */
    async localVersions(
      songId: string,
      library: { id: string; path: string },
      all: LyricsSource[],
    ): Promise<LocalVersion[]> {
      const places = differingPlaces(lyricsPlaces(all));
      if (
        !places.length ||
        !await acquire(library.path, () => libraryImagesWritable(library))
      ) return [];
      const limit = await maxBytes();
      const versions = await Promise.all(
        places.map(async (place) =>
          (await lyricsVersions(place, limit)).map((version) => ({
            ...version,
            imageExt: 'lyrics',
            libraryId: library.id,
            origin: place[0].origin === 'embedded'
              ? songId
              : place[0].origin.slice(library.path.length + 1),
          }))
        ),
      );
      return versions.flat();
    },
    /** What someone chose or dismissed for a song is no suggestion any more, nor
     * is a part of it, wherever and in whatever order it is found. */
    async withoutDecided<T extends { id: string; versions: LocalVersion[] }>(
      songs: T[],
    ): Promise<T[]> {
      const decided = await store.candidates.decidedLyrics(
        songs.filter(({ versions }) => versions.length).map(({ id }) => id),
      );
      return songs.map((song) => {
        const words = new Set(
          decided.get(song.id)?.flatMap(({ details }) => lyricsOf(details))
            .map(lyricsWords),
        );
        return {
          ...song,
          versions: song.versions.filter(({ details }) =>
            !lyricsOf(details).every((entry) => words.has(lyricsWords(entry)))
          ),
        };
      });
    },
  };
}
