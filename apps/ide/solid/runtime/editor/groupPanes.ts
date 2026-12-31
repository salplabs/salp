import { createEffect, createMemo, createSignal, mapArray, untrack } from '@solidjs/signals'
import type { IdeTab } from '~/workbench/editor/ideTabs'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import type { TabHost } from '~/workbench/editor/tabHost'
import type { NativePane } from '../../editor/nativePane'
import type { EditorPaneBinding } from './group'
import { createWorkbenchPane, type WorkbenchPaneInput } from './pane'

/** Editors that take longer to build than a frame. */
const STUDIOS: ReadonlySet<string> = new Set([
  'image',
  'structure',
  'world',
  'model-edit',
  'particle-edit',
  'dialogue',
  'json-form'
])
/** The studio that shows, and the one before it for the way back. */
const KEPT_STUDIOS = 2

export type GroupStudio = {
  id: string
  pane(): NativePane | null
  isShown(): boolean
}
/** What the panes of a group borrow from it. */
export type GroupBinding = EditorPaneBinding & {
  showStudios(studios: readonly GroupStudio[]): void
}
type GroupPanesInput = Omit<WorkbenchPaneInput, 'binding'> & {
  /** The tabs of this group as published. All else asks the plain state, which nothing can follow. */
  tabIds(): readonly string[]
  currentTabs(): readonly IdeTab[]
  /** Whether a tab is open in this group, whether or not it shows. */
  isOpenTab(tab: IdeTab, host: TabHost): boolean
  binding: GroupBinding
}

/**
 * The panes of a group. All tabs share one, except for studios: each has its own, and the last one
 * stays built while another tab shows. Meanwhile it takes in nothing from outside and opens nothing.
 * Its components read `ViewShown` to stop what moves, and `onViewHidden` drops open questions.
 */
export function createGroupPanes(input: GroupPanesInput) {
  const studioTab = createMemo(() => (input.tab && STUDIOS.has(input.tab.kind) ? input.tab : null))
  const shared = createWorkbenchPane({
    get tab() {
      return studioTab() ? null : input.tab
    },
    get focused() {
      return input.focused
    },
    get services() {
      return input.services
    },
    get actions() {
      return input.actions
    },
    get tabHost() {
      return input.tabHost
    },
    currentTabs: input.currentTabs,
    isCurrentTab: input.isCurrentTab,
    binding: input.binding
  })
  const kept = createMemo<readonly string[]>((before = []) => {
    const shown = studioTab()?.id
    const open = before.filter(
      id =>
        id !== shown &&
        // Follows a tab that closes or leaves the group while another one shows.
        input.tabIds().includes(id) &&
        input.currentTabs().some(tab => tab.id === id && input.isOpenTab(tab, input.tabHost))
    )
    return (shown ? [shown, ...open] : open).slice(0, KEPT_STUDIOS)
  })
  const studios = mapArray(kept, id => {
    const isShown = createMemo(() => studioTab()?.id === id)
    /** What the group says is about the tab that shows. */
    const whileShown = <T>(read: () => T) =>
      createMemo<T>(held => (held === undefined || isShown() ? read() : held))
    const tab = whileShown(() => input.tab)
    const services = whileShown(() => input.services)
    const actions = whileShown(() => input.actions)
    const [pane, showPane] = createSignal<NativePane | null>(null, { ownedWrite: true })
    const handle = createWorkbenchPane({
      get tab() {
        return tab()
      },
      get focused() {
        return isShown() && input.focused
      },
      get services() {
        return services()
      },
      get actions() {
        return actions()
      },
      get tabHost() {
        return input.tabHost
      },
      currentTabs: input.currentTabs,
      isCurrentTab: input.isOpenTab,
      isShown,
      binding: { ...input.binding, showPane: value => void showPane(value) }
    })
    // Saving copies the state of the tab, so it has to be there when the studio leaves.
    createEffect(isShown, shown => {
      if (shown) return () => void untrack(() => handle.persistTransientState?.())
    })
    return { id, pane, isShown, handle }
  })
  createEffect(studios, studios => {
    input.binding.showStudios(studios)
  })
  return createMemo<EditorPaneHandle>(
    () => studios().find(studio => studio.isShown())?.handle ?? shared
  )
}
