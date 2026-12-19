import { createSignal, Show } from 'solid-js';
import { artworkUrl } from '../../client/catalog-query.ts';
import { thumbHashDataUrl } from '../../client/thumbhash.ts';
import type { Artwork } from '../../protocol/types.ts';
import { Icon } from './Icon.tsx';
import { PlayingIndicator } from './PlayingIndicator.tsx';

// Catalog reads normalize URLs before these reach presentation. Background
// color is media data, never an inline style used to toggle a UI state.
export function ArtworkImage(
  props: {
    artwork: Artwork | null;
    size: number;
    playing?: boolean;
    class?: string;
  },
) {
  function link() {
    return props.artwork &&
      artworkUrl(props.artwork, props.artwork.url, props.size)?.href;
  }
  function color() {
    const value = props.artwork?.dominantColor;
    return value && /^#[0-9a-f]{6}$/i.test(value) ? value : undefined;
  }
  const [failed, setFailed] = createSignal('');
  return (
    <span class={['artwork-image', props.class]}>
      <span
        class='artwork-fallback'
        aria-hidden='true'
        style={{ 'background-color': color() }}
      >
        <Icon name='songs' />
      </span>
      <Show when={props.artwork?.thumbHash} keyed>
        {(hash) => (
          <img
            class='artwork-preview'
            alt=''
            src={thumbHashDataUrl(hash) ?? undefined}
            decoding='async'
          />
        )}
      </Show>
      <Show when={link() && failed() !== link() && link()} keyed>
        {(src) => (
          <img
            class='artwork-cover'
            alt=''
            src={src}
            loading='lazy'
            decoding='async'
            onError={() => setFailed(src)}
          />
        )}
      </Show>
      <Show when={props.playing}>
        <PlayingIndicator />
      </Show>
    </span>
  );
}
