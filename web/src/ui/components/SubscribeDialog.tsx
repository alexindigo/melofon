import { useApp } from '../context.ts';
import { CollectionDialog } from './CollectionDialog.tsx';

export function SubscribeDialog(props: {
  opener: HTMLElement;
  dismiss(): void;
}) {
  const app = useApp();
  let id: string | undefined;
  return (
    <CollectionDialog
      title='Subscribe to podcast'
      opener={props.opener}
      action='Subscribe'
      dismiss={props.dismiss}
      save={async (fields, signal) => {
        const podcast = await app.podcasts.subscribe(
          String(fields.get('feedUrl')),
          signal,
        );
        id = podcast.id;
      }}
      saved={() => app.navigate({ section: 'podcasts', id })}
    >
      <label>
        RSS feed URL
        <input
          name='feedUrl'
          type='url'
          placeholder='https://example.com/feed.xml'
          required
        />
      </label>
      <p class='collection-instruction'>
        The subscription is shared by this household.
      </p>
    </CollectionDialog>
  );
}
