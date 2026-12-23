import { createEffect, createSignal, Show } from 'solid-js';
import {
  nextRepeat,
  playbackArtist,
  playbackTitle,
} from '../../client/players.ts';
import type {
  PlaybackDetails,
  TransportCommand,
} from '../../protocol/playback.ts';
import { useApp } from '../context.ts';
import { IconButton } from '../primitives/Button.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { ScrubberSlider } from '../primitives/ScrubberSlider.tsx';
import { VolumeSlider } from '../primitives/VolumeSlider.tsx';
import { PlayerPicker } from './PlayerPicker.tsx';

export function usePlaybackPosition() {
  const app = useApp();
  const [now, setNow] = createSignal(app.now());
  function tick() {
    setNow(app.now());
  }
  createEffect(() => app.playback().state.player?.state, (state) => {
    tick();
    if (state === 'playing') return app.every(250, tick);
  });
  return () => app.playback().position(now());
}

export function PlaybackTimeline(props: {
  player: PlaybackDetails | null;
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
            !app.playback().state.busy}
          seek={(value) =>
            void app.playback().seek(value).catch(app.reportError)}
        />
      )}
    </Show>
  );
}

export function TransportControls(props: { variant?: 'expanded' }) {
  const app = useApp();
  const target = app.playback;
  const player = () => target().state.player;
  const blocked = () => !target().state.hasQueueItems || target().state.busy;
  const localStation = () =>
    target().kind === 'local' &&
    player()?.current?.kind === 'station';
  const active = () =>
    player()?.state === 'playing' || player()?.state === 'starting';
  function command(intent: TransportCommand): void {
    void target().command(intent).catch(app.reportError);
  }
  function shuffle(): void {
    void target().setShuffle(!player()?.isShuffleEnabled).catch(
      app.reportError,
    );
  }
  function repeat(): void {
    void target().setRepeat(nextRepeat(player()?.repeat ?? 'off')).catch(
      app.reportError,
    );
  }
  return (
    <div
      class={['transport', { 'is-expanded': props.variant === 'expanded' }]}
      role='group'
      aria-label='Transport'
    >
      <IconButton
        icon='shuffle'
        label='Shuffle'
        disabled={!player() || target().state.busy}
        aria-pressed={player()?.isShuffleEnabled ? 'true' : 'false'}
        onClick={shuffle}
      />
      <IconButton
        icon='prev'
        label='Previous'
        disabled={blocked() || localStation()}
        onClick={() => command('previous')}
      />
      <IconButton
        class={active() ? 'transport-play is-pause' : 'transport-play'}
        icon={active() ? 'pause' : 'play'}
        label={active() ? 'Pause' : 'Play'}
        disabled={!(target().kind === 'local' && active()) &&
          (target().state.busy ||
            (!target().state.hasQueueItems && !localStation()))}
        onClick={() => command(active() ? 'pause' : 'play')}
      />
      <IconButton
        icon='next'
        label='Next'
        disabled={blocked() || localStation()}
        onClick={() => command('next')}
      />
      <IconButton
        icon={player()?.repeat === 'single' ? 'repeatOne' : 'repeat'}
        label={`Repeat: ${player()?.repeat ?? 'off'}`}
        disabled={!player() || target().state.busy}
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
  const target = app.playback;
  const player = () => target().state.player;
  const position = usePlaybackPosition();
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
            {(id) => {
              const output = target();
              return (
                <VolumeSlider
                  label='Master volume'
                  value={output.state.volumeIntent ??
                    output.state.player?.volume ?? 0}
                  begin={output.beginVolume}
                  change={output.previewVolume}
                  commit={output.setVolume}
                  commitUnchanged={output.commitUnchangedVolume}
                  end={() => output.endVolume(id)}
                />
              );
            }}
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
