/** Write a requested browser receipt; fixtures own all unrequested scratch. */
export function writeBrowserProof(
  receipt: string | undefined,
  proof: unknown,
  write: (path: string, contents: string) => void = Deno.writeTextFileSync,
) {
  if (!receipt) return;
  write(receipt, JSON.stringify(proof, null, 2) + '\n');
}
