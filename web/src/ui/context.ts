import { createContext, useContext } from 'solid-js';
import type { Session } from '../client/session.ts';
import type { createSignIn, ShellRoute } from '../client/shell.ts';
import type { Me } from '../protocol/types.ts';

export interface AppBindings {
  session: Pick<Session, 'state' | 'boot' | 'signOut'>;
  signIn: ReturnType<typeof createSignIn>;
  route(): ShellRoute;
  navigate(route: ShellRoute): boolean;
  favoritesAvailable(): boolean;
  account(): Me | null;
}

export const AppContext = createContext<AppBindings>();

export function useApp(): AppBindings {
  const bindings = useContext(AppContext);
  if (!bindings) throw new Error('Melofon app bindings are missing');
  return bindings;
}
