import { createSignal, type Accessor } from 'solid-js'
import type { DeviceExport, DevicePageState } from '@salpland/protocol'

/** What the page tells the user, from the latest state. */
export type SidecarStatus =
  | { kind: 'waiting' }
  | { kind: 'building'; since: number }
  | { kind: 'failed'; message: string; at: number }
  /** A device asked and Salp packages the latest build. */
  | { kind: 'preparing' }
  /** The export holds the latest build. */
  | { kind: 'current'; export: DeviceExport }
  /** A newer build than the export is ready to package. */
  | { kind: 'stale'; export: DeviceExport | null; at: number }

/** The page's status: builds come first, since they say whether the export is current. */
export function sidecarStatus(state: DevicePageState): SidecarStatus {
  const { build, export: exported } = state
  if (state.preparing) return { kind: 'preparing' }
  if (build?.phase === 'building') return { kind: 'building', since: build.at }
  if (build?.phase === 'failed')
    return { kind: 'failed', message: build.message ?? 'The build failed.', at: build.at }
  if (exported && (!build || exported.build === undefined || exported.build >= build.sequence))
    return { kind: 'current', export: exported }
  if (build) return { kind: 'stale', export: exported ?? null, at: build.at }
  return { kind: 'waiting' }
}

/** The link to the desktop app's archive at `index` of `exported`. */
export function fileHref(exported: DeviceExport, index: number): string {
  const name = exported.files[index]?.name ?? 'export'
  return `files/${index}/${encodeURIComponent(name)}`
}

export type SidecarConnection = {
  state: Accessor<DevicePageState | null>
  /** Whether the last request reached the desktop app. */
  online: Accessor<boolean>
  /** The server's clock minus this device's, so times read in the server's terms. */
  skew: Accessor<number>
  /** Ask for the latest build; it downloads once packaged. */
  prepare(): Promise<void>
  /** Whether this device asked and waits to download. */
  waiting: Accessor<boolean>
  dispose(): void
}

const RETRY_MS = 2_000
/**
 * Longer than the desktop app holds a long poll (20 s). A phone that sleeps,
 * or leaves the browser for Minecraft, can lose the answer without the
 * request ever failing; this gives up on it and asks again.
 */
const POLL_TIMEOUT_MS = 30_000

/**
 * Follow the desktop app's state with long polls: each answers when the
 * revision rises, or after a while with the same one.
 */
export function connectSidecar(
  options: {
    fetch?: typeof fetch
    download?: (href: string) => void
    /** How long one long poll may take before it's asked again. */
    timeout?: number
  } = {}
): SidecarConnection {
  const request = options.fetch ?? ((input, init) => fetch(input, init))
  const download =
    options.download ??
    ((href: string) => {
      location.href = href
    })
  const [state, setState] = createSignal<DevicePageState | null>(null)
  const [online, setOnline] = createSignal(true)
  const [skew, setSkew] = createSignal(0)
  const [waiting, setWaitingSignal] = createSignal(false)
  let disposed = false
  /** The long poll running now; aborting it with `resume` asks again at once. */
  let poll: AbortController | null = null
  let resumed = false
  const timeout = options.timeout ?? POLL_TIMEOUT_MS
  /** The page is back in front: what it shows may be old, so ask now. */
  const resume = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    resumed = true
    poll?.abort()
  }
  const events = [
    [globalThis.document, 'visibilitychange'],
    [globalThis.window, 'pageshow'],
    [globalThis.window, 'online']
  ] as const
  for (const [target, name] of events) target?.addEventListener(name, resume)
  // Signals publish on the next flush; the loop reads what it last accepted.
  let current = null as DevicePageState | null
  let asked = false
  const setWaiting = (value: boolean) => {
    asked = value
    setWaitingSignal(value)
  }

  const accept = (next: DevicePageState) => {
    // A long poll and a request can answer out of order; keep the newest.
    if (current && next.revision < current.revision) return
    const previous = current
    current = next
    setState(next)
    setSkew(next.now - Date.now())
    setOnline(true)
    if (!asked) return
    // The export this device asked for arrived: download it.
    const status = sidecarStatus(next)
    if (status.kind === 'current' && status.export.revision !== previous?.export?.revision) {
      setWaiting(false)
      if (status.export.files.length === 1) download(fileHref(status.export, 0))
    } else if (status.kind === 'failed' || (!next.preparing && next.problem)) setWaiting(false)
  }

  void (async () => {
    while (!disposed) {
      const after = (current as DevicePageState | null)?.revision
      const controller = new AbortController()
      poll = controller
      resumed = false
      const timer = setTimeout(() => controller.abort(), timeout)
      try {
        const response = await request(after === undefined ? 'state' : `state?after=${after}`, {
          cache: 'no-store',
          signal: controller.signal
        })
        if (!response.ok) throw new Error(`state answered ${response.status}`)
        accept((await response.json()) as DevicePageState)
      } catch {
        if (disposed) return
        // Back in front: ask again right away, without counting it a failure.
        if (resumed) continue
        // A poll that ran out of time lost its answer, or the app is gone.
        setOnline(false)
        if (controller.signal.aborted) continue
        await new Promise(resolve => setTimeout(resolve, RETRY_MS))
      } finally {
        clearTimeout(timer)
        poll = null
      }
    }
  })()

  return {
    state,
    online,
    skew,
    waiting,
    async prepare() {
      setWaiting(true)
      try {
        const response = await request('prepare', { method: 'POST', cache: 'no-store' })
        if (!response.ok) throw new Error(`prepare answered ${response.status}`)
        const next = (await response.json()) as DevicePageState
        accept(next)
        // Another device's request packaged it meanwhile: nothing to wait for.
        const status = sidecarStatus(next)
        if (asked && status.kind === 'current') {
          setWaiting(false)
          if (status.export.files.length === 1) download(fileHref(status.export, 0))
        }
      } catch {
        setWaiting(false)
        setOnline(false)
      }
    },
    dispose() {
      disposed = true
      for (const [target, name] of events) target?.removeEventListener(name, resume)
      poll?.abort()
    }
  }
}
