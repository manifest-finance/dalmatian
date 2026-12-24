/** The write had not finished when its time ran out. Named, because the callers log an error's name and not its text. */
export class TimedOut extends Error {
  override name = "TimedOut";
}

/**
 * Runs a write that nothing may fail or wait long for: resolves within `ms`, never rejects. Returns why it did not
 * finish, or null. A write that is only slow may still land after this resolves.
 */
export async function bestEffort(write: () => Promise<unknown>, ms: number): Promise<Error | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Error>((resolve) => {
    timer = setTimeout(() => resolve(new TimedOut(`not finished after ${ms} ms`)), ms);
  });
  const done = (async () => {
    try {
      await write();
      return null;
    } catch (e) {
      return e instanceof Error ? e : new Error(String(e));
    }
  })();
  try {
    return await Promise.race([done, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
