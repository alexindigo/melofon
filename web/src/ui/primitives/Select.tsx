import { For, Show } from 'solid-js';
import { Icon } from './Icon.tsx';

export interface Option<T extends string> {
  value: T;
  label: string;
}

export function Select<T extends string>(props: {
  label: string;
  options: readonly Option<T>[];
  value: T;
  onChange(value: T): void;
  prefix?: string;
  disabled?: boolean;
  appearance?: 'plain';
}) {
  function change(event: Event & { currentTarget: HTMLSelectElement }): void {
    const value = event.currentTarget.value;
    const option = props.options.find((candidate) => candidate.value === value);
    if (option) props.onChange(option.value);
    // A rejected or pending intent must not leave the native value out of sync.
    event.currentTarget.value = props.value;
  }
  return (
    <label
      class={['select-control', { 'is-plain': props.appearance === 'plain' }]}
    >
      <span class='select-label' aria-hidden='true'>
        <Show when={props.prefix}>
          <span>{props.prefix}</span>
        </Show>
        <span>
          {props.options.find((candidate) => candidate.value === props.value)
            ?.label ?? ''}
        </span>
      </span>
      <span class='select-chevron'>
        <Icon name='chevron' />
      </span>
      <select
        aria-label={props.label}
        value={props.value}
        onChange={change}
        disabled={props.disabled}
      >
        <For each={props.options} keyed={(option) => option.value}>
          {(option) => (
            <option
              value={option().value}
              selected={option().value === props.value}
            >
              {option().label}
            </option>
          )}
        </For>
      </select>
    </label>
  );
}
