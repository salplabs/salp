import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import type { DocumentPane } from '~/workbench/studio/ui/documentEditor'
import type { EditorServices } from '~/workbench/resources/editorServices'
import { createRuntimeLocalActionGroups } from '~/workbench/editor/localActionSources'
import { createJsonFormActionGroups } from '../jsonFormActions'
import {
  jsonFormViewState,
  writeJsonFormViewState,
  type JsonFormViewState
} from '../jsonFormViewState'
import { type JsonFormTab } from '../jsonFormContracts'
import { createEffect, getContext, onCleanup, untrack } from '@solidjs/signals'
import { ViewShown } from '@salplabs/ui'
import { JsonPane } from '../jsonPane'
import { type PaneContent } from '~/workbench/editor/paneInput'
import { waitForText } from '~/workbench/codeEditor/waitForText'
import { codeOptionsOf } from './codeOptions'
import { jsonRowCommandForKey } from './rowCommands'
import { JsonVisualEditor } from './JsonVisualEditor'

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

/** The pane for forms. It works on the document of the session, and owns nothing of it. */
export function jsonFormPane(
  pane: DocumentPane<JsonFormTab, Pick<EditorServices, 'listFiles'>, JsonFormViewState>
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

export const jsonFormParts = {
  context: ({ listFiles }: EditorServices) => ({ listFiles }),
  actionAdapter: jsonFormActionAdapter,
  createPane: jsonFormPane,
  component: JsonVisualEditor
}
