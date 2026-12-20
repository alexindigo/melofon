import type { PlaybackChannel } from '../protocol/local-playback.ts';

export function openPlaybackChannel(account: string): PlaybackChannel {
  const channel = new BroadcastChannel(`melofon:playback:${account}`);
  return {
    post: (message) => channel.postMessage(message),
    listen(listener) {
      function receive(event: MessageEvent) {
        listener(event.data);
      }
      channel.addEventListener('message', receive);
      return () => channel.removeEventListener('message', receive);
    },
    close: () => channel.close(),
  };
}
