import type { JSX } from '@solidjs/web';
import { createSignal, onCleanup, Show } from 'solid-js';
import { libraryPathError } from '../../client/admin-libraries.ts';
import { hasRight } from '../../protocol/capabilities.ts';
import { useApp } from '../context.ts';
import { Button } from '../primitives/Button.tsx';
import { Screen } from '../primitives/Screen.tsx';

export function EmptyLibraryOnboarding(props: { status: JSX.Element }) {
  const app = useApp();
  const [name, setName] = createSignal('');
  const [path, setPath] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [failure, setFailure] = createSignal('');
  const [submitted, setSubmitted] = createSignal(false);
  onCleanup(app.guardNavigation(() => !submitted() && !!(name() || path())));

  async function add(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy() || !name().trim() || !path().trim()) return;
    setBusy(true);
    setFailure('');
    try {
      await app.catalog.addLibrary(name().trim(), path().trim());
      setSubmitted(true);
    } catch (error) {
      setFailure(
        libraryPathError(error) ??
          (error instanceof Error
            ? error.message
            : 'Could not add the library. Try again.'),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen title='Albums'>
      {props.status}
      <section class='onboarding' aria-labelledby='onboarding-heading'>
        <Show
          when={hasRight(app.account(), 'admin.libraries')}
          fallback={
            <>
              <h2 id='onboarding-heading'>No music library</h2>
              <p>Ask a Melofon administrator to add a music library.</p>
            </>
          }
        >
          <h2 id='onboarding-heading'>Add a music library</h2>
          <p>Enter the path to your music folder on the Melofon server.</p>
          <Show
            when={!submitted()}
            fallback={
              <p role='status'>Library added. Waiting for the first scan...</p>
            }
          >
            <form class='onboarding-form' onSubmit={add}>
              <label>
                Library name<input
                  required
                  value={name()}
                  onInput={(event) => setName(event.currentTarget.value)}
                />
              </label>
              <label>
                Folder path on server<input
                  required
                  value={path()}
                  onInput={(event) => setPath(event.currentTarget.value)}
                />
              </label>
              <Button variant='primary' type='submit' disabled={busy()}>
                {busy() ? 'Adding library...' : 'Add music library'}
              </Button>
              <Show when={failure()}>
                <p role='alert'>{failure()}</p>
              </Show>
            </form>
          </Show>
        </Show>
      </section>
    </Screen>
  );
}
