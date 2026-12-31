// Why files did not move, or not back, in words for people.
import type { Relocation, RelocationProblem } from './store/relocations.ts';

function reason({ code, path }: RelocationProblem): string {
  switch (code) {
    case 'library_unavailable':
      return "The library's disk is not there.";
    case 'library_read_only':
      return path === null
        ? 'The library is read-only.'
        : `Melofon may not change this folder or file: ${path}`;
    case 'file_changed':
      return `This is another file now: ${path}`;
    case 'file_missing':
      return `This file is gone: ${path}`;
    case 'file_exists':
      return `There is another file or folder with this name: ${path}`;
    case 'links_unsupported':
      return "This library's disk does not support hard links, which Melofon needs to move files without a risk.";
    case 'folder_access':
      return "New folders can't get the owner, group and permissions of the old ones. Other programs may not be able to read the music there.";
    case 'suggestion_changed':
      return 'The tags or files are different now. If other names fit, Melofon suggests them.';
    case 'failed':
      return 'See the server log for details.';
  }
}

export function relocationText(
  { state, wanted }: Pick<Relocation, 'state' | 'wanted'>,
  problem: RelocationProblem,
): string {
  const outcome = state === 'moving'
    ? 'Not finished yet. Melofon tries it again. Every song is where the library shows it.'
    : wanted === 'new'
    ? 'Nothing was moved.'
    : 'Not undone. The files stay where they are.';
  return `${outcome} ${reason(problem)}`;
}
