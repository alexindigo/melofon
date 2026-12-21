import type { VideoEvent, VideoPort } from '../protocol/video.ts';

export function createVideoPort(video: HTMLVideoElement): VideoPort {
  let destroy: (() => void) | undefined;

  function clear(): void {
    video.pause();
    destroy?.();
    destroy = undefined;
    video.removeAttribute('src');
    video.load();
  }

  return {
    nativeHls: () => !!video.canPlayType('application/vnd.apple.mpegurl'),
    mediaSource: () =>
      typeof MediaSource !== 'undefined' || 'ManagedMediaSource' in globalThis,
    loadNative(url) {
      video.src = url;
    },
    async loadHls(url, position, signal, fatal) {
      const { default: Hls } = await import('hls.js');
      signal.throwIfAborted();
      if (!Hls.isSupported()) {
        throw new Error('This browser cannot play HLS video.');
      }
      // Same-origin requests carry the session cookie. No blob worker is needed.
      const hls = new Hls({ enableWorker: false, startPosition: position });
      destroy = () => hls.destroy();
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) fatal();
      });
      hls.loadSource(url);
      hls.attachMedia(video);
    },
    position: () => video.currentTime,
    duration: () => video.duration,
    seek(seconds) {
      video.currentTime = seconds;
    },
    play: () => video.play(),
    pause: () => video.pause(),
    paused: () => video.paused,
    clear,
    listen(callback) {
      const listeners: [string, VideoEvent][] = [
        ['loadedmetadata', 'metadata'],
        ['play', 'play'],
        ['playing', 'playing'],
        ['pause', 'pause'],
        ['seeked', 'seeked'],
        ['ended', 'ended'],
        ['error', 'error'],
      ];
      const dispose = listeners.map(([type, name]) => {
        const listener = () => {
          if (name !== 'error' || video.error) callback(name);
        };
        video.addEventListener(type, listener);
        return () => video.removeEventListener(type, listener);
      });
      return () => dispose.forEach((remove) => remove());
    },
  };
}
