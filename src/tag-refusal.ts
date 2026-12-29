// Why a file keeps its tags. The writer finds out that a save would damage a
// file; these only put into words what in that file it could not keep.

/** Raised whenever the writer can save files which it refused before. */
export const tagWriterVersion = 4;

const refusals = {
  ape_tag: 'Its APE tag is damaged, or of a kind that cannot be saved.',
  tags_disagree: 'It has two tags that say different things here.',
  cut_end:
    'It ends in the middle of its sound data, and Melofon would not recognize it after saving.',
  old_end:
    'It has an old tag (ID3v1) behind its sound. Melofon would not recognize the song if that changed.',
  id3v22:
    'Its tag has an old version (ID3v2.2), and parts of it cannot be saved without loss.',
  wav_tags: 'Its tags are damaged, or there are two of a kind.',
  wav_text:
    'Its old kind of tag (INFO) has letters that cannot be read, or cannot hold several values.',
  wav_size:
    'It is a large kind of WAV file, or its size is not what the file itself says.',
  chapters: 'Its chapters have pictures or links that saving would remove.',
  unknown_data:
    'It has a second tag, or data beside its tags, that Melofon does not know.',
  unrelated_tag: 'Saving would alter an unrelated tag.',
  empty_tag: 'One of its tags is empty, and Undo could not bring that back.',
  audio: 'Saving would alter its audio data.',
  damaged_tags: 'Its tags are damaged.',
  unsupported: 'Melofon cannot write tags into this kind of file.',
  not_a_file: 'It is a link or a folder now.',
} as const;
export type TagRefusal = keyof typeof refusals;

/** Saving this file would damage it. Trying again gives the same answer. */
export class TagWriteRefusedError extends Error {
  override name = 'TagWriteRefusedError';
  constructor(message: string, readonly reason: TagRefusal, cause?: unknown) {
    super(message, { cause });
  }
}

/** For a list of files which can't be changed. */
export function tagRefusalReason(reason: TagRefusal): string {
  return refusals[reason];
}

export function tagRefusalText(reason: TagRefusal): string {
  return `The file was not changed. ${refusals[reason]}`;
}

/** The change as answers about files name it. */
export const fieldsChange = (fixHash: string) => `fields:${fixHash}`;

/** Known before anything is queued: this file can't take the change. */
export class SaveRefusedError extends Error {
  override name = 'SaveRefusedError';
  readonly code = 'file_refused';
  constructor(reason: TagRefusal) {
    super(tagRefusalText(reason));
  }
}

/** A job keeps its error as text, so the reason travels in that text. */
export function markTagRefusal(message: string, reason: TagRefusal): string {
  return `${message} [${reason}]`;
}

export function markedTagRefusal(
  text: string | null | undefined,
): TagRefusal | undefined {
  const reason = /\[([a-z0-9_]+)\]$/.exec(text ?? '')?.[1];
  return reason !== undefined && Object.hasOwn(refusals, reason)
    ? reason as TagRefusal
    : undefined;
}

/** Name the most telling fact about a file whose other tags did not survive. */
export function lostTagReason(
  file: { format: string; tags: readonly string[]; lostChapters: boolean },
): TagRefusal {
  if (file.tags.includes('ID3v2.2')) return 'id3v22';
  return file.lostChapters ? 'chapters' : 'unrelated_tag';
}
