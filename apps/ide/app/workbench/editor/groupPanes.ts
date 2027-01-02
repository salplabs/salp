import { createEffect, createMemo, createSignal, mapArray, setContext } from '@solidjs/signals'
import { ViewShown, whileShown } from '@salplabs/ui'
import type { EditorTab } from '~/workbench/tabs/editorTabs'
import type { EditorPane } from './editorPane'
import type { EditorCatalog } from './editorCatalog'
import type { KeptStudios } from './keptStudios'
import { createEditorPane, type EditorPaneInput } from './pane'

type GroupStudio = {
  id: string
  pane(): EditorPane | null
  isShown(): boolean
  /** Tells the studio which element it is in. */
  setView(view: HTMLElement): void
}
type GroupPanesInput = Omit<EditorPaneInput, 'isShown' | 'editors'> & {
  editors: Pick<EditorCatalog, 'parts' | 'paneLifetime'>
  /** The tabs of this group as published. All else asks the plain state, which nothing can follow. */
  tabIds(): readonly string[]
  /** The tab with this ID if it is open in this group, whether or not it shows. */
  openTabNow(id: string): EditorTab | undefined
  /** Shared by all groups of the window. */
  keptStudios: KeptStudios
}

// A studio has its own pane. Freeze its inputs while hidden so only commands see new values.
export function createGroupPanes(input: GroupPanesInput) {
  const studioTab = createMemo(() =>
    input.tab && input.editors.paneLifetime(input.tab.kind) !== 'shared' ? input.tab : null
  )
  const shared = createEditorPane({
    editors: input.editors,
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
      editors: input.editors,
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
    const setView = input.keptStudios.track({
      isShown,
      isConnected: () => editor.handle() !== null,
      handleNow: editor.handleNow,
      keep: () => input.editors.paneLifetime(tab()?.kind ?? '') === 'keep',
      close: () => setKept(kept => kept.filter(other => other !== id))
    })
    return {
      id,
      pane: editor.pane,
      isShown,
      setView,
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
    shown: createMemo(() => studios().find(studio => studio.isShown())?.editor ?? shared)
  }
}
