import {
  type EditorActionAdapter,
  type EditorSessionFactoryContext,
  type SessionDefinition
} from '~/workbench/editor/editorDefinitions'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { createRuntimeLocalActionGroups } from '~/workbench/editor/localActionSources'
import { createJsonFormActionGroups } from '../jsonFormActions'
import {
  jsonFormViewState,
  writeJsonFormViewState,
  type JsonFormViewState
} from '../jsonFormViewState'
import { type IdeJsonFormTab } from '../jsonFormContracts'
import { createEffect, getContext, onCleanup, untrack } from '@solidjs/signals'
import { ViewShown } from '@salplabs/ui'
import { JsonPane } from '../jsonPane'
import { type PaneContent, type PaneFor } from '~/workbench/editor/paneInput'
import { waitForText } from '~/workbench/codeEditor/waitForText'
import { codeOptionsOf } from './codeOptions'
import { jsonRowCommandForKey } from './rowCommands'
import { editorParts } from '~/workbench/editor/defineEditor'
import { JsonVisualEditor } from './JsonVisualEditor'

function createJsonFormSession(context: EditorSessionFactoryContext<IdeJsonFormTab>) {
  const { sourceResource, services } = createSessionTools(context)
  const source = sourceResource(context.tab.path)
  return { resources: [source], context: { listFiles: services.listFiles } }
}

export const jsonFormActionAdapter: EditorActionAdapter<JsonFormViewState> = {
  getState: viewState => jsonFormViewState(viewState),
  writeState: (viewState, state) =>
    writeJsonFormViewState(viewState, jsonFormViewState({ jsonForm: state })),
  createSettingsGroups: () => createJsonFormActionGroups({}),
  createGroups: context => [
    ...createJsonFormActionGroups(context.pane?.()?.capabilities?.jsonForm ?? {}),
    ...createRuntimeLocalActionGroups(context)
  ]
}

/** The Visual Editor: a schema-driven form over any JSON document. */
export const jsonFormSessionDefinition = {
  kind: 'json-form',
  createViewState: () => ({}),
  createSession: createJsonFormSession,
  actionAdapter: jsonFormActionAdapter
} satisfies SessionDefinition<IdeJsonFormTab>

/** The pane for forms. It works on the document of the session, and owns nothing of it. */
export function jsonFormPane(
  pane: PaneFor<typeof jsonFormSessionDefinition>
): PaneContent<JsonPane> {
  const { session, key } = pane
  const { path: filePath } = session.tab
  const source = session.resources[0]!
  const isShown = getContext(ViewShown)
  return {
    isReady: () => waitForText(source, key) ?? true,
    open() {
      const { listFiles } = session.context ?? {}
      const form = new JsonPane({
        identity: key,
        filePath,
        source,
        viewState: untrack(pane.context).viewState,
        commandForKey: jsonRowCommandForKey,
        codeOptions: () => codeOptionsOf(pane),
        openSource: position => pane.emit({ type: 'open-source', path: filePath, position }),
        openFile: path => pane.emit({ type: 'open-path', path }),
        listFiles,
        saveState: state => pane.emit({ type: 'state-change', state })
      })
      const readState = () => {
        const state = {}
        writeJsonFormViewState(state, form.state())
        return state
      }
      let stopSaving: (() => void) | undefined
      pane.connect(form.handle)
      onCleanup(() => {
        stopSaving?.()
        form.dispose()
      })
      createEffect(
        () => ({ ...pane.context(), isShown: isShown() }),
        ({ isShown, readonly, lspConnection, lspClient, lspUri }) =>
          untrack(() => {
            if (!isShown) {
              // This stores the state once more. A paused form doesn't follow the file, so later its
              // rows can stand for other entries.
              stopSaving?.()
              stopSaving = undefined
              return form.pause()
            }
            form.resume()
            // Moving around in the form saves nothing. Whoever stores the tab asks for its state.
            stopSaving ??= session.connectViewState?.(readState)
            form.setReadonly(readonly)
            form.connect({ connection: lspConnection, client: lspClient, uri: lspUri })
          })
      )
      return form
    }
  }
}

export const jsonFormParts = editorParts({
  session: jsonFormSessionDefinition,
  createPane: jsonFormPane,
  component: JsonVisualEditor
})
