import { createEffect, createSignal, Show } from 'solid-js';
import {
  nextRepeat,
  playbackArtist,
  playbackTitle,
  projectedPosition,
  type TransportCommand,
} from '../../client/players.ts';
import type { PlayerDetails } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { IconButton } from '../primitives/Button.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { ScrubberSlider } from '../primitives/ScrubberSlider.tsx';
import { VolumeSlider } from '../primitives/VolumeSlider.tsx';
import { PlayerPicker } from './PlayerPicker.tsx';

export function usePlaybackPosition(player: () => PlayerDetails | null) {
  const app = useApp();
  const [now, setNow] = createSignal(app.now());
  function tick() {
    setNow(app.now());
  }
  createEffect(() => player()?.state, (state) => {
    tick();
    if (state === 'playing') return app.every(250, tick);
  });
  return () => {
    const current = player();
    return current
      ? projectedPosition(current, now(), app.session.state.clockOffsetMs)
      : 0;
  };
}

export function PlaybackTimeline(props: {
  player: PlayerDetails | null;
  position: number;
}) {
  const app = useApp();
  return (
    <Show when={props.player?.current?.entryId} keyed>
      {(_entryId) => (
        <ScrubberSlider
          position={props.position}
          duration={props.player?.durationMs ?? 0}
          live={!!props.player?.capabilities.isLive}
          seekable={!!props.player?.capabilities.isSeekable &&
            !app.players.state.busy}
          seek={(value) => void app.players.seek(value).catch(app.reportError)}
        />
      )}
    </Show>
  );
}

export function TransportControls() {
  const app = useApp();
  const player = () => app.players.state.player;
  const blocked = () =>
    !app.players.state.hasQueueItems || app.players.state.busy;
  const active = () =>
    player()?.state === 'playing' || player()?.state === 'starting';
  function command(intent: TransportCommand): void {
    void app.players.command(intent).catch(app.reportError);
  }
  function shuffle(): void {
    void app.players.setShuffle(!player()?.isShuffleEnabled).catch(
      app.reportError,
    );
  }
  function repeat(): void {
    void app.players.setRepeat(nextRepeat(player()?.repeat ?? 'off')).catch(
      app.reportError,
    );
  }
  return (
    <div class='transport' role='group' aria-label='Transport'>
      <IconButton
        icon='shuffle'
        label='Shuffle'
        disabled={!player() || app.players.state.busy}
        aria-pressed={player()?.isShuffleEnabled ? 'true' : 'false'}
        onClick={shuffle}
      />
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
      <IconButton
        icon={player()?.repeat === 'single' ? 'repeatOne' : 'repeat'}
        label={`Repeat: ${player()?.repeat ?? 'off'}`}
        disabled={!player() || app.players.state.busy}
        aria-pressed={player() && player()!.repeat !== 'off' ? 'true' : 'false'}
        onClick={repeat}
      />
    </div>
  );
}

export function PlaybackBar(props: {
  compact: boolean;
  openCompact(opener: HTMLElement): void;
  toggleCompact(opener: HTMLElement): void;
}) {
  const app = useApp();
  const player = () => app.players.state.player;
  const position = usePlaybackPosition(player);
  const title = () => playbackTitle(player()?.current);
  const artist = () => playbackArtist(player()?.current);
  return (
    <footer class='playback-bar' aria-label='Playback'>
      <TransportControls />
      <div class='playback-track'>
        <button
          type='button'
          class='playback-title line-label'
          title={title()}
          aria-expanded={props.compact ? 'true' : 'false'}
          aria-controls={props.compact ? 'now-playing' : undefined}
          onClick={(event) => props.openCompact(event.currentTarget)}
        >
          {title()}
        </button>
        <Show when={artist()}>
          <span class='line-label' title={artist() ?? undefined}>
            {artist()}
          </span>
        </Show>
        <Show when={player()?.id} keyed>
          {(_playerId) => (
            <PlaybackTimeline player={player()} position={position()} />
          )}
        </Show>
      </div>
      <div class='playback-output'>
        <div class='master-volume'>
          <Icon name='volume' />
          <Show when={player()?.id} keyed>
            {(id) => (
              <VolumeSlider
                label='Master volume'
                value={app.players.state.volumeIntent ?? player()?.volume ?? 0}
                begin={app.players.beginVolume}
                change={app.players.previewVolume}
                commit={app.players.setVolume}
                commitUnchanged={(value) => value === 0}
                end={() => app.players.endVolume(id)}
              />
            )}
          </Show>
        </div>
        <PlayerPicker />
        <IconButton
          class='queue-toggle'
          icon='queue'
          label='Now playing and queue'
          aria-expanded={props.compact ? 'true' : 'false'}
          aria-controls={props.compact ? 'now-playing' : undefined}
          onClick={(event) => props.toggleCompact(event.currentTarget)}
        />
      </div>
    </footer>
  );
}
