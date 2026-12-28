import { For, Show } from 'solid-js';
import { playbackTitle } from '../../client/players.ts';
import {
  householdPlaybackKey,
  householdPlaybackLabel,
} from '../../client/now-playing.ts';
import { useApp } from '../context.ts';
import { Icon } from '../primitives/Icon.tsx';
import { Menu } from '../primitives/Menu.tsx';

function PickerChoice(props: {
  name: string;
  kind: 'household' | 'local';
  selected: boolean;
  playingHere?: boolean;
  select(): void;
}) {
  return (
    <button
      type='button'
      class='menu-action picker-choice'
      aria-pressed={props.selected ? 'true' : 'false'}
      onClick={props.select}
    >
      <Icon name={props.kind === 'local' ? 'computer' : 'volume'} />
      <span class='line-label' title={props.name}>{props.name}</span>
      <Show when={props.playingHere}>
        <span class='local-playing-badge' title='Playing on this browser' />
      </Show>
    </button>
  );
}

export function PlayerPicker() {
  const app = useApp();
  const { household, players, showManagement } = app;
  const isLocal = () => app.playback().kind === 'local';
  const playingHere = () => app.localPlayback.state.player?.state === 'playing';
  const localBadge = () => !isLocal() && playingHere();
  const name = () =>
    isLocal()
      ? 'This browser'
      : players.state.players.find((p) => p.id === players.state.selectedId)
        ?.name ?? 'No player';
  const rooms = () =>
    isLocal() ? undefined : players.state.player?.speakers.length;
  return (
    <Menu
      label={`Playback player: ${name()}`}
      description={localBadge() ? 'Playing on this browser' : undefined}
      title='Playback player'
      triggerClass='player-picker'
      panelClass='player-picker-panel'
      onOpenChange={(open) => void household.show(open)}
      trigger={
        <>
          <Icon name={isLocal() ? 'computer' : 'airplay'} />
          <span class='player-picker-labels'>
            <span class='player-picker-name'>
              <span class='line-label' title={name()}>{name()}</span>
              <Show when={localBadge()}>
                <span
                  class='local-playing-badge'
                  title='Playing on this browser'
                />
              </Show>
            </span>
            <Show when={rooms() !== undefined}>
              <span class='player-speaker-count line-label tnum'>
                {rooms()} {rooms() === 1 ? 'speaker' : 'speakers'}
              </span>
            </Show>
          </span>
          <span class='player-picker-chevron'>
            <Icon name='chevron' />
          </span>
        </>
      }
    >
      {(close, opener) => (
        <>
          <section class='picker-group' aria-label='Household players'>
            <h3>Household players</h3>
            <For
              each={players.state.players}
              keyed={(player) => player.id}
              fallback={<p>No players</p>}
            >
              {(player) => (
                <PickerChoice
                  name={player().name}
                  kind='household'
                  selected={!isLocal() &&
                    players.state.selectedId === player().id}
                  select={() => {
                    app.selectPlayback('household', player().id);
                    close();
                  }}
                />
              )}
            </For>
            <Show when={players.state.error}>
              <button
                type='button'
                class='menu-action'
                onClick={() => void players.refresh()}
              >
                Retry players
              </button>
            </Show>
          </section>
          <section class='picker-group picker-local' aria-label='This browser'>
            <PickerChoice
              name='This browser'
              kind='local'
              selected={isLocal()}
              playingHere={playingHere()}
              select={() => {
                app.selectPlayback('local');
                close();
              }}
            />
          </section>
          <section class='household-playing' aria-label='Household now playing'>
            <h3>Now playing</h3>
            <Show
              when={!household.state.error}
              fallback={
                <button
                  type='button'
                  class='menu-action'
                  onClick={() => void household.refresh()}
                >
                  Retry now playing
                </button>
              }
            >
              <For
                each={household.state.entries}
                keyed={householdPlaybackKey}
                fallback={
                  <p>
                    {household.state.loading ? 'Loading...' : 'Nothing playing'}
                  </p>
                }
              >
                {(item) => (
                  <p class='household-track'>
                    <strong class='line-label'>
                      {householdPlaybackLabel(item())}
                    </strong>
                    <span class='line-label'>{playbackTitle(item())}</span>
                  </p>
                )}
              </For>
            </Show>
          </section>
          <button
            type='button'
            class='menu-action'
            onClick={() => {
              close();
              showManagement({ kind: 'players', opener: opener() });
            }}
          >
            Manage players...
          </button>
        </>
      )}
    </Menu>
  );
}
