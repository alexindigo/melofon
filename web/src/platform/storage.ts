interface LocalStoragePort {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The getter can throw too, e.g. in a restricted browsing context. */
export function createStorage(getStorage: () => LocalStoragePort) {
  function read(key: string): string | null {
    try {
      return getStorage().getItem(`melofon.${key}`);
    } catch {
      return null;
    }
  }

  function write(key: string, value: string | null): void {
    try {
      const storage = getStorage();
      const path = `melofon.${key}`;
      if (value === null) storage.removeItem(path);
      else storage.setItem(path, value);
    } catch {
      // Storage is a startup hint, not a requirement for a live session.
    }
  }

  return { read, write };
}
