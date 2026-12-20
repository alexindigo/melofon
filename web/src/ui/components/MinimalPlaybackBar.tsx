import { createEffect, createSignal, Show } from 'solid-js';
import { durationText } from '../../client/library-display.ts';
import {
  playbackTitle,
  projectedPosition,
  type TransportCommand,
} from '../../client/players.ts';
import type { PlayerDetails } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { IconButton } from '../primitives/Button.tsx';
import { Select } from '../primitives/Select.tsx';

function PlaybackTimeline(props: { player: PlayerDetails | null }) {
  const app = useApp();
  const [now, setNow] = createSignal(app.now());
  function tick() {
    setNow(app.now());
  }
  createEffect(() => props.player?.state, (state) => {
    tick();
    if (state === 'playing') return app.every(250, tick);
  });
  const position = () =>
    props.player
      ? projectedPosition(props.player, now(), app.session.state.clockOffsetMs)
      : 0;
  const duration = () => props.player?.durationMs ?? 0;
  return (
    <Show
      when={!props.player?.capabilities.isLive}
      fallback={<span class='timeline-live'>Live</span>}
    >
      <div class='timeline'>
        <span class='tnum' aria-label='Elapsed time'>
          {durationText(position())}
        </span>
        <Show when={duration() > 0} fallback={<span class='track-lane' />}>
          <progress
            class='track-lane'
            aria-label='Track progress'
            value={position()}
            max={duration()}
          />
        </Show>
        <span class='tnum' aria-label='Track duration'>
          {durationText(duration())}
        </span>
      </div>
    </Show>
  );
}

export function MinimalPlaybackBar() {
  const app = useApp();
  const player = () => app.players.state.player;
  const current = () => player()?.current;
  const blocked = () =>
    !app.players.state.hasQueueItems || app.players.state.busy;
  const active = () =>
    player()?.state === 'playing' || player()?.state === 'starting';
  const title = () => playbackTitle(current());
  const artist = () => {
    const item = current();
    return item?.kind === 'song'
      ? item.song.artistLabel
      : item?.media.artistName;
  };
  function command(intent: TransportCommand): void {
    void app.players.command(intent).catch(app.reportError);
  }
  return (
    <footer class='playback-bar phase-one-playback' aria-label='Playback'>
      <div class='transport'>
        <Show when={player()}>
          <IconButton
            icon='prev'
            label='Previous'
            disabled={blocked()}
            onClick={() => command('previous')}
          />
          <IconButton
            class='transport-play'
            icon={active() ? 'pause' : 'play'}
            label={active() ? 'Pause' : 'Play'}
            disabled={blocked()}
            onClick={() => command(active() ? 'pause' : 'play')}
          />
          <IconButton
            icon='next'
            label='Next'
            disabled={blocked()}
            onClick={() => command('next')}
          />
        </Show>
      </div>
      <div class='playback-track'>
        <span class='playback-title' title={title()}>{title()}</span>
        <Show when={artist()}>
          <span title={artist() ?? undefined}>{artist()}</span>
        </Show>
        <PlaybackTimeline player={player()} />
      </div>
      <div class='playback-output'>
        <Show
          when={app.players.state.players.length > 1}
          fallback={
            <Show
              when={!app.players.state.error}
              fallback={
                <button
                  type='button'
                  class='secondary-action'
                  onClick={() => void app.players.refresh()}
                >
                  Retry players
                </button>
              }
            >
              <span class='player-badge line-label' title={player()?.name}>
                {player()?.name ?? 'No player'}
              </span>
            </Show>
          }
        >
          <Select
            label='Playback player'
            options={app.players.state.players.map(({ id, name }) => ({
              value: id,
              label: name,
            }))}
            value={app.players.state.selectedId ?? ''}
            onChange={app.players.select}
          />
        </Show>
      </div>
    </footer>
  );
}
