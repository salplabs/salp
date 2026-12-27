/** Bounded reads; drain admitted work before returning a failure. */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  read: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  let failed = false
  let failure: unknown
  await Promise.all(
    Array.from({ length: Math.min(items.length, Math.max(1, limit)) }, async () => {
      while (!failed && next < items.length) {
        const index = next++
        try {
          results[index] = await read(items[index]!, index)
        } catch (cause) {
          if (!failed) {
            failed = true
            failure = cause
          }
        }
      }
    })
  )
  if (failed) throw failure
  return results
}
