import { createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'
import type { IdeTab } from './ideTabs'
import type { TabHost, TabInstance } from './tabHost'

/** Only the currently displayed tab may create a session after its feature loads. */
export function useTabSession(
  tab: () => IdeTab | null,
  host: () => TabHost,
  resolveTab?: (published: IdeTab) => IdeTab | null
) {
  const [acquired, setAcquired] = createSignal<TabInstance | null>(null)
  const hosts = new WeakMap<TabInstance, TabHost>()
  const [preparing, setPreparing] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const attempt = createSignal(0)
  const selection = createMemo(
    () => {
      const published = tab(),
        currentHost = host()
      const currentTab = published && (resolveTab ? resolveTab(published) : published)
      return {
        tab: currentTab,
        host: currentHost,
        identity: currentTab && currentHost.identity(currentTab),
        definition: currentHost.definitionRevision(),
        attempt: attempt[0]()
      }
    },
    {
      equals: (before, next) =>
        before?.tab === next.tab &&
        before.host === next.host &&
        before.identity === next.identity &&
        before.definition === next.definition &&
        before.attempt === next.attempt
    }
  )

  createEffect(selection, ({ tab, host }) =>
    untrack(() => {
      let cancelled = false
      setAcquired(null)
      setError(null)
      setPreparing(false)
      if (!tab) return
      const acquire = () => {
        if (cancelled) return
        try {
          const current = host.acquire(tab)
          hosts.set(current, host)
          setAcquired(current)
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      }
      if (host.hasDefinition(tab.kind)) acquire()
      else {
        setPreparing(true)
        void host
          .prepare(tab)
          .then(isCurrent => {
            if (!cancelled && isCurrent()) acquire()
          })
          .catch((cause: unknown) => {
            if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause))
          })
          .finally(() => {
            if (!cancelled) setPreparing(false)
          })
      }
      return () => {
        cancelled = true
      }
    })
  )
  // Most tabs were open before. Their sessions are there along with the tab, so nothing has to
  // show for a moment that there is none.
  const session = createMemo(() => {
    acquired()
    const { tab, host } = selection()
    const current = tab && host.get(tab.id, tab)
    if (!current) return null
    hosts.set(current, host)
    return current
  })
  const loading = createMemo(() => preparing() || (!!selection().tab && !session() && !error()))
  return {
    session,
    loading,
    error,
    hostFor: (current: TabInstance) => hosts.get(current),
    retry: () => {
      attempt[1](value => value + 1)
    }
  }
}
