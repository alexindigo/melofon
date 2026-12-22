import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { createSignIn } from '../client/shell.ts';
import { Crystal } from './primitives/Icon.tsx';

export function SignIn(
  props: { model: ReturnType<typeof createSignIn>; ended: boolean },
) {
  const model = props.model;

  const submit: JSX.EventHandler<HTMLFormElement, SubmitEvent> =
    async function submit(event) {
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);
      await model.submit(
        String(data.get('username') ?? ''),
        String(data.get('password') ?? ''),
      );
    };

  return (
    <main class='auth-screen'>
      <section class='sign-in' aria-labelledby='sign-in-heading'>
        <header class='sign-in-brand'>
          <Crystal />
          <h1>Melofon</h1>
        </header>
        <h2 id='sign-in-heading'>Sign in</h2>
        <Show when={props.ended}>
          <p role='status'>Your session ended. Sign in again.</p>
        </Show>
        <form aria-label='Sign in' onSubmit={submit}>
          <label>
            Username
            <input name='username' autocomplete='username' required />
          </label>
          <label>
            Password
            <input
              name='password'
              type='password'
              autocomplete='current-password'
              required
            />
          </label>
          <Show when={model.state.error}>
            <p class='auth-error' role='alert'>{model.state.error}</p>
          </Show>
          <Show when={model.state.retrySeconds > 0}>
            <p class='auth-countdown tnum'>
              Try again in {model.state.retrySeconds} s.
            </p>
          </Show>
          <button
            class='primary-action'
            type='submit'
            disabled={model.state.busy || model.state.retrySeconds > 0}
          >
            {model.state.busy ? 'Signing in...' : 'Sign in'}
          </button>
        </form>
      </section>
    </main>
  );
}
