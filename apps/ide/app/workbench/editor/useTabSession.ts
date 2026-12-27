import { createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'
import type { IdeTab } from './ideTabs'
import type { TabHost, TabInstance } from './tabHost'

/** Only the currently displayed tab may create a session after its feature loads. */
export function useTabSession(
  tab: () => IdeTab | null,
  host: () => TabHost,
  resolveTab?: (published: IdeTab) => IdeTab | null
) {
  const session = createSignal<TabInstance | null>(null)
  const hosts = new WeakMap<TabInstance, TabHost>()
  const loading = createSignal(false)
  const error = createSignal<string | null>(null)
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
      session[1](null)
      error[1](null)
      loading[1](false)
      if (!tab) return
      const acquire = () => {
        if (cancelled) return
        try {
          const current = host.acquire(tab)
          hosts.set(current, host)
          session[1](current)
        } catch (cause) {
          error[1](cause instanceof Error ? cause.message : String(cause))
        }
      }
      if (host.hasDefinition(tab.kind)) acquire()
      else {
        loading[1](true)
        void host
          .prepare(tab)
          .then(isCurrent => {
            if (!cancelled && isCurrent()) acquire()
          })
          .catch((cause: unknown) => {
            if (!cancelled) error[1](cause instanceof Error ? cause.message : String(cause))
          })
          .finally(() => {
            if (!cancelled) loading[1](false)
          })
      }
      return () => {
        cancelled = true
      }
    })
  )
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
