import { createEffect, Show } from 'solid-js';
import { playbackArtist, playbackTitle } from '../../client/players.ts';
import { useApp } from '../context.ts';
import { Icon } from '../primitives/Icon.tsx';

export function NowPlayingCompact(props: { close(): void }) {
  const { players } = useApp();
  const track = () => players.state.player?.current;
  let closeButton!: HTMLButtonElement;
  createEffect(() => true, () => closeButton.focus());
  return (
    <section
      class='compact-preview'
      id='now-playing'
      aria-labelledby='now-playing-title'
    >
      <header>
        <h2 id='now-playing-title'>Now playing</h2>
        <button
          ref={closeButton}
          class='icon-button'
          type='button'
          aria-label='Close now playing'
          onClick={props.close}
        >
          <Icon name='close' />
        </button>
      </header>
      <p class='line-label'>{playbackTitle(track())}</p>
      <Show when={playbackArtist(track())}>
        {(artist) => <p class='line-label'>{artist()}</p>}
      </Show>
    </section>
  );
}
