import { For, Show } from 'solid-js';
import { Icon, type IconName } from './Icon.tsx';
import type { Option } from './Select.tsx';

export function SegmentedControl<T extends string>(props: {
  label: string;
  options: readonly (Option<T> & { icon?: IconName })[];
  value: T;
  onChange(value: T): void;
  disabled?: boolean;
  iconOnly?: boolean;
}) {
  return (
    <div class='segmented-control' role='group' aria-label={props.label}>
      <For each={props.options}>
        {(option) => (
          <button
            class={['segment', {
              'is-on': props.value === option.value,
              'is-icon-only': props.iconOnly,
            }]}
            type='button'
            disabled={props.disabled}
            aria-label={props.iconOnly ? option.label : undefined}
            title={props.iconOnly ? option.label : undefined}
            aria-pressed={props.value === option.value ? 'true' : 'false'}
            onClick={() => props.onChange(option.value)}
          >
            <Show when={option.icon} keyed>
              {(name) => <Icon name={name} />}
            </Show>
            <Show when={!props.iconOnly}>
              <span>{option.label}</span>
            </Show>
          </button>
        )}
      </For>
    </div>
  );
}
