import { createSignal, For, onCleanup, Show } from 'solid-js';
import { type MediaAction, mediaActions } from '../../client/media-actions.ts';
import type { Personal } from '../../protocol/types.ts';
import type { JSX } from '@solidjs/web';
import { Menu } from '../primitives/Menu.tsx';
import { RatingStars } from './RatingStars.tsx';
import { StarButton } from './StarButton.tsx';

const actions = Object.keys(mediaActions) as MediaAction[];

export function MediaActionMenu(props: {
  title: string;
  instantMix: boolean;
  run(action: MediaAction, signal: AbortSignal): Promise<void>;
  error(error: unknown): void;
  personal?: Personal | null;
  onStar?(starred: boolean): Promise<void>;
  onRate?(rating: number | null): Promise<void>;
  extra?(close: () => void, opener: () => HTMLButtonElement): JSX.Element;
}) {
  const [writing, setWriting] = createSignal(false);
  let current: AbortController | undefined;

  async function perform(
    action: MediaAction,
    close: () => void,
  ): Promise<void> {
    if (current) return;
    const request = current = new AbortController();
    try {
      // Closing first hands focus back before the queue operation can refresh the view.
      close();
      await props.run(action, request.signal);
    } catch (error) {
      if (!request.signal.aborted) props.error(error);
    } finally {
      current = undefined;
    }
  }

  async function write(
    operation: () => Promise<void> | undefined,
  ): Promise<void> {
    if (writing()) return;
    setWriting(true);
    try {
      await operation();
    } catch (error) {
      props.error(error);
    } finally {
      setWriting(false);
    }
  }
  onCleanup(() => current?.abort());

  return (
    <Menu icon='dots' label={`Actions for ${props.title}`} title={props.title}>
      {(close, opener) => (
        <>
          <For each={actions}>
            {(action) => (
              <Show when={action !== 'instant' || props.instantMix}>
                <button
                  type='button'
                  class='menu-action'
                  autofocus={action === 'play'}
                  onClick={() => void perform(action, close)}
                >
                  {mediaActions[action].label}
                </button>
              </Show>
            )}
          </For>
          {props.extra?.(close, opener)}
          <Show when={props.personal && props.onStar && props.onRate}>
            <div class='media-personal'>
              <StarButton
                starred={props.personal!.isStarred}
                disabled={writing()}
                onChange={(starred) =>
                  void write(() =>
                    props.onStar?.(starred)
                  )}
              />
              <RatingStars
                rating={props.personal!.rating}
                disabled={writing()}
                onChange={(rating) => void write(() => props.onRate?.(rating))}
              />
            </div>
          </Show>
        </>
      )}
    </Menu>
  );
}
