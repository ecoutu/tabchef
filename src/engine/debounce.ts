/** Debounce with a max wait so continuous activity still fires. */
export function createDebounce(fn: () => void, waitMs: number, maxWaitMs: number): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let first = 0;
  return () => {
    const t = Date.now();
    if (timer === undefined) first = t;
    else clearTimeout(timer);
    timer = setTimeout(
      () => {
        timer = undefined;
        fn();
      },
      Math.max(0, Math.min(waitMs, first + maxWaitMs - t)),
    );
  };
}
