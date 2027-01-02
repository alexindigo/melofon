/** The names of the private copies which a save makes. */
export async function privateCopies(
  run: () => Promise<void>,
): Promise<string[]> {
  const { makeTempFile } = Deno, names: string[] = [];
  Deno.makeTempFile = async (options) => {
    const path = await makeTempFile(options);
    names.push(path.slice(path.lastIndexOf('/') + 1));
    return path;
  };
  try {
    await run();
  } finally {
    Deno.makeTempFile = makeTempFile;
  }
  return names;
}
