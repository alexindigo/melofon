import { createMemo, createSignal, For, Show } from 'solid-js';
import { isSpeaker, joinedRooms } from '../../client/speakers.ts';
import { useApp } from '../context.ts';
import { IconButton } from '../primitives/Button.tsx';
import { Dialog } from '../primitives/Dialog.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { VolumeSlider } from '../primitives/VolumeSlider.tsx';

function Inventory() {
  const app = useApp();
  const available = () =>
    app.speakers.state.entries.filter(isSpeaker).filter((speaker) =>
      !speaker.isIgnored && speaker.playerId !== app.players.state.selectedId
    );
  return (
    <Dialog
      title='Available AirPlay speakers'
      trigger={(open) => (
        <IconButton
          icon='plus'
          label='Available AirPlay speakers'
          onClick={(e) => open(e.currentTarget)}
        />
      )}
    >
      {() => (
        <ul class='speaker-inventory'>
          <For
            each={available()}
            fallback={
              <li>
                {app.speakers.state.loading
                  ? 'Looking for speakers...'
                  : 'No other speakers available.'}
              </li>
            }
          >
            {(speaker) => (
              <li class='line-label' title={speaker.name}>{speaker.name}</li>
            )}
          </For>
        </ul>
      )}
    </Dialog>
  );
}

function SpeakerRoom(props: {
  room: ReturnType<typeof joinedRooms>[number];
  playerId: string;
}) {
  const app = useApp();
  const id = () => props.room.member.id;
  const name = () => props.room.member.name;
  const [preview, setPreview] = createSignal<number>();
  const [saving, setSaving] = createSignal(false);
  const [linking, setLinking] = createSignal(false);
  const issue = () =>
    app.speakers.state.roomErrors[id()] ?? props.room.speaker?.state.error;

  async function setVolume(value: number): Promise<void> {
    setSaving(true);
    setPreview(value);
    try {
      await app.speakers.setVolume(id(), value);
    } catch (error) {
      app.reportError(error);
    } finally {
      setPreview(undefined);
      setSaving(false);
    }
  }
  async function toggleLink(): Promise<void> {
    setLinking(true);
    try {
      await app.speakers.link(
        props.playerId,
        id(),
        !props.room.member.isLinked,
      );
    } catch (error) {
      app.reportError(error);
    } finally {
      setLinking(false);
    }
  }
  return (
    <li class='speaker-room'>
      <Icon name='volume' />
      <span class='line-label' title={name()}>{name()}</span>
      <Show
        when={props.room.speaker}
        fallback={<span class='line-label'>Unavailable</span>}
      >
        {(speaker) => (
          <>
            <VolumeSlider
              label={`Volume for ${name()}`}
              value={preview() ?? speaker().volume}
              disabled={saving() ||
                speaker().abilities?.isVolumeSupported === false}
              change={setPreview}
              commit={(value) => void setVolume(value)}
              end={() => {
                if (!saving()) setPreview(undefined);
              }}
            />
            <span class='speaker-level tnum'>
              {preview() ?? speaker().volume}
            </span>
          </>
        )}
      </Show>
      <IconButton
        icon='link'
        class='room-link'
        label={`Link ${name()} to master volume`}
        aria-pressed={props.room.member.isLinked ? 'true' : 'false'}
        disabled={linking()}
        onClick={() => void toggleLink()}
      />
      <Show when={issue()}>
        {(error) => (
          <p
            class='speaker-issue line-label'
            role='status'
            title={error().message}
          >
            {error().message}
          </p>
        )}
      </Show>
    </li>
  );
}

export function SpeakerControls() {
  const app = useApp();
  const rooms = createMemo(() =>
    joinedRooms(app.players.state.player, app.speakers.state.entries)
  );
  return (
    <section class='speaker-controls' aria-label='AirPlay speakers'>
      <header class='playback-section-heading'>
        <h3>AirPlay speakers</h3>
        <Inventory />
      </header>
      <Show
        when={!app.speakers.state.error}
        fallback={
          <button
            type='button'
            class='secondary-action'
            onClick={() => void app.speakers.refresh()}
          >
            Retry speakers
          </button>
        }
      >
        <ul class='speaker-rooms'>
          <For
            each={rooms().map((room) => room.member.id)}
            fallback={<li class='playback-empty'>No speakers attached.</li>}
          >
            {(id) => {
              const room = () => rooms().find((row) => row.member.id === id);
              return (
                <Show when={room()}>
                  {(entry) => (
                    <SpeakerRoom
                      room={entry()}
                      playerId={app.players.state.selectedId!}
                    />
                  )}
                </Show>
              );
            }}
          </For>
        </ul>
      </Show>
    </section>
  );
}
