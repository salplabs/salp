import { createEffect, createMemo, createSignal, untrack, type Accessor } from '@solidjs/signals'
import type { EditorSession } from './editorDefinitions'
import type { IdeTab } from '~/workbench/tabs/ideTabs'
import type { TabHost } from './tabHost'

/** The session of a tab, or why there is none yet. */
export type TabSession = {
  session: Accessor<EditorSession | null>
  loading: Accessor<boolean>
  error: Accessor<string | null>
  /** Tries again after an error. */
  retry(): void
}

/** Acquires the session of the tab that shows, once its editor has loaded. */
export function useTabSession(
  tab: () => IdeTab | null,
  host: TabHost,
  resolveTab?: (published: IdeTab) => IdeTab | null
): TabSession {
  const [acquired, setAcquired] = createSignal<EditorSession | null>(null)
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
      host.closeReplaced(tab)
      const acquire = () => {
        if (cancelled) return
        try {
          setAcquired(host.acquire(tab))
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      }
      if (host.hasDefinition(tab.kind)) acquire()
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
