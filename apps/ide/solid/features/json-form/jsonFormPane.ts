import { createEffect, getContext, onCleanup, untrack } from '@solidjs/signals'
import { ViewShown } from '@salplabs/ui'
import type { IdeJsonFormTab } from '../../../app/features/json-form/jsonFormContracts'
import { JsonPane, type JsonPaneOptions } from '../../../app/features/json-form/jsonPane'
import { writeJsonFormViewState } from '../../../app/features/json-form/jsonFormViewState'
import { documentResourceFor } from '../../../app/workbench/editor/editorBindings'
import type { PaneContent, SessionPane } from '~/workbench/editor/paneInput'
import { waitForText } from '../../runtime/editor/waitForText'
import { codeOptionsOf } from './codeOptions'
import { jsonRowCommandForKey } from './rowCommands'

/** The pane for forms. It works on the document of the session, and owns nothing of it. */
export function jsonFormPane(pane: SessionPane<IdeJsonFormTab>): PaneContent<JsonPane> {
  const { session, key } = pane
  const { path: filePath } = session.tab
  const source = documentResourceFor(session)!
  const isShown = getContext(ViewShown)
  return {
    isReady: () => waitForText(source, key) ?? true,
    open() {
      const { listFiles } = (session.context ?? {}) as Pick<JsonPaneOptions, 'listFiles'>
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
