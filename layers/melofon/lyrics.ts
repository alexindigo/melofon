import type {
  LyricsCue,
  LyricsEntry,
  LyricsLine,
  LyricsText,
  LyricsVocal,
} from './types.ts';

function lyricsTiming({ start, end }: Pick<LyricsText, 'start' | 'end'>) {
  return { startMs: start ?? null, endMs: end ?? null };
}

function cuePayload({ start, end, ...cue }: LyricsCue) {
  return { ...cue, startMs: start, endMs: end ?? null };
}

function vocalPayload({ start, end, cues, ...vocal }: LyricsVocal) {
  return {
    ...vocal,
    ...lyricsTiming({ start, end }),
    cues: cues.map(cuePayload),
  };
}

function linePayload({ start, end, cues, vocals, ...line }: LyricsLine) {
  return {
    ...line,
    ...lyricsTiming({ start, end }),
    cues: cues?.map(cuePayload) ?? null,
    vocals: vocals?.map(vocalPayload) ?? null,
  };
}

export function lyricsPayload(
  { offset, lines, synced, language, artist, title, kind, agents }: LyricsEntry,
) {
  return {
    language,
    isSynced: synced,
    offsetMs: offset ?? null,
    artist: artist ?? null,
    title: title ?? null,
    kind: kind ?? null,
    agents:
      agents?.map(({ id, role, name }) => ({ id, role, name: name ?? null })) ??
        null,
    lines: lines.map(linePayload),
  };
}
