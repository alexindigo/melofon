interface CopyField {
  value: string;
  readOnly: boolean;
  className: string;
  tabIndex: number;
  setAttribute(key: string, value: string): void;
  select(): void;
  remove(): void;
}

interface CopyDocument<Field extends CopyField> {
  activeElement: unknown;
  body: { append(field: Field): void };
  createElement(tag: 'textarea'): Field;
  execCommand(command: 'copy'): boolean;
}

function copyTarget<Field extends CopyField>(
  document: CopyDocument<Field>,
  previous: unknown,
) {
  // The rest of the document is inert while a modal dialog is open.
  if (
    previous && typeof previous === 'object' && 'closest' in previous &&
    typeof previous.closest === 'function'
  ) {
    const modal: { append(field: Field): void } | null = previous.closest(
      'dialog:modal',
    );
    if (modal) return modal;
  }
  return document.body;
}

function isFocusable(
  value: unknown,
): value is { focus(options: { preventScroll: boolean }): void } {
  return value !== null && typeof value === 'object' && 'focus' in value &&
    typeof value.focus === 'function';
}

/** Browser text selection is required for copy on insecure origins. */
export function copyWithSelection<Field extends CopyField>(
  document: CopyDocument<Field>,
  text: string,
): boolean {
  const previous = document.activeElement;
  const field = document.createElement('textarea');
  field.value = text;
  field.className = 'clipboard-source';
  field.readOnly = true;
  field.tabIndex = -1;
  field.setAttribute('aria-label', 'Text to copy');
  copyTarget(document, previous).append(field);
  try {
    field.select();
    return document.execCommand('copy');
  } finally {
    field.remove();
    if (isFocusable(previous)) previous.focus({ preventScroll: true });
  }
}

export function createClipboard<Field extends CopyField>(ports: {
  clipboard: () => { writeText(text: string): Promise<void> } | undefined;
  document: CopyDocument<Field>;
}) {
  return async function copy(text: string): Promise<boolean> {
    try {
      const clipboard = ports.clipboard();
      if (clipboard) {
        await clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall back when a browser provides the API but denies this write.
    }
    try {
      return copyWithSelection(ports.document, text);
    } catch {
      return false;
    }
  };
}
