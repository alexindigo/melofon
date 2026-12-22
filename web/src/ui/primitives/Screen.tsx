import type { JSX } from '@solidjs/web';
import { Show } from 'solid-js';

export function Screen(props: {
  title: string;
  navigation?: JSX.Element;
  tools?: JSX.Element;
  children?: JSX.Element;
}) {
  return (
    <section class='library-screen' aria-labelledby='screen-heading'>
      <header class='screen-header'>
        <Show when={props.navigation}>
          <div class='screen-navigation'>{props.navigation}</div>
        </Show>
        <h1 id='screen-heading' title={props.title}>{props.title}</h1>
        <Show when={props.tools}>
          <div class='screen-tools'>{props.tools}</div>
        </Show>
      </header>
      {props.children}
    </section>
  );
}
