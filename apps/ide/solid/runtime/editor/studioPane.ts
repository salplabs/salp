import { createEffect, createMemo, createSignal, getOwner, untrack } from '@solidjs/signals'
import type { Owner } from '@solidjs/signals'
import { shallowEqual } from '~/utils/shallowEqual'
import { createLifetime } from '../../../app/runtime/owner'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import { rememberEditorPanels } from '../../../app/workbench/panels/editorPanelLayoutCache'
import type { FeaturePane } from '~/workbench/editor/editorPane'
import type { PaneAdapterInput } from '~/workbench/editor/paneInput'

/**
 * Creates a pane for each session that the editor group shows. `isReady` returns whether everything
 * the studio needs is available. `createModel` creates the props and commands of the studio.
 */
export function useStudioPane(
  input: PaneAdapterInput,
  renderer: string,
  isReady: (session: EditorSession) => boolean,
  createModel: (session: EditorSession, pane: StudioPane) => object
) {
  const [pane, setPane] = createSignal<FeaturePane | null>(null)
  const [handle, setHandle] = createSignal<EditorPaneHandle | null>(null)
  const parent = getOwner()
  const current = createMemo(
    () => {
      const session = input.session()
      return { key: input.key(), session: session && isReady(session) ? session : null }
    },
    { equals: shallowEqual }
  )
  createEffect(current, ({ key, session }) => {
    setPane(null)
    setHandle(null)
    if (!session) return
    const owner = createPaneOwner(input, session, key, setHandle, parent)
    const model = createModel(session, studioPane(input, session, owner))
    setPane({ type: 'feature', renderer, key, connectionId: Symbol(renderer), model })
    return () => {
      try {
        void owner.persistTransientState()
      } finally {
        owner.dispose()
      }
    }
  })
  return { pane, handle }
}

type StudioPane = ReturnType<typeof studioPane>

/**
 * The part of the model that all studios share. Once the pane is closed, `callbacks` returns
 * undefined and view state updates are ignored.
 */
function studioPane(
  input: PaneAdapterInput,
  session: EditorSession,
  owner: ReturnType<typeof createPaneOwner>
) {
  return {
    props: owner.props,
    callbacks: () => (owner.current() ? untrack(input.props) : undefined),
    commands: {
      isCurrent: owner.current,
      viewState: () => session.viewState,
      updateViewState(edit: (draft: Record<string, unknown>) => void) {
        if (owner.active) session.updateViewState?.(edit)
      },
      panelMemory: rememberEditorPanels(session),
      codeOptions() {
        const { lspClient, lspUri, fontSize, tabSize, indentSpaces } = input.context() ?? {}
        return { lspClient, lspUri, fontSize, tabSize, indentSpaces }
      },
      connect: owner.connect
    }
  }
}

/** Manages the connection and the props of one pane until it is disposed. */
export function createPaneOwner(
  input: PaneAdapterInput,
  session: EditorSession,
  key: string,
  publishHandle: (handle: EditorPaneHandle | null) => void,
  parent: Owner | null
) {
  const lifetime = createLifetime(parent)
  type Connection = { presentation: EditorPaneHandle; panels: EditorSession['panels'] }
  let connected: Connection | null = null
  // Only `dispose` sets this to false. A closing view can still save its state while its Solid
  // owner is being disposed.
  let active = true
  const current = () => untrack(() => active && input.isCurrent(session, key))
  return {
    get active() {
      return active
    },
    /**
     * The props that the host passes to this pane. The host can switch to another session while
     * this pane still saves its view. The pane keeps its last props then.
     */
    props<T extends object>(
      read: (previous?: T) => T,
      equals: (before: T, next: T) => boolean = shallowEqual
    ) {
      return lifetime.run(() =>
        createMemo<T>(
          previous => (previous && input.session() !== session ? previous : read(previous)),
          { equals }
        )
      )
    },
    current,
    connect(presentation: EditorPaneHandle, panels?: EditorSession['panels']) {
      if (!current()) return () => {}
      if (connected?.panels && session.panels === connected.panels) delete session.panels
      const connection = { presentation, panels }
      connected = connection
      publishHandle(presentation)
      if (panels) session.panels = panels
      return () => {
        if (connected !== connection) return
        connected = null
        publishHandle(null)
        if (panels && session.panels === panels) delete session.panels
      }
    },
    persistTransientState() {
      return connected?.presentation.persistTransientState?.()
    },
    dispose() {
      if (!active) return
      active = false
      const connection = connected
      connected = null
      if (connection?.panels && session.panels === connection.panels) delete session.panels
      lifetime.dispose()
    }
  }
}
