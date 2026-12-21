/** The grip owns a pointer only for as long as its entry owns the queue drag. */
export function queueDragPointer(ownsEntry: () => boolean) {
  let owner: number | undefined;

  function begin(pointerId: number, admit: () => boolean): boolean {
    if (!admit()) return false;
    owner = pointerId;
    return true;
  }

  function owns(pointerId: number): boolean {
    return owner === pointerId && ownsEntry();
  }

  function end(pointerId?: number): boolean {
    if (
      owner === undefined || (pointerId !== undefined && owner !== pointerId)
    ) {
      return false;
    }
    owner = undefined;
    return ownsEntry();
  }

  return { begin, owns, end };
}
