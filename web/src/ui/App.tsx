import { Match, Switch } from 'solid-js';
import { type AppBindings, AppContext, useApp } from './context.ts';
import { Shell } from './Shell.tsx';
import { SignIn } from './SignIn.tsx';
import { OverlayScope } from './primitives/Surface.tsx';

function AppScreen() {
  const app = useApp();
  function retry(): void {
    void app.session.boot();
  }
  return (
    <Switch>
      <Match when={app.session.state.status === 'signed-in'}>
        <OverlayScope>
          <Shell />
        </OverlayScope>
      </Match>
      <Match when={app.session.state.status === 'signed-out'}>
        <SignIn model={app.signIn} />
      </Match>
      <Match when={app.session.state.status === 'unavailable'}>
        <main class='auth-screen'>
          <section class='sign-in'>
            <h1>Melofon</h1>
            <p>Could not reach the server.</p>
            <button type='button' class='primary-action' onClick={retry}>
              Try again
            </button>
          </section>
        </main>
      </Match>
      <Match when={app.session.state.status === 'booting'}>
        <main class='auth-screen'>
          <section class='sign-in'>
            <h1>Melofon</h1>
            <p role='status'>Connecting...</p>
          </section>
        </main>
      </Match>
    </Switch>
  );
}

export function App(props: { bindings: AppBindings }) {
  return (
    <AppContext value={props.bindings}>
      <AppScreen />
    </AppContext>
  );
}
