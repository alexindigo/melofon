/** `paused` and `playing` come only from outside: a call, another app, the
 * headphones or the system did it, not a method of the port. */
export type AudioEvent = 'ended' | 'error' | 'paused' | 'playing';

export interface AudioPort {
  position(): number;
  load(url: string, positionMs: number): void;
  seek(positionMs: number): void;
  play(): Promise<void>;
  pause(): void;
  clear(): void;
  volume(value: number): void;
  prepareGain(enabled: boolean): void;
  gain(value: number): void;
  listen(listener: (event: AudioEvent) => void): () => void;
}

export interface PlaybackChannel {
  post(message: unknown): void;
  listen(listener: (message: unknown) => void): () => void;
  close(): void;
}
