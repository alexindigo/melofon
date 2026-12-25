/** Bound a fixture wait that has no built-in deadline. */
export async function waitForBrowser<T>(
  description: string,
  pending: Promise<T>,
  ms = 20_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new DOMException(
              `Browser timeout waiting for ${description}`,
              'TimeoutError',
            ),
          );
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The injected fixtures use the same guard in the renderer. A held response
// can span several CDP commands, so give it a longer deadline than an observation.
export const browserHold =
  `(description, pending) => (${waitForBrowser.toString()})(description, pending, 60_000)`;
