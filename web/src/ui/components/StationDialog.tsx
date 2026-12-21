import { Show } from 'solid-js';
import type { RadioStation } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { CollectionDialog } from './CollectionDialog.tsx';

export type StationForm =
  | { kind: 'create'; opener: HTMLElement }
  | {
    kind: 'edit' | 'delete' | 'upload' | 'remove-artwork';
    station: RadioStation;
    opener: HTMLElement;
  };

const labels = {
  create: ['New station', 'Create station'],
  edit: ['Edit station', 'Save changes'],
  delete: ['Delete station', 'Delete station'],
  upload: ['Upload artwork', 'Upload artwork'],
  'remove-artwork': ['Remove uploaded artwork', 'Remove artwork'],
} as const;

export function StationDialog(props: { form: StationForm; dismiss(): void }) {
  const { radio } = useApp();
  const form = props.form;
  const station = 'station' in form ? form.station : undefined;
  const [title, action] = labels[form.kind];

  async function save(data: FormData, signal: AbortSignal): Promise<void> {
    switch (form.kind) {
      case 'delete':
        return await radio.remove(form.station.id, signal);
      case 'remove-artwork':
        return await radio.removeArtwork(form.station.id, signal);
      case 'upload': {
        const image = data.get('artwork');
        if (!(image instanceof File) || !image.size) {
          throw new Error('Choose an image to upload.');
        }
        return await radio.uploadArtwork(form.station.id, image, signal);
      }
      default: {
        const fields = {
          name: String(data.get('name') ?? ''),
          streamUrl: String(data.get('streamUrl') ?? ''),
          homePageUrl: String(data.get('homePageUrl') ?? ''),
        };
        return await (form.kind === 'create'
          ? radio.create(fields, signal)
          : radio.edit(form.station.id, fields, signal));
      }
    }
  }

  return (
    <CollectionDialog
      title={title}
      action={action}
      opener={form.opener}
      save={save}
      dismiss={props.dismiss}
    >
      <Show when={form.kind === 'create' || form.kind === 'edit'}>
        <label>
          Station name<input name='name' value={station?.name} required />
        </label>
        <label>
          Stream URL<input
            type='url'
            name='streamUrl'
            value={station?.streamUrl}
            required
          />
        </label>
        <label>
          Website URL (optional)<input
            type='url'
            name='homePageUrl'
            value={station?.homePageUrl ?? ''}
          />
        </label>
      </Show>
      <Show when={form.kind === 'upload'}>
        <label>
          Artwork image<input
            type='file'
            name='artwork'
            accept='image/*'
            required
          />
        </label>
      </Show>
      <Show when={form.kind === 'remove-artwork'}>
        <p>
          Remove the uploaded image for "{station?.name}" and show its default
          artwork?
        </p>
      </Show>
      <Show when={form.kind === 'delete'}>
        <p>Delete "{station?.name}" from the household's radio stations?</p>
      </Show>
    </CollectionDialog>
  );
}
