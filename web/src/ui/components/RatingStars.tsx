import { For } from 'solid-js';
import { IconButton } from '../primitives/Button.tsx';

const ratings = [1, 2, 3, 4, 5] as const;

export function RatingStars(
  props: {
    rating: number | null;
    disabled?: boolean;
    onChange(rating: number | null): void;
  },
) {
  return (
    <div class='rating-stars' role='group' aria-label='Rating'>
      <For each={ratings}>
        {(rating) => (
          <IconButton
            icon='star'
            label={`${rating} ${rating === 1 ? 'star' : 'stars'}`}
            aria-pressed={rating === props.rating ? 'true' : 'false'}
            class={{ 'is-on': rating <= (props.rating ?? 0) }}
            disabled={props.disabled}
            onClick={() => props.onChange(rating)}
          />
        )}
      </For>
      <IconButton
        icon='close'
        label='Clear rating'
        disabled={props.disabled || props.rating === null}
        onClick={() => props.onChange(null)}
      />
    </div>
  );
}
