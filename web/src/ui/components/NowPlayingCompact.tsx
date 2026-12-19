import { createEffect, Show } from 'solid-js';
import { playbackArtist, playbackTitle } from '../../client/players.ts';
import { useApp } from '../context.ts';
import { IconButton } from '../primitives/Button.tsx';
import { PlaybackArtwork } from './PlaybackArtwork.tsx';
import { QueueList } from './QueueList.tsx';
import { SpeakerControls } from './SpeakerControls.tsx';

function CrystalEdge() {
  return (
    <svg
      class='crystal-edge'
      aria-hidden='true'
      viewBox='0 0 448 720'
      preserveAspectRatio='none'
    >
      <path class='crystal-edge-face' d='M324 0H448V360L268 164Z' />
      <path class='crystal-edge-face' d='M448 360V616L0 687Z' />
      <path
        class='crystal-edge-light'
        d='M325 0l123 360M268 164l180 196M0 687l448-71'
      />
    </svg>
  );
}

export function NowPlayingCompact(props: {
  close(): void;
  resize(): void;
  expanded: boolean;
}) {
  const { players } = useApp();
  const track = () => players.state.player?.current;
  const song = () => {
    const current = track();
    return current?.kind === 'song' ? current.song : null;
  };
  let heading!: HTMLHeadingElement;
  createEffect(
    () => props.expanded,
    () => heading.focus({ preventScroll: true }),
  );
  return (
    <section
      class={['now-playing-compact', { 'is-expanded': props.expanded }]}
      id='now-playing'
      aria-labelledby='now-playing-title'
      role={props.expanded ? 'dialog' : 'region'}
      aria-modal={props.expanded ? 'true' : undefined}
    >
      <CrystalEdge />
      <header class='now-playing-heading'>
        <h2 id='now-playing-title' ref={heading} tabindex={-1}>Now playing</h2>
        <IconButton
          icon={props.expanded ? 'collapse' : 'expand'}
          label={props.expanded ? 'Collapse now playing' : 'Expand now playing'}
          onClick={props.resize}
        />
        <IconButton
          icon='close'
          label='Close now playing'
          onClick={props.close}
        />
      </header>
      <div class='now-playing-body'>
        <div class='now-playing-track'>
          <Show when={song()?.id} keyed>
            {(id) => (
              <PlaybackArtwork
                size={128}
                media={{ kind: 'song', id }}
              />
            )}
          </Show>
          <div class='now-playing-track-labels'>
            <strong class='line-label' title={playbackTitle(track())}>
              {playbackTitle(track())}
            </strong>
            <Show when={playbackArtist(track())}>
              {(artist) => (
                <span class='line-label' title={artist()}>{artist()}</span>
              )}
            </Show>
          </div>
        </div>
        <QueueList />
        <SpeakerControls />
      </div>
    </section>
  );
}
