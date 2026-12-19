import { createMemo, Show } from 'solid-js';
import type { Library } from '../../protocol/catalog.ts';
import { Select } from '../primitives/Select.tsx';

export function LibraryFilter(props: {
  libraries: readonly Library[];
  value: string;
  change(id: string): void;
}) {
  const options = createMemo(() => [
    { value: '', label: 'All libraries' },
    ...props.libraries.map((library) => ({
      value: library.id,
      label: library.name,
    })),
  ]);
  return (
    <Show when={props.libraries.length > 1}>
      <Select
        label='Library source'
        options={options()}
        value={props.value}
        onChange={props.change}
      />
    </Show>
  );
}
