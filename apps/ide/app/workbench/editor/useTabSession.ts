import { createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'
import type { IdeTab } from './ideTabs'
import type { TabHost, TabInstance } from './tabHost'

/** Only the currently displayed tab may create a session after its feature loads. */
export function useTabSession(
  tab: () => IdeTab | null,
  host: TabHost,
  resolveTab?: (published: IdeTab) => IdeTab | null
) {
  const [acquired, setAcquired] = createSignal<TabInstance | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [attempt, setAttempt] = createSignal(0)
  const selection = createMemo(
    () => {
      const published = tab()
      const currentTab = published && (resolveTab ? resolveTab(published) : published)
      return {
        tab: currentTab,
        identity: currentTab && host.identity(currentTab),
        definition: host.definitionRevision(),
        attempt: attempt()
      }
    },
    {
      equals: (before, next) =>
        before?.tab === next.tab &&
        before.identity === next.identity &&
        before.definition === next.definition &&
        before.attempt === next.attempt
    }
  )

  createEffect(selection, ({ tab }) =>
    untrack(() => {
      let cancelled = false
      setAcquired(null)
      setError(null)
      if (!tab) return
      const acquire = () => {
        if (cancelled) return
        try {
          setAcquired(host.acquire(tab))
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      }
      if (host.isPrepared(tab)) acquire()
      else
        void host
          .prepare(tab)
          .then(isCurrent => {
            if (cancelled) return
            if (isCurrent()) acquire()
            else setError('Editor tab closed while loading.')
          })
          .catch((cause: unknown) => {
            if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause))
          })
      return () => {
        cancelled = true
      }
    })
  )
  // Most tabs were open before. Their sessions are there along with the tab, so nothing has to
  // show for a moment that there is none.
  const session = createMemo(() => {
    acquired()
    const { tab } = selection()
    return tab && (host.get(tab.id, tab) ?? null)
  })
  const loading = createMemo(() => !!selection().tab && !session() && !error())
  return {
    session,
    loading,
    error,
    retry: () => {
      setAttempt(value => value + 1)
    }
  }
}
