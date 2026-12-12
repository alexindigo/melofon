import type {
  LyricsCue,
  LyricsEntry,
  LyricsLine,
  LyricsText,
  LyricsVocal,
} from './types.ts';

function lyricsTiming({ start, end }: Pick<LyricsText, 'start' | 'end'>) {
  return { startMs: start, endMs: end };
}

function cuePayload({ start, end, ...cue }: LyricsCue) {
  return { ...cue, startMs: start, endMs: end };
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
    cues: cues?.map(cuePayload),
    vocals: vocals?.map(vocalPayload),
  };
}

export function lyricsPayload(
  { offset, lines, synced, ...lyrics }: LyricsEntry,
) {
  return {
    ...lyrics,
    isSynced: synced,
    offsetMs: offset,
    lines: lines.map(linePayload),
  };
}
