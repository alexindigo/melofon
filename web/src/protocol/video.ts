import type { Song } from './types.ts';

export interface VideoAudioTrack {
  index: number;
  codec: string | null;
  language: string | null;
  title: string | null;
  channels: number | null;
}

export interface VideoCaption {
  key: string;
  name: string;
  format: 'srt' | 'vtt';
  stream: number | null;
}

export interface VideoDetails {
  audio: VideoAudioTrack[];
  subtitles: VideoAudioTrack[];
  captions: VideoCaption[];
}

export type Video = Song & { details: VideoDetails | null };

export type LinkedCaption = VideoCaption & { href: string };

export interface VideoDiscovery {
  audioTracks: VideoAudioTrack[];
  captions: LinkedCaption[];
  hls: string;
}

export type VideoEvent =
  | 'metadata'
  | 'play'
  | 'playing'
  | 'pause'
  | 'seeked'
  | 'ended'
  | 'error';

export interface VideoPort {
  nativeHls(): boolean;
  mediaSource(): boolean;
  loadNative(url: string): void;
  loadHls(
    url: string,
    position: number,
    signal: AbortSignal,
    fatal: () => void,
  ): Promise<void>;
  position(): number;
  duration(): number;
  seek(seconds: number): void;
  play(): Promise<void>;
  pause(): void;
  paused(): boolean;
  clear(): void;
  listen(callback: (event: VideoEvent) => void): () => void;
}
