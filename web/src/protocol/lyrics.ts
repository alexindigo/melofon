export interface LyricsTiming {
  startMs: number | null;
  endMs: number | null;
  text: string;
}

export interface LyricsCue extends LyricsTiming {
  startMs: number;
  byteStart: number;
  byteEnd: number;
}

export interface LyricsVocal extends LyricsTiming {
  agentId: string;
  cues: LyricsCue[];
}

export interface LyricsLine extends LyricsTiming {
  cues: LyricsCue[] | null;
  vocals: LyricsVocal[] | null;
}

export interface LyricsAgent {
  id: string;
  role: 'main' | 'voice' | 'bg' | 'group';
  name: string | null;
}

export interface LyricsVariant {
  language: string;
  isSynced: boolean;
  offsetMs: number | null;
  artist: string | null;
  title: string | null;
  kind: 'main' | 'translation' | 'pronunciation' | null;
  agents: LyricsAgent[] | null;
  lines: LyricsLine[];
}
