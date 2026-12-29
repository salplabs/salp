import { createMemo, createStore, snapshot, untrack, type NoFn } from '@solidjs/signals'

import type { SidebarHost } from '~/shared/sidebarHost'
import {
  panelDraftKey,
  panelDrafts,
  validatePanelDraft,
  type PanelDraft
} from '../../sidebar/panelDrafts'

/** What a panel remembers for each project, such as its filter. Another project brings its own. */
export function createPanelDraft<T extends PanelDraft>(
  host: Pick<SidebarHost, 'fs' | 'projectKey'>,
  pane: string,
  defaults: T
) {
  const key = createMemo(() =>
    host.fs && host.projectKey ? panelDraftKey(host.projectKey, pane) : null
  )
  const [draft, set] = createStore<T>(
    draft => {
      const at = key()
      Object.assign(draft, defaults, at && validatePanelDraft(defaults, panelDrafts().load(at)))
    },
    { ...defaults } as NoFn<T>
  )
  function update(patch: Partial<T>) {
    const at = untrack(key)
    set(draft => {
      Object.assign(draft, patch)
      if (at) panelDrafts().save(at, snapshot(draft) as T)
    })
  }
  return [draft, update] as const
}
