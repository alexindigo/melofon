import type {
  Artwork,
  PlaybackMedia,
  PlayerDetails,
  QueueItem,
  QueuePage,
} from './types.ts';

export type TransportCommand = 'play' | 'pause' | 'previous' | 'next';

export type MediaReference =
  | {
    kind: 'song' | 'album' | 'artist' | 'playlist' | 'station' | 'episode';
    id: string;
  }
  | { kind: 'folder'; libraryId: string; path: string }
  | { kind: 'url'; url: string };

export interface EnqueueOptions {
  where?: 'end' | 'next' | 'mix' | { position: number } | {
    afterEntry: string;
  };
  clear?: boolean;
  startPlaying?: boolean;
}

export type Enqueue = (
  references: readonly MediaReference[],
  options: EnqueueOptions,
  signal?: AbortSignal,
) => Promise<void>;

export type PlaybackDetails =
  & Pick<
    PlayerDetails,
    | 'id'
    | 'volume'
    | 'state'
    | 'repeat'
    | 'isShuffleEnabled'
    | 'shuffleMethod'
    | 'positionMs'
    | 'positionAtMs'
    | 'durationMs'
    | 'capabilities'
  >
  & {
    current: (PlaybackMedia & { entryId: string; playbackRate: number }) | null;
  };

type QueueWrite = Promise<'applied' | 'conflict' | undefined>;

export interface PlaybackQueue {
  readonly state: {
    page: QueuePage | null;
    loading: boolean;
    writing: boolean;
    dragging: string | null;
    error: unknown;
    conflicted: boolean;
  };
  show(id: string | null): Promise<void> | undefined;
  refresh(): Promise<void>;
  more(): Promise<void>;
  /** For next intent, position is the fallback for queues without relative moves. */
  move(
    entryId: string,
    position: number,
    intent?: 'next',
  ): QueueWrite | undefined;
  remove(entryId: string): QueueWrite;
  beginDrag(entryId: string): boolean;
  cancelDrag(): void;
  drop(targetEntryId: string): QueueWrite | undefined;
  artwork(reference: QueueItem['reference'], signal?: AbortSignal): Promise<
    Artwork | null
  >;
}

export interface PlaybackTarget {
  readonly kind: 'household' | 'local';
  readonly state: {
    selectedId: string | null;
    player: PlaybackDetails | null;
    hasQueueItems: boolean;
    busy: boolean;
    volumeIntent: number | null;
  };
  readonly queue: PlaybackQueue;
  position(nowMs: number): number;
  command(command: TransportCommand): Promise<void>;
  seek(positionMs: number): Promise<void>;
  setShuffle(enabled: boolean): Promise<void>;
  setRepeat(repeat: PlaybackDetails['repeat']): Promise<void>;
  beginVolume(): void;
  previewVolume(volume: number): void;
  setVolume(volume: number): void;
  commitUnchangedVolume?(volume: number): boolean;
  endVolume(id: string): void;
  captureQueueTarget(): Enqueue | null;
  captureQueueSongs(): ((signal: AbortSignal) => Promise<string[]>) | null;
}
