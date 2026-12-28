import { createEffect, createSignal, Show } from 'solid-js';
import {
  playbackArtist,
  playbackCover,
  playbackTitle,
} from '../../client/players.ts';
import { useApp } from '../context.ts';
import { IconButton } from '../primitives/Button.tsx';
import {
  boundaryStops,
  wrapBoundaryTab,
} from '../primitives/focus-boundary.ts';
import { Icon } from '../primitives/Icon.tsx';
import { AppNotice } from './AppNotice.tsx';
import { BookmarksControl } from './BookmarksControl.tsx';
import { CurrentEpisodeMenu } from './CurrentEpisodeMenu.tsx';
import { MediaItemActions } from './LibraryParts.tsx';
import { LyricsView } from './LyricsView.tsx';
import { PlaybackArtwork } from './PlaybackArtwork.tsx';
import {
  PlaybackTimeline,
  TransportControls,
  usePlaybackPosition,
} from './PlaybackBar.tsx';
import { PlayerPicker } from './PlayerPicker.tsx';
import { QueueList } from './QueueList.tsx';
import { SpeakerControls } from './SpeakerControls.tsx';
import { Wordmark } from './Wordmark.tsx';

function CrystalStage() {
  return (
    <svg
      class='crystal-stage'
      aria-hidden='true'
      viewBox='0 0 1920 1200'
      preserveAspectRatio='none'
    >
      <defs>
        <linearGradient id='stage-face' x2='.82' y2='1'>
          <stop class='stage-glint' stop-opacity='.7' />
          <stop class='stage-blue' offset='.56' stop-opacity='.32' />
          <stop class='stage-glint' offset='1' stop-opacity='.36' />
        </linearGradient>
        <linearGradient id='stage-flare' x1='.1' y1='1' x2='.85'>
          <stop class='stage-glint' stop-opacity='.14' />
          <stop class='stage-blue' offset='.52' stop-opacity='.42' />
          <stop class='stage-glint' offset='1' stop-opacity='.48' />
        </linearGradient>
      </defs>
      <path fill='url(#stage-face)' d='M0 0H782L1197 971 165 1175 0 1014Z' />
      <path
        fill='url(#stage-flare)'
        d='M220 0H782L1005 478 1197 971 165 1175Z'
      />
      <path fill='url(#stage-face)' d='M782 0H1510L1005 478Z' />
      <path
        fill='url(#stage-flare)'
        d='M1510 0H1767L1920 732 1767 1200H1051Z'
      />
      <path fill='url(#stage-face)' d='M0 1014l165 161 1032-204 570 229H0Z' />
      <path
        class='stage-edges'
        d='M0 430l165 745L0 1014M143 1200l22-25 1032-204L782 0M1767 0l153 732-153 468M1510 0l-313 971-146 229M1005 478 782 0'
      />
    </svg>
  );
}

export function NowPlayingExpanded(
  props: { library(): void; collapse(): void },
) {
  const { playback, bookmarksAvailable, management } = useApp();
  const player = () => playback().state.player;
  const position = usePlaybackPosition();
  const current = () => player()?.current;
  const title = () => playbackTitle(current());
  const song = () => {
    const track = current();
    return track?.kind === 'song' ? track.song : null;
  };
  const cover = () => playbackCover(current());
  const artist = () => playbackArtist(current());
  const album = () => song()?.albumLabel ?? song()?.albumName;
  const subtitle = () => [artist(), album()].filter(Boolean).join(' · ');
  const [showLyrics, setShowLyrics] = createSignal(false);
  let heading!: HTMLHeadingElement;
  function focusHeading(): void {
    heading.focus({ preventScroll: true });
  }
  createEffect(() => true, focusHeading);

  function wrapFocus(event: KeyboardEvent & { currentTarget: HTMLElement }) {
    if (event.key !== 'Tab' || event.defaultPrevented) return;
    const [first, last] = boundaryStops(
      event.currentTarget.querySelectorAll<HTMLElement>(
        'a[href], button, input, select, textarea, [tabindex]',
      ),
    );
    wrapBoundaryTab(event, document.activeElement, first, last);
  }

  return (
    <section
      class='now-playing-expanded'
      id='now-playing'
      role='dialog'
      aria-modal='true'
      aria-labelledby='now-playing-title'
      onKeyDown={wrapFocus}
    >
      <CrystalStage />
      <header class='expanded-heading'>
        <div class='expanded-navigation'>
          <Wordmark />
          <button
            class='expanded-library'
            type='button'
            onClick={props.library}
          >
            <Icon name='back' />
            <span>Library</span>
          </button>
        </div>
        <h2 id='now-playing-title' ref={heading} tabindex={-1}>Now playing</h2>
        <div class='expanded-output'>
          <PlayerPicker />
          <IconButton
            icon='collapse'
            label='Collapse now playing'
            onClick={props.collapse}
          />
        </div>
      </header>
      <div class='expanded-body'>
        <div class='expanded-current'>
          <div class='expanded-feature'>
            <Show
              when={showLyrics()}
              fallback={
                <PlaybackArtwork
                  size={768}
                  media={cover()?.media}
                  artwork={cover()?.artwork}
                />
              }
            >
              <LyricsView songId={song()?.id ?? null} position={position()} />
            </Show>
          </div>
          <div class='expanded-track'>
            <div class='now-playing-track-labels'>
              <h3 class='line-label' title={title()}>{title()}</h3>
              <Show when={subtitle()}>
                <span
                  class='line-label'
                  title={subtitle()}
                >
                  {subtitle()}
                </span>
              </Show>
            </div>
            <div class='now-playing-track-actions'>
              <Show when={bookmarksAvailable() && song()?.id} keyed>
                {(id) => <BookmarksControl songId={id} />}
              </Show>
              <Show when={song()}>
                {(track) => (
                  <MediaItemActions
                    title={title()}
                    item={{ kind: 'song', id: track().id }}
                  />
                )}
              </Show>
              <CurrentEpisodeMenu current={current()} />
            </div>
          </div>
          <Show when={player()?.id} keyed>
            {(_id) => (
              <PlaybackTimeline player={player()} position={position()} />
            )}
          </Show>
          <div class='expanded-transport'>
            <TransportControls variant='expanded' />
            <IconButton
              class='lyrics-toggle'
              icon='lyrics'
              label='Lyrics'
              aria-pressed={showLyrics() ? 'true' : 'false'}
              aria-controls={showLyrics() ? 'expanded-lyrics' : undefined}
              disabled={!song() && !showLyrics()}
              onClick={() => setShowLyrics(!showLyrics())}
            />
          </div>
        </div>
        <div class='expanded-side'>
          <QueueList reorder />
          <Show when={playback().kind === 'household'}>
            <SpeakerControls />
          </Show>
        </div>
      </div>
      <Show when={!management()}>
        <AppNotice onDismiss={focusHeading} />
      </Show>
    </section>
  );
}
