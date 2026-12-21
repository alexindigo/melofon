import { For, Show } from 'solid-js';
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
  run(action: MediaAction): void;
  error(error: unknown): void;
  personal?: Personal | null;
  personalWriting: boolean;
  onStar?(starred: boolean): Promise<void>;
  onRate?(rating: number | null): Promise<void>;
  extra?(close: () => void, opener: () => HTMLButtonElement): JSX.Element;
}) {
  function perform(action: MediaAction, close: () => void): void {
    // Hand focus back before the queue operation can refresh the view.
    close();
    props.run(action);
  }

  async function write(
    operation: () => Promise<void> | undefined,
  ): Promise<void> {
    if (props.personalWriting) return;
    try {
      await operation();
    } catch (error) {
      props.error(error);
    }
  }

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
                  onClick={() => perform(action, close)}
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
                disabled={props.personalWriting}
                onChange={(starred) =>
                  void write(() =>
                    props.onStar?.(starred)
                  )}
              />
              <RatingStars
                rating={props.personal!.rating}
                disabled={props.personalWriting}
                onChange={(rating) => void write(() => props.onRate?.(rating))}
              />
            </div>
          </Show>
        </>
      )}
    </Menu>
  );
}
