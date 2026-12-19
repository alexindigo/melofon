import { For, Show } from 'solid-js';
import { Icon, type IconName } from './Icon.tsx';
import type { Option } from './Select.tsx';

export function SegmentedControl<T extends string>(props: {
  label: string;
  options: readonly (Option<T> & { icon?: IconName })[];
  value: T;
  onChange(value: T): void;
}) {
  return (
    <div class='segmented-control' role='group' aria-label={props.label}>
      <For each={props.options}>
        {(option) => (
          <button
            class={['segment', { 'is-on': props.value === option.value }]}
            type='button'
            aria-pressed={props.value === option.value ? 'true' : 'false'}
            onClick={() => props.onChange(option.value)}
          >
            <Show when={option.icon} keyed>
              {(name) => <Icon name={name} />}
            </Show>
            <span>{option.label}</span>
          </button>
        )}
      </For>
    </div>
  );
}
