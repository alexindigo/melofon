import type { AudioPort } from '../protocol/local-playback.ts';

export function createAudio(
  document: Document,
): AudioPort & { supports(mime: string): boolean } {
  let element: HTMLAudioElement;
  let graph: {
    context: AudioContext;
    gain: GainNode;
    source: MediaElementAudioSourceNode;
  } | undefined;
  let listener: Parameters<AudioPort['listen']>[0] | undefined;
  let volume = 1;
  let multiplier = 1;
  let requestedPosition = 0;
  // Who paused or played the element? Its events don't say, and come later.
  let askedToPlay = false;
  let wantsGraph = false;
  let opening: AudioContext | undefined;

  function makeElement(): HTMLAudioElement {
    const audio = document.createElement('audio');
    audio.preload = 'none';
    audio.volume = volume;
    audio.hidden = true;
    audio.addEventListener('ended', () => {
      if (audio === element && audio.ended) listener?.('ended');
    });
    audio.addEventListener('error', () => {
      if (audio === element && audio.error) listener?.('error');
    });
    audio.addEventListener('pause', () => {
      // An element also pauses at its end, just before `ended`.
      if (audio === element && audio.paused && !audio.ended) pausedOutside();
    });
    audio.addEventListener('playing', () => {
      if (audio !== element || audio.paused || askedToPlay) return;
      askedToPlay = true;
      listener?.('playing');
    });
    document.body.append(audio);
    return audio;
  }
  element = makeElement();

  function pausedOutside() {
    if (!askedToPlay) return;
    askedToPlay = false;
    listener?.('paused');
  }
  function play() {
    askedToPlay = true;
    return element.play();
  }
  function pause() {
    askedToPlay = false;
    element.pause();
  }

  function applyGain() {
    element.volume = graph ? volume : volume * Math.min(1, multiplier);
    if (graph) graph.gain.gain.value = multiplier;
  }

  function ungained() {
    if (!graph) {
      applyGain();
      return;
    }
    const previous = element;
    const url = previous.getAttribute('src');
    const position = previous.readyState
      ? previous.currentTime * 1000
      : requestedPosition;
    previous.pause();
    previous.removeAttribute('src');
    previous.load();
    previous.remove();
    graph.source.disconnect();
    graph.gain.disconnect();
    void graph.context.close().catch(() => {});
    graph = undefined;
    element = makeElement();
    if (url) load(url, position);
    applyGain();
  }

  function prepareGain(enabled: boolean) {
    wantsGraph = enabled;
    if (!enabled) {
      if (opening) {
        void opening.close().catch(() => {});
        opening = undefined;
      }
      multiplier = 1;
      ungained();
      return;
    }
    // Initiate resume from the play gesture, before network/election awaits.
    // Don't attach the element to a context unless it is actually running.
    if (opening || graph?.context.state === 'running') return;
    if (graph) ungained();
    let context: AudioContext;
    try {
      context = new AudioContext();
    } catch {
      return;
    }
    opening = context;
    void context.resume().then(() => {
      if (!wantsGraph || graph || context.state !== 'running') {
        return context.close();
      }
      const gain = context.createGain();
      gain.connect(context.destination);
      const source = context.createMediaElementSource(element);
      source.connect(gain);
      graph = { context, gain, source };
      applyGain();
      context.onstatechange = () => {
        if (graph?.context !== context || context.state === 'running') return;
        const playing = !element.paused;
        ungained();
        if (playing) {
          void play().catch(() => {
            // Without a media error, the browser only doesn't let it play now.
            if (element.error) listener?.('error');
            else if (element.paused) pausedOutside();
          });
        } else pausedOutside(); // The replaced element can't tell it anymore.
      };
    }).catch(() => context.close().catch(() => {})).finally(() => {
      if (opening === context) opening = undefined;
    });
  }

  function load(url: string, positionMs: number) {
    element.src = url;
    element.load();
    seek(positionMs);
  }

  function seek(positionMs: number) {
    requestedPosition = positionMs;
    element.currentTime = positionMs / 1000;
  }

  return {
    supports: (mime) => element.canPlayType(mime) !== '',
    position: () =>
      element.readyState ? element.currentTime * 1000 : requestedPosition,
    load,
    seek,
    play,
    pause,
    clear() {
      requestedPosition = 0;
      pause();
      element.removeAttribute('src');
      element.load();
    },
    volume(value) {
      volume = value / 100;
      applyGain();
    },
    prepareGain,
    gain(value) {
      multiplier = value;
      applyGain();
    },
    listen(callback) {
      listener = callback;
      return () => {
        if (listener === callback) listener = undefined;
      };
    },
  };
}
