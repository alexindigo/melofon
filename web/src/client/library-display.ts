import type { Library } from '../protocol/catalog.ts';
import { ApiError, originGuidance } from '../protocol/errors.ts';

export function librarySelection(
  id: string,
  libraries: readonly Library[],
): string {
  return libraries.length > 1 && libraries.some((library) => library.id === id)
    ? id
    : '';
}

export function durationText(milliseconds: number | null): string {
  if (milliseconds === null) return '—';
  const seconds = Math.trunc(Math.max(0, milliseconds) / 1000);
  return `${Math.trunc(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function groupCards<T>(items: readonly T[], columns: number): T[][] {
  if (!Number.isSafeInteger(columns) || columns < 1) {
    throw new RangeError('Invalid column count');
  }
  const rows: T[][] = [];
  for (let first = 0; first < items.length; first += columns) {
    rows.push(items.slice(first, first + columns));
  }
  return rows;
}

export function playerMessage(error: unknown): string {
  const origin = originGuidance(error);
  if (origin) return origin;
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'no_target':
        return 'This player has no output. Choose a player with a speaker and try again.';
      case 'target_unavailable':
      case 'speaker_busy':
        return 'The selected output is not available. Choose another player or try again.';
      case 'queue_conflict':
        return 'The queue changed. Check the selected player and try again.';
      case 'pairing_completed':
        return 'Pairing finished before it could be cancelled';
    }
  }
  return error instanceof Error
    ? error.message
    : 'The request failed. Try again.';
}
