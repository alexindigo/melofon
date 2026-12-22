import type { ApiClient } from './api.ts';
import { createState, type StateFactory } from './state.ts';

interface Timing {
  startMs: number | null;
  endMs: number | null;
  text: string;
}

export interface LyricsCue extends Timing {
  startMs: number;
  byteStart: number;
  byteEnd: number;
}

interface LyricsVocal extends Timing {
  agentId: string;
  cues: LyricsCue[];
}

export interface LyricsLine extends Timing {
  cues: LyricsCue[] | null;
  vocals: LyricsVocal[] | null;
}

export interface LyricsVariant {
  language: string;
  isSynced: boolean;
  offsetMs: number | null;
  artist: string | null;
  title: string | null;
  kind: 'main' | 'translation' | 'pronunciation' | null;
  agents: {
    id: string;
    role: 'main' | 'voice' | 'bg' | 'group';
    name: string | null;
  }[] | null;
  lines: LyricsLine[];
}

function main(variant: LyricsVariant): boolean {
  return variant.kind === 'main' || variant.kind === null;
}

export function preferredLyrics(variants: readonly LyricsVariant[]): number {
  const synced = variants.findIndex((variant) =>
    main(variant) && variant.isSynced
  );
  if (synced >= 0) return synced;
  const plain = variants.findIndex(main);
  return plain >= 0 ? plain : variants.length ? 0 : -1;
}

export function currentCue(
  rows: readonly Timing[],
  positionMs: number,
): number {
  // Timing is not assumed sorted (several lyric formats allow overlapping lines).
  let index = -1;
  let time = -Infinity;
  for (let i = 0; i < rows.length; i++) {
    const { startMs, endMs } = rows[i];
    if (
      startMs === null || startMs > positionMs || startMs < time ||
      (endMs !== null && positionMs >= endMs)
    ) continue;
    time = startMs;
    index = i;
  }
  return index;
}

export function lyricsPosition(
  variant: LyricsVariant,
  positionMs: number,
): number {
  // A positive LRC offset advances presentation relative to the audio clock.
  return positionMs + (variant.offsetMs ?? 0);
}

export function currentLine(
  variant: LyricsVariant,
  positionMs: number,
): number {
  return variant.isSynced
    ? currentCue(variant.lines, lyricsPosition(variant, positionMs))
    : -1;
}

export function showVocalLayers(
  variant: LyricsVariant,
  line: LyricsLine,
): boolean {
  const { vocals } = line;
  if (!vocals?.length) return false;
  // The combined text can include untimed lead words absent from the layers.
  return vocals.some(({ agentId }) =>
    variant.agents?.find(({ id }) => id === agentId)?.role !== 'bg'
  ) || vocals.map(({ text }) => text).join(' ') === line.text;
}

export function lyricFragments(text: string, cues: readonly LyricsCue[]) {
  const bytes = new TextEncoder().encode(text);
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const fragments: { text: string; cue: number | null }[] = [];
  let offset = 0;
  for (const [index, cue] of cues.entries()) {
    if (offset < cue.byteStart) {
      fragments.push({
        text: decoder.decode(bytes.subarray(offset, cue.byteStart)),
        cue: null,
      });
    }
    fragments.push({ text: cue.text, cue: index });
    offset = cue.byteEnd + 1;
  }
  if (offset < bytes.length) {
    fragments.push({ text: decoder.decode(bytes.subarray(offset)), cue: null });
  }
  return fragments;
}

interface LyricsState {
  variants: LyricsVariant[];
  selected: number;
  loading: boolean;
  error: unknown;
}

const empty: LyricsState = {
  variants: [],
  selected: -1,
  loading: false,
  error: null,
};

export function createLyrics(
  ports: { api: ApiClient; factory?: StateFactory },
) {
  const { api } = ports;
  const store = (ports.factory ?? createState)(empty);
  let song: string | null = null;
  let generation = api.generation;
  let read: AbortController | undefined;

  async function refresh(): Promise<void> {
    if (!song || generation !== api.generation) return;
    read?.abort();
    const request = read = new AbortController();
    const current = () => read === request && generation === api.generation;
    store.update({ loading: true, error: null });
    try {
      const { data: { lyrics } } = await api.request<
        { lyrics: LyricsVariant[] }
      >(`/songs/${encodeURIComponent(song)}/lyrics`, {
        signal: request.signal,
      });
      if (current()) {
        store.update({ variants: lyrics, selected: preferredLyrics(lyrics) });
      }
    } catch (error) {
      if (current()) store.update({ error });
    } finally {
      if (current()) {
        read = undefined;
        store.update({ loading: false });
      }
    }
  }

  function show(id: string | null): Promise<void> | undefined {
    if (song === id && generation === api.generation) return;
    read?.abort();
    read = undefined;
    song = id;
    generation = api.generation;
    store.update(empty);
    if (id) return refresh();
  }

  function select(index: number): void {
    if (store.state.variants[index]) store.update({ selected: index });
  }

  return {
    get state() {
      return store.state;
    },
    show,
    select,
    refresh,
  };
}

export type Lyrics = ReturnType<typeof createLyrics>;
