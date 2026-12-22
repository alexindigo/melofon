import type { JSX } from '@solidjs/web';
import { Icon, type IconName } from './Icon.tsx';

type ButtonProps = Pick<
  JSX.ButtonHTMLAttributes<HTMLButtonElement>,
  | 'class'
  | 'disabled'
  | 'onClick'
  | 'aria-controls'
  | 'aria-expanded'
  | 'aria-pressed'
>;

export function Button(
  props: ButtonProps & {
    'aria-label'?: JSX.ButtonHTMLAttributes<HTMLButtonElement>['aria-label'];
    variant?: 'primary' | 'secondary';
    type?: 'button' | 'submit';
    children: JSX.Element;
  },
) {
  return (
    <button
      type={props.type ?? 'button'}
      disabled={props.disabled}
      onClick={props.onClick}
      aria-controls={props['aria-controls']}
      aria-expanded={props['aria-expanded']}
      aria-label={props['aria-label']}
      aria-pressed={props['aria-pressed']}
      class={[`${props.variant ?? 'secondary'}-action`, props.class]}
    >
      {props.children}
    </button>
  );
}

export function IconButton(
  props: ButtonProps & {
    icon: IconName;
    label: string;
    ref?: (element: HTMLButtonElement) => void;
  },
) {
  return (
    <button
      ref={props.ref}
      type='button'
      disabled={props.disabled}
      onClick={props.onClick}
      aria-controls={props['aria-controls']}
      aria-expanded={props['aria-expanded']}
      aria-pressed={props['aria-pressed']}
      aria-label={props.label}
      title={props.label}
      class={['icon-button', props.class]}
    >
      <Icon name={props.icon} />
    </button>
  );
}
