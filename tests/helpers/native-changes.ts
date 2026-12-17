// Normal prepared shards require native coverage regardless of checkout state.
// Staged mode and ad-hoc runs use their respective Git change lists.
type GitResult = { ok: boolean; stdout: string };

export function nativeChanged(
  r: GitResult,
  required = false,
): boolean {
  if (required || !r.ok) return true;
  return r.stdout.split('\n').some((line) =>
    line.slice(3).startsWith('helper/raop/')
  );
}

export function stagedNativeChanged(r: GitResult, required = false): boolean {
  if (required || !r.ok) return true;
  const separator = r.stdout.includes('\0') ? '\0' : '\n';
  return r.stdout.split(separator).some((path) =>
    path.startsWith('helper/raop/')
  );
}

export async function resolveNativeChanged(
  env: { MELOFON_CHANGED?: string; MELOFON_NATIVE_TESTS?: string },
  runStatus: () => Promise<GitResult>,
  runStaged: () => Promise<GitResult>,
): Promise<boolean> {
  const required = env.MELOFON_NATIVE_TESTS === '1';
  return env.MELOFON_CHANGED === 'staged'
    ? stagedNativeChanged(await runStaged(), required)
    : nativeChanged(await runStatus(), required);
}

async function gitChanges(args: string[]): Promise<GitResult> {
  try {
    const out = await new Deno.Command('git', {
      args,
      cwd: new URL('../../', import.meta.url),
      stdout: 'piped',
      stderr: 'null',
    }).output();
    return { ok: out.success, stdout: new TextDecoder().decode(out.stdout) };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function gitStatus(): Promise<GitResult> {
  return gitChanges([
    'status',
    '--porcelain',
    '--untracked-files=all',
    '--',
    'helper/raop',
  ]);
}

async function gitStaged(): Promise<GitResult> {
  // A linked worktree's Git metadata may be outside the container mount.
  const changesFile = Deno.env.get('MELOFON_STAGED_CHANGES_FILE');
  if (!changesFile) {
    return gitChanges([
      'diff',
      '--cached',
      '--name-only',
      '-z',
      '--',
      'helper/raop',
    ]);
  }
  try {
    return { ok: true, stdout: await Deno.readTextFile(changesFile) };
  } catch {
    return { ok: false, stdout: '' };
  }
}

export const NATIVE_CHANGED = await resolveNativeChanged(
  {
    MELOFON_CHANGED: Deno.env.get('MELOFON_CHANGED'),
    MELOFON_NATIVE_TESTS: Deno.env.get('MELOFON_NATIVE_TESTS'),
  },
  gitStatus,
  gitStaged,
);
