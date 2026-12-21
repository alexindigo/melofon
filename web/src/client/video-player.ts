import type {
  VideoDiscovery,
  VideoEvent,
  VideoPort,
} from '../protocol/video.ts';
import type { ApiClient } from './api.ts';
import type { createPlaybackReporter } from './playback-reporter.ts';
import { createState, type StateFactory } from './state.ts';

export function createVideoPlayer(ports: {
  api: Pick<ApiClient, 'generation'>;
  discover(id: string, signal: AbortSignal): Promise<VideoDiscovery>;
  reporter: Pick<ReturnType<typeof createPlaybackReporter>, 'report' | 'stop'>;
  acquire(current: () => boolean): Promise<boolean>;
  release(): void;
  factory?: StateFactory;
}) {
  const empty = {
    playback: null as VideoDiscovery | null,
    busy: false,
    error: null as unknown,
    audioTrack: null as number | null,
    ready: false,
  };
  const store = (ports.factory ?? createState)(empty);
  let active: ReturnType<typeof mount> | undefined;

  function mount(id: string, media: VideoPort) {
    const generation = ports.api.generation;
    let source: AbortController | undefined;
    let discovery: AbortController | undefined;
    let native = false;
    let approved = false;
    let wantsPlay = false;
    let reported: 'playing' | 'paused' | undefined;
    let claim = 0;
    let playAttempt = 0;
    let resumeAt = 0;
    let closed = false;

    const current = () => !closed && ports.api.generation === generation;
    const position = () => store.state.ready ? media.position() : resumeAt;

    function report(state: 'playing' | 'paused', force = false) {
      if (!approved || !current() || (!force && reported === state)) return;
      reported = state;
      void ports.reporter.report(id, state, () => position() * 1000);
    }

    function suspend(keepalive = false) {
      claim++;
      wantsPlay = false;
      approved = false;
      media.pause();
      const stopped = reported
        ? ports.reporter.stop(position() * 1000, keepalive)
        : Promise.resolve();
      reported = undefined;
      ports.release();
      return stopped;
    }

    function fail(error: unknown) {
      suspend();
      source?.abort();
      source = undefined;
      store.update({ error, busy: false, ready: false });
      media.clear();
    }

    function load(useNative: boolean) {
      const playback = store.state.playback;
      if (!playback || !current()) return;
      const url = new URL(playback.hls);
      const index = store.state.audioTrack;
      if (index !== null) url.searchParams.set('audioTrack', String(index));
      source?.abort();
      const request = source = new AbortController();
      const owns = () => source === request && current();
      native = useNative;
      store.update({ busy: true, ready: false, error: null });
      media.clear();
      if (useNative) media.loadNative(url.href);
      else if (media.mediaSource()) {
        void media.loadHls(url.href, resumeAt, request.signal, () => {
          if (owns()) fail(new Error('Could not stream this video.'));
        }).catch((error) => {
          if (owns()) fail(error);
        });
      } else fail(new Error('This browser cannot play HLS video.'));
    }

    function rememberPosition() {
      if (!store.state.ready) return;
      resumeAt = media.position();
      // A replacement source has no clock yet; freeze heartbeats while loading.
      if (reported === 'playing') report('paused');
    }

    function mediaError() {
      if (native) {
        rememberPosition();
        load(false);
      } else fail(new Error('Could not stream this video.'));
    }

    function resume() {
      const playback = source;
      const requested = claim;
      const attempt = ++playAttempt;
      void media.play().catch((error) => {
        if (
          source !== playback || requested !== claim ||
          attempt !== playAttempt || !current()
        ) return;
        if (
          error instanceof DOMException && error.name === 'NotSupportedError'
        ) {
          mediaError();
          return;
        }
        suspend();
        store.update({
          error: new Error('Could not start video. Try Play again.'),
        });
      });
    }

    async function startPlaying() {
      wantsPlay = true;
      store.update({ error: null });
      if (approved) return;
      // Native controls initiate play. Pause until the tab election completes
      // so a losing tab never plays or reports alongside the incumbent.
      media.pause();
      const at = ++claim;
      const owns = () => at === claim && current();
      const held = await ports.acquire(owns);
      if (!owns()) return;
      if (!held) {
        wantsPlay = false;
        store.update({
          error: new Error('This browser is already playing in another tab.'),
        });
        return;
      }
      approved = true;
      if (store.state.ready) resume();
    }

    function mediaEvent(event: VideoEvent) {
      if (!source || !current()) return;
      if (event === 'error') return mediaError();
      if (event === 'metadata') {
        const duration = media.duration();
        if (resumeAt > 0) media.seek(Math.min(resumeAt, duration || resumeAt));
        store.update({ busy: false, ready: true });
        if (wantsPlay && approved) resume();
        return;
      }
      if (!store.state.ready) return;
      if (event === 'play' && !media.paused()) void startPlaying();
      else if (event === 'playing' && wantsPlay && !media.paused()) {
        report('playing');
      } else if (event === 'pause' && approved && media.paused()) {
        // Pause cancels a pending play promise without giving up tab ownership.
        playAttempt++;
        wantsPlay = false;
        if (reported) report('paused');
      } else if (event === 'seeked' && reported) report(reported, true);
      else if (event === 'ended') suspend();
    }

    const unlisten = media.listen(mediaEvent);

    async function discover() {
      discovery?.abort();
      const request = discovery = new AbortController();
      const owns = () => discovery === request && current();
      store.update({ busy: true, error: null });
      try {
        const playback = await ports.discover(id, request.signal);
        if (!owns()) return;
        store.update({ playback });
        load(media.nativeHls());
      } catch (error) {
        if (owns()) fail(error);
      }
    }

    function selectAudioTrack(index: number | null) {
      if (!current() || store.state.audioTrack === index) return;
      if (
        index !== null &&
        !store.state.playback?.audioTracks.some((t) => t.index === index)
      ) return;
      rememberPosition();
      store.update({ audioTrack: index });
      load(native);
    }

    void discover();
    return {
      selectAudioTrack,
      retry() {
        if (store.state.ready) return;
        if (store.state.playback) load(media.nativeHls());
        else void discover();
      },
      suspend,
      close() {
        closed = true;
        suspend();
        discovery?.abort();
        source?.abort();
        unlisten();
        media.clear();
      },
    };
  }

  function close() {
    active?.close();
    active = undefined;
    store.update(empty);
  }

  return {
    get state() {
      return store.state;
    },
    open(id: string, media: VideoPort) {
      close();
      const mounted = active = mount(id, media);
      return () => {
        if (active === mounted) close();
      };
    },
    close,
    suspend: (keepalive?: boolean) => active?.suspend(keepalive),
    retry: () => active?.retry(),
    selectAudioTrack: (index: number | null) => active?.selectAudioTrack(index),
  };
}

export type VideoPlayer = ReturnType<typeof createVideoPlayer>;
