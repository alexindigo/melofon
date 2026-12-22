import { createSignal, For, onCleanup, Show } from 'solid-js';
import { playerMessage } from '../../client/library-display.ts';
import type { RadioStation } from '../../protocol/types.ts';
import { absoluteHttpUrl } from '../../protocol/urls.ts';
import { PageFooter } from '../components/LibraryParts.tsx';
import {
  StationDialog,
  type StationForm,
} from '../components/StationDialog.tsx';
import { useApp } from '../context.ts';
import { ArtworkImage } from '../primitives/ArtworkImage.tsx';
import { Button } from '../primitives/Button.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { Menu } from '../primitives/Menu.tsx';
import { Screen } from '../primitives/Screen.tsx';
import { SegmentedControl } from '../primitives/SegmentedControl.tsx';

const modes = [
  { value: 'grid', label: 'Artwork', icon: 'albums' },
  { value: 'list', label: 'List', icon: 'list' },
] as const;

function StationPlay(props: { station: RadioStation }) {
  const app = useApp();
  const label = () => `Play ${props.station.name}`;
  const [playing, setPlaying] = createSignal(false);

  async function play(player?: { id: string; name: string }): Promise<void> {
    if (playing()) return;
    const enqueue = player ? null : app.playback().captureQueueTarget();
    if (!player && !enqueue) {
      app.setNotice('Wait for the household player to load, then try again.');
      return;
    }
    setPlaying(true);
    try {
      if (player) await app.players.playStationOn(player.id, props.station.id);
      else {await enqueue!([{ kind: 'station', id: props.station.id }], {
          where: 'next',
          startPlaying: true,
        });}
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      // Do not open speaker management against a different selected player.
      if (player) app.setNotice(`${player.name}: ${playerMessage(error)}`);
      else app.reportError(error);
    } finally {
      setPlaying(false);
    }
  }

  return (
    <Show
      when={app.playback().kind === 'local'}
      fallback={
        <Button
          variant='primary'
          class='station-play'
          aria-label={label()}
          disabled={playing()}
          onClick={() => void play()}
        >
          <Icon name='play' />
          Play
        </Button>
      }
    >
      <Menu
        label={label()}
        title={label()}
        triggerClass='primary-action station-play'
        trigger={
          <>
            <Icon name='play' />Play
          </>
        }
        panelClass='station-play-menu'
      >
        {(close) => (
          <>
            <p class='collection-instruction'>
              Browser radio preview needs a server stream route.
            </p>
            <For
              each={app.players.state.players}
              fallback={<p>No household players available.</p>}
            >
              {(player) => (
                <button
                  type='button'
                  class='menu-action'
                  disabled={playing()}
                  onClick={() => {
                    close();
                    void play(player);
                  }}
                >
                  <span class='line-label'>Play on {player.name}</span>
                </button>
              )}
            </For>
          </>
        )}
      </Menu>
    </Show>
  );
}

function StationCard(props: {
  station: RadioStation;
  edit(form: StationForm): void;
}) {
  const app = useApp();
  const website = () => absoluteHttpUrl(props.station.homePageUrl ?? '')?.href;
  return (
    <li class='collection-row station-card'>
      <ArtworkImage artwork={props.station.artwork} size={320} />
      <div class='collection-row-facts'>
        <strong class='line-label' title={props.station.name}>
          {props.station.name}
        </strong>
        <Show when={website()}>
          {(url) => (
            <a
              class='line-label'
              href={url()}
              target='_blank'
              rel='noopener noreferrer'
            >
              Station website
            </a>
          )}
        </Show>
      </div>
      <div class='collection-actions'>
        <StationPlay station={props.station} />
        <Show when={app.radio.canWrite()}>
          <Menu
            icon='dots'
            label={`Actions for ${props.station.name}`}
            title={props.station.name}
          >
            {(close, opener) => {
              function open(
                kind: 'edit' | 'upload' | 'remove-artwork' | 'delete',
              ) {
                close();
                props.edit({ kind, station: props.station, opener: opener() });
              }
              return (
                <>
                  <button
                    class='menu-action'
                    type='button'
                    onClick={() => open('edit')}
                  >
                    Edit station
                  </button>
                  <button
                    class='menu-action'
                    type='button'
                    onClick={() => open('upload')}
                  >
                    Upload artwork
                  </button>
                  <Show when={props.station.artwork}>
                    <button
                      class='menu-action'
                      type='button'
                      onClick={() => open('remove-artwork')}
                    >
                      Remove uploaded artwork
                    </button>
                  </Show>
                  <button
                    class='menu-action'
                    type='button'
                    onClick={() => open('delete')}
                  >
                    Delete station
                  </button>
                </>
              );
            }}
          </Menu>
        </Show>
      </div>
    </li>
  );
}

export function RadioView() {
  const app = useApp();
  const page = app.radio.open();
  const [form, setForm] = createSignal<StationForm>();
  onCleanup(page.dispose);
  return (
    <Screen
      title='Radio'
      tools={
        <>
          <SegmentedControl
            label='Radio view'
            options={modes}
            value={app.viewMode()}
            disabled={!app.preferencesReady()}
            onChange={app.setViewMode}
            iconOnly
          />
          <Show when={app.radio.canWrite()}>
            <Button
              variant='primary'
              onClick={(event) =>
                setForm({ kind: 'create', opener: event.currentTarget })}
            >
              New station
            </Button>
          </Show>
        </>
      }
    >
      <div class='catalog-scroll detail-body'>
        <ul
          aria-label='Radio stations'
          class={['collection-list', {
            'collection-grid': app.viewMode() === 'grid',
          }]}
        >
          <For each={page.state.data?.items}>
            {(station) => <StationCard station={station} edit={setForm} />}
          </For>
        </ul>
        <PageFooter
          state={page.state}
          label='stations'
          retry={page.refresh}
          more={page.more}
        />
      </div>
      <Show when={app.radio.canWrite() && form()} keyed>
        {(form) => (
          <StationDialog
            form={form}
            dismiss={() => setForm(undefined)}
          />
        )}
      </Show>
    </Screen>
  );
}
