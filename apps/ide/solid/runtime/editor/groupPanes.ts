import {
  createEffect,
  createMemo,
  createSignal,
  mapArray,
  setContext,
  untrack
} from '@solidjs/signals'
import { ViewShown, whileShown } from '@salplabs/ui'
import type { IdeTab } from '~/workbench/editor/ideTabs'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import type { EditorPane } from '~/workbench/editor/editorPane'
import { editorCatalog } from '~/workbench/editor/editorCatalog'
import { viewBytes, type KeptStudios } from './keptStudios'
import { createEditorPane, type EditorPaneInput } from './pane'

export type GroupStudio = {
  id: string
  pane(): EditorPane | null
  isShown(): boolean
  /** Tells the studio which element it is in. */
  setView(view: HTMLElement): void
}
type GroupPanesInput = Omit<EditorPaneInput, 'isShown'> & {
  /** The tabs of this group as published. All else asks the plain state, which nothing can follow. */
  tabIds(): readonly string[]
  /** The tab with this ID if it is open in this group, whether or not it shows. */
  openTabNow(id: string): IdeTab | undefined
  /** Shared by all groups of the window. */
  keptStudios: KeptStudios
}

/**
 * The panes of a group. All tabs share one, except for studios, the editors whose code loads on
 * first use. Each has its own. If the editor has `heldBytes`, its pane stays built while another tab
 * shows, as long as `keptStudios` has room. Meanwhile it takes in nothing from outside and opens
 * nothing: shared values hold still for everything below `ViewShown`, see `heldWhileHidden`. Its
 * components read `ViewShown` to stop what moves, and `onViewHidden` drops open questions.
 */
export function createGroupPanes(input: GroupPanesInput) {
  const studioTab = createMemo(() =>
    input.tab && editorCatalog().isStudio(input.tab.kind) ? input.tab : null
  )
  const shared = createEditorPane({
    get tab() {
      return studioTab() ? null : input.tab
    },
    session: {
      ...input.session,
      session: () => (studioTab() ? null : input.session.session()),
      loading: () => !studioTab() && input.session.loading(),
      error: () => (studioTab() ? null : input.session.error())
    },
    get services() {
      return input.services
    },
    get actions() {
      return input.actions
    },
    tabHost: input.tabHost,
    isCurrentTab: input.isCurrentTab
  })
  const [kept, setKept] = createSignal<readonly string[]>((before = []) => {
    const shown = studioTab()?.id
    const open = before.filter(
      id =>
        id !== shown &&
        // Follows a tab that closes or leaves the group while another one shows.
        input.tabIds().includes(id) &&
        !!input.openTabNow(id)
    )
    return shown ? [shown, ...open] : open
  })
  const studios = mapArray(kept, id => {
    const isShown = createMemo(() => studioTab()?.id === id)
    setContext(ViewShown, isShown)
    const tab = whileShown(() => input.tab, isShown)
    const services = whileShown(() => input.services, isShown)
    const actions = whileShown(() => input.actions, isShown)
    const editor = createEditorPane({
      get tab() {
        return tab()
      },
      session: { ...input.session, session: whileShown(input.session.session, isShown) },
      get services() {
        return services()
      },
      get actions() {
        return actions()
      },
      tabHost: input.tabHost,
      isCurrentTab: tab => input.openTabNow(tab.id) === tab,
      isShown
    })
    const { handleNow } = editor
    let view: HTMLElement | undefined
    const hasPendingEditsNow = () => untrack(() => handleNow()?.hasPendingEdits?.())
    /** Closes the studio unless it shows again or still has edits that the document doesn't take. */
    const close = async () => {
      if (hasPendingEditsNow()) await handleNow()?.flush?.()
      if (!untrack(isShown) && !hasPendingEditsNow())
        setKept(kept => kept.filter(other => other !== id))
    }
    createEffect(isShown, shown => {
      // Saving copies the state of the tab, so it has to be there when the studio leaves.
      if (shown) return () => void untrack(() => handleNow()?.persistTransientState?.())
      // A field hands over what was typed when it loses the focus. A hidden one may never do that.
      const focused = document.activeElement
      if (focused instanceof HTMLElement && view?.contains(focused)) focused.blur()
      const drop = () => void close().catch(console.error)
      const handle = handleNow()
      // While the editor loads, nobody knows yet whether it can stay.
      if (handle && !untrack(() => handle.heldBytes)) return drop()
      // As when it closes, so that the document has the edits when another tab saves it.
      if (hasPendingEditsNow()) void Promise.resolve(handle?.flush?.()).catch(console.error)
      const bytes = (view ? viewBytes(view) : 0) + untrack(() => handle?.heldBytes?.() ?? 0)
      return input.keptStudios.hide(bytes, drop)
    })
    return {
      id,
      pane: editor.pane,
      isShown,
      setView: (element: HTMLElement) => void (view = element),
      editor
    }
  })
  // Published in an effect, so a studio that closes has saved before its elements leave.
  const [published, publish] = createSignal<readonly GroupStudio[]>([], { ownedWrite: true })
  createEffect(studios, studios => void publish(studios))
  return {
    /** The pane of all tabs without one of their own. Empty while a studio shows. */
    shared,
    studios: published,
    /** The pane of the tab that shows. */
    shown: createMemo(() => studios().find(studio => studio.isShown())?.editor ?? shared),
    /** The editors that are built but don't show, by their tab. For commands. */
    hiddenNow: () =>
      untrack(() => {
        const hidden = new Map<string, EditorPaneHandle>()
        for (const { id, isShown, editor } of studios()) {
          const handle = isShown() ? null : editor.handleNow()
          if (handle) hidden.set(id, handle)
        }
        return hidden
      })
  }
}
