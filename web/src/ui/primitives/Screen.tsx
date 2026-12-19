import type { JSX } from '@solidjs/web';
import { Show } from 'solid-js';

export function Screen(props: {
  title: string;
  tools?: JSX.Element;
  children?: JSX.Element;
}) {
  return (
    <section class='library-screen' aria-labelledby='screen-heading'>
      <header class='screen-header'>
        <h1 id='screen-heading' title={props.title}>{props.title}</h1>
        <Show when={props.tools}>
          <div class='screen-tools'>{props.tools}</div>
        </Show>
      </header>
      {props.children}
    </section>
  );
}
