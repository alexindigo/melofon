import { ApiError } from '../protocol/errors.ts';
import type { JsonValue } from '../protocol/types.ts';
import { apiUrl } from '../protocol/urls.ts';
import type { Clock } from './events.ts';
import {
  adminRequest,
  requireAdmin,
  type SettingsPorts,
} from './settings-resource.ts';
import { createState } from './state.ts';

export const logLevels = [
  'debug',
  'info',
  'notice',
  'warn',
  'error',
  'fatal',
] as const;
export type LogLevel = typeof logLevels[number];

interface LogRecord {
  sequence: number;
  recordedAtMs: number;
  level: string;
  component: string;
  event: string;
  message: string;
  fields: Record<string, JsonValue>;
}

interface LogPage {
  records: LogRecord[];
  next: number | null;
}

interface LogFilter {
  level: LogLevel | '';
  component: string;
}

const root = '/admin/log';
const right = 'admin.log';
const recentRows = 1000;
const pollMs = 2000;

export function createAdminLog(
  ports: SettingsPorts & {
    clock: Pick<Clock, 'after'>;
    baseUri: string;
  },
) {
  function downloadUrl() {
    requireAdmin(ports, right);
    return apiUrl(ports.baseUri, `${root}/text`).href;
  }

  function tail() {
    const initial = {
      data: null as LogRecord[] | null,
      busy: false,
      clearing: false,
      error: null as unknown,
      truncated: false,
    };
    const store = (ports.factory ?? createState)(initial);
    const lifetime = new AbortController();
    const generation = ports.api.generation;
    let read: AbortController | undefined;
    let cancelTick: (() => void) | undefined;
    let filter: LogFilter = { level: '', component: '' };
    let after = 0;
    let clearing = false;

    const current = () =>
      !lifetime.signal.aborted && generation === ports.api.generation;

    function pause(): void {
      read?.abort();
      read = undefined;
      cancelTick?.();
      cancelTick = undefined;
    }

    async function refresh(): Promise<void> {
      if (!current() || clearing || read) return;
      cancelTick?.();
      cancelTick = undefined;
      const request = read = new AbortController();
      const own = () => current() && read === request;
      store.update({ busy: true });
      try {
        let next: number | null;
        do {
          const params = new URLSearchParams({ after: String(after) });
          if (filter.level) params.set('level', filter.level);
          if (filter.component) params.set('component', filter.component);
          const page = await adminRequest<LogPage>(
            ports,
            right,
            `${root}?${params}`,
            {
              signal: request.signal,
              priority: 'background',
            },
          );
          if (!own()) return;
          const rows = store.state.data ?? [];
          const added = page.records.filter((record) =>
            record.sequence > after
          );
          const nextRows = added.length ? [...rows, ...added] : rows;
          next = page.next;
          after = next ?? added.at(-1)?.sequence ?? after;
          store.update({
            data: nextRows.length > recentRows
              ? nextRows.slice(-recentRows)
              : nextRows,
            error: null,
            truncated: store.state.truncated || nextRows.length > recentRows,
          });
        } while (next !== null && own());
      } catch (error) {
        if (own()) store.update({ error });
      } finally {
        if (own()) {
          read = undefined;
          cancelTick = ports.clock.after(pollMs, () => void refresh());
          store.update({ busy: false });
        }
      }
    }

    function setFilter(value: LogFilter): void {
      if (!current() || clearing) return;
      const component = value.component.trim();
      if (component && !/^[a-zA-Z0-9_.:-]+$/.test(component)) {
        throw new ApiError(400, {
          code: 'invalid_field',
          message:
            'Enter an exact component name (letters, numbers, _, ., :, or -).',
        });
      }
      pause();
      filter = { level: value.level, component };
      after = 0;
      store.update(initial);
      void refresh();
    }

    async function clear(): Promise<void> {
      if (!current() || clearing) return;
      pause();
      clearing = true;
      store.update({ busy: false, clearing: true });
      try {
        await adminRequest(ports, right, root, {
          method: 'DELETE',
          signal: lifetime.signal,
          priority: 'interactive',
        });
        if (!current()) return;
        // Clearing the server ring does not reset its sequence counter.
        store.update({ data: [], truncated: false, error: null });
      } finally {
        clearing = false;
        if (current()) {
          store.update({ clearing: false });
          void refresh();
        }
      }
    }

    function reconnect(bootChanged?: boolean): void {
      if (!current()) return;
      if (bootChanged) {
        pause();
        after = 0;
        store.update({ ...initial, clearing });
      }
      void refresh();
    }

    const disconnect = ports.events.onReconnect(reconnect);
    void refresh();
    function dispose(): void {
      lifetime.abort();
      pause();
      disconnect();
      store.update(initial);
    }
    return {
      get state() {
        return store.state;
      },
      refresh,
      setFilter,
      clear,
      dispose,
    };
  }
  return { tail, downloadUrl };
}
