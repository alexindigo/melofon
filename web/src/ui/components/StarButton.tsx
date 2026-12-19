import { IconButton } from '../primitives/Button.tsx';

export function StarButton(
  props: {
    starred: boolean;
    disabled?: boolean;
    onChange(starred: boolean): void;
  },
) {
  return (
    <IconButton
      icon='heart'
      label='Favorite'
      aria-pressed={props.starred ? 'true' : 'false'}
      class={['favorite-toggle', { 'is-on': props.starred }]}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.starred)}
    />
  );
}
