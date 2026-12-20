import { For, Show } from 'solid-js';
import { playbackTitle } from '../../client/players.ts';
import { useApp } from '../context.ts';
import { Icon } from '../primitives/Icon.tsx';
import { Menu } from '../primitives/Menu.tsx';

export function PlayerPicker() {
  const { household, players, showManagement } = useApp();
  const name = () =>
    players.state.players.find((p) => p.id === players.state.selectedId)
      ?.name ?? 'No player';
  const rooms = () => players.state.player?.speakers.length;
  function pick(id: string, close: () => void): void {
    players.select(id);
    close();
  }
  return (
    <Menu
      label='Playback player'
      title='Household players'
      triggerClass='player-picker'
      panelClass='player-picker-panel'
      onOpenChange={(open) => void household.show(open)}
      trigger={
        <>
          <Icon name='airplay' />
          <span class='player-picker-labels'>
            <span class='line-label' title={name()}>{name()}</span>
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
          <For each={players.state.players} fallback={<p>No players</p>}>
            {(player) => (
              <button
                type='button'
                class='menu-action'
                aria-pressed={players.state.selectedId === player.id
                  ? 'true'
                  : 'false'}
                onClick={() => pick(player.id, close)}
              >
                <span class='line-label'>{player.name}</span>
              </button>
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
                fallback={
                  <p>
                    {household.state.loading ? 'Loading...' : 'Nothing playing'}
                  </p>
                }
              >
                {(item) => (
                  <p class='household-track'>
                    <strong class='line-label'>
                      {item.playbackSource === 'server'
                        ? item.playerName
                        : item.client}
                    </strong>
                    <span class='line-label'>{playbackTitle(item)}</span>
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
