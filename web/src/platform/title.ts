export function createTitle(document: { title: string }) {
  return function setTitle(screen?: string): void {
    document.title = screen ? `${screen} - Melofon` : 'Melofon';
  };
}
