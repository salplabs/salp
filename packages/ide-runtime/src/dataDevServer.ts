import { useBedrockDataServer } from './bedrockDataShare'

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])
/** Between tries while `salp data dev` is not running. */
const RETRY_MS = 1_000

/** The `?data=` address of `salp data dev`. Only this computer may provide data. */
export function dataServerFromQuery(search: string): string | undefined {
  const address = new URLSearchParams(search).get('data')
  if (!address || !URL.canParse(address)) return undefined
  const { protocol, hostname, origin } = new URL(address)
  return protocol === 'http:' && LOOPBACK.has(hostname) ? origin : undefined
}

/**
 * Take Salp's data from `salp data dev`, and call `reload` once it changed.
 * Returns a function that stops waiting for changes.
 */
export function followDataServer(server: string, reload: () => void): () => void {
  useBedrockDataServer(server)
  const stopped = new AbortController()
  void (async () => {
    let known: number | undefined
    while (!stopped.signal.aborted) {
      try {
        const after = known === undefined ? '' : `?after=${known}`
        const response = await fetch(`${server}/revision${after}`, {
          cache: 'no-store',
          signal: stopped.signal
        })
        if (!response.ok) throw new Error(`Status ${response.status}`)
        const revision: number = await response.json()
        if (known !== undefined && revision !== known) return reload()
        known = revision
      } catch {
        await new Promise(resolve => setTimeout(resolve, RETRY_MS))
      }
    }
  })()
  return () => stopped.abort()
}
