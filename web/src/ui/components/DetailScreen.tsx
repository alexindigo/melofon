import type { JSX } from '@solidjs/web';
import type { ShellRoute } from '../../client/shell.ts';
import { Icon } from '../primitives/Icon.tsx';
import { Screen } from '../primitives/Screen.tsx';
import { RouteLink } from './LibraryParts.tsx';

export function DetailScreen(props: {
  title: string;
  back: { route: ShellRoute; label: string };
  tools?: JSX.Element;
  children?: JSX.Element;
}) {
  return (
    <Screen
      title={props.title}
      tools={props.tools}
      navigation={
        <RouteLink class='detail-back' route={props.back.route}>
          <Icon name='back' />
          <span>{props.back.label}</span>
        </RouteLink>
      }
    >
      {props.children}
    </Screen>
  );
}
