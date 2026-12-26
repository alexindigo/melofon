// Media libraries describe the file they read, including names of its tags, and
// their messages do not say which file they mean. While a private song is being
// read, keep every such message's text out of the log.
let holders = 0;

export function holdDiagnostics(): () => void {
  let held = true;
  holders++;
  return () => {
    if (held) holders--;
    held = false;
  };
}

export function publicDiagnostic<T>(value: T): T | string {
  return holders ? 'Withheld while cleaning a private song' : value;
}
