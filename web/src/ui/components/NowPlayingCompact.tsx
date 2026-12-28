import { createEffect, Show } from 'solid-js';
import {
  playbackArtist,
  playbackCover,
  playbackTitle,
} from '../../client/players.ts';
import { useApp } from '../context.ts';
import { IconButton } from '../primitives/Button.tsx';
import { BookmarksControl } from './BookmarksControl.tsx';
import { CurrentEpisodeMenu } from './CurrentEpisodeMenu.tsx';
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
  expand(): void;
  focusExpand: boolean;
}) {
  const { playback, bookmarksAvailable } = useApp();
  const track = () => playback().state.player?.current;
  const song = () => {
    const current = track();
    return current?.kind === 'song' ? current.song : null;
  };
  const cover = () => playbackCover(track());
  let expand!: HTMLButtonElement;
  createEffect(() => props.focusExpand, (focus) => {
    if (focus) expand.focus({ preventScroll: true });
  });
  return (
    <section
      class='now-playing-compact'
      id='now-playing'
      aria-labelledby='now-playing-title'
    >
      <CrystalEdge />
      <header class='now-playing-heading'>
        <h2 id='now-playing-title'>Now playing</h2>
        <IconButton
          ref={(element) => expand = element}
          icon='expand'
          label='Expand now playing'
          onClick={props.expand}
        />
        <IconButton
          icon='close'
          label='Close now playing'
          onClick={props.close}
        />
      </header>
      <div class='now-playing-body'>
        <div class='now-playing-track'>
          <Show when={cover()?.media.id} keyed>
            {(_id) => (
              <PlaybackArtwork
                size={128}
                media={cover()?.media}
                artwork={cover()?.artwork}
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
          <Show when={bookmarksAvailable() && song()?.id} keyed>
            {(id) => <BookmarksControl songId={id} />}
          </Show>
          <CurrentEpisodeMenu current={track()} />
        </div>
        <QueueList />
        <Show when={playback().kind === 'household'}>
          <SpeakerControls />
        </Show>
      </div>
    </section>
  );
}
