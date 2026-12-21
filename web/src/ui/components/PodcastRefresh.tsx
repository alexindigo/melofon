import { createSignal, onCleanup } from 'solid-js';
import { useApp } from '../context.ts';
import { Button } from '../primitives/Button.tsx';

export function PodcastRefresh(props: { id?: string }) {
  const app = useApp();
  const [busy, setBusy] = createSignal(false);
  const request = new AbortController();
  onCleanup(() => request.abort());

  async function refresh() {
    if (busy()) return;
    setBusy(true);
    try {
      await app.podcasts.refresh(props.id ?? null, request.signal);
      app.setNotice('Podcast refresh queued.');
    } catch (error) {
      if (!request.signal.aborted) app.reportError(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Button disabled={busy()} onClick={() => void refresh()}>
      {props.id === undefined ? 'Refresh all' : 'Refresh podcast'}
    </Button>
  );
}
