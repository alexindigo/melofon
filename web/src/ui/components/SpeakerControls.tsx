import { createMemo, createSignal, For, Show } from 'solid-js';
import { joinedRooms, speakerRecovery } from '../../client/speakers.ts';
import { useApp } from '../context.ts';
import { Button, IconButton } from '../primitives/Button.tsx';
import { Icon } from '../primitives/Icon.tsx';
import { VolumeSlider } from '../primitives/VolumeSlider.tsx';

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
  const [retrying, setRetrying] = createSignal(false);
  const issue = () =>
    app.speakers.state.roomErrors[id()] ?? props.room.speaker?.state.error ??
      props.room.speaker?.state.preparation.error;
  const recovery = () => speakerRecovery(props.room.speaker);

  async function recover(opener: HTMLElement): Promise<void> {
    if (recovery() !== 'retry') {
      app.showManagement({ kind: 'speakers', opener, speakerId: id() });
      return;
    }
    setRetrying(true);
    try {
      await app.speakers.speakerAction(id(), 'retry');
    } catch (error) {
      app.reportError(error);
    } finally {
      setRetrying(false);
    }
  }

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
      <span class='line-label speaker-name' title={name()}>{name()}</span>
      <Show
        when={props.room.speaker}
        fallback={
          <span class='line-label speaker-unavailable'>Unavailable</span>
        }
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
      <Show when={issue() || recovery() === 'pin' || recovery() === 'password'}>
        <div class='speaker-issue'>
          <Show when={issue()}>
            {(error) => (
              <p class='line-label' role='status' title={error().message}>
                {error().message}
              </p>
            )}
          </Show>
          <Show when={recovery()}>
            <Button
              disabled={retrying()}
              onClick={(e) => void recover(e.currentTarget)}
            >
              {recovery() === 'retry'
                ? 'Retry'
                : recovery() === 'pin'
                ? 'Pair speaker'
                : 'Enter password'}
            </Button>
          </Show>
        </div>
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
        <IconButton
          icon='plus'
          label='Manage AirPlay speakers'
          onClick={(e) =>
            app.showManagement({ kind: 'speakers', opener: e.currentTarget })}
        />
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
