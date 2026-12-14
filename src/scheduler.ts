// Only run this after the entire group has passed authorization. Callers
// commit the results in request order, including read-window deduplication.
export async function parallelReads<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>,
  signal: AbortSignal,
) {
  const results: R[] = new Array(items.length);
  let next = 0,
    failed = false;
  async function worker() {
    while (!failed && next < items.length) {
      signal.throwIfAborted();
      const index = next++;
      try {
        results[index] = await work(items[index]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }
  const settled = await Promise.allSettled(Array.from({ length: Math.min(items.length, 3) }, worker));
  signal.throwIfAborted();
  for (const item of settled) if (item.status === "rejected") throw item.reason;
  return results;
}
