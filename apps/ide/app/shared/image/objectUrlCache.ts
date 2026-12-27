/**
 * Object URLs for byte arrays, one per array, with a bound: the least
 * recently used URL is revoked once more than `limit` are alive, and
 * `clear()` revokes the rest. Callers that keep showing a URL ask again,
 * which marks it used.
 */
type ObjectUrlCache = {
  url(bytes: Uint8Array, type?: string): string
  /** Revoke every URL; later calls start again. */
  clear(): void
  readonly size: number
}

export function createObjectUrlCache(
  limit = 256,
  api: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'> = URL
): ObjectUrlCache {
  // Insertion order is use order: a hit moves its entry to the end.
  const urls = new Map<Uint8Array, string>()
  return {
    url(bytes, type = 'image/png') {
      const existing = urls.get(bytes)
      if (existing) {
        urls.delete(bytes)
        urls.set(bytes, existing)
        return existing
      }
      const url = api.createObjectURL(new Blob([bytes as BlobPart], { type }))
      urls.set(bytes, url)
      while (urls.size > Math.max(1, limit)) {
        const [oldest, stale] = urls.entries().next().value!
        urls.delete(oldest)
        api.revokeObjectURL(stale)
      }
      return url
    },
    clear() {
      for (const url of urls.values()) api.revokeObjectURL(url)
      urls.clear()
    },
    get size() {
      return urls.size
    }
  }
}
