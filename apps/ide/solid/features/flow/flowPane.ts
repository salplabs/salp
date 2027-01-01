import { createEffect, onCleanup } from '@solidjs/signals'
import type { IdeFlowTab } from '../../../app/features/flow/flowContracts'
import { flowDocumentsOf } from '../../../app/features/flow/flowEditorResource'
import { FlowPane } from '../../../app/features/flow/flowPane'
import type { PaneContent, SessionPane } from '~/workbench/editor/paneInput'
import { waitForText } from '../../runtime/editor/waitForText'
import { codeOptionsOf } from '../json-form/codeOptions'
import { jsonRowCommandForKey } from '../json-form/rowCommands'
import type { FlowPaneModel } from './contracts'

/** The pane for entity flows. It works on the documents of the session, and owns nothing of them. */
export function flowPane(pane: SessionPane<IdeFlowTab>): PaneContent<FlowPaneModel> {
  const { session, key } = pane
  const { path: filePath } = session.tab
  const { source, layout } = flowDocumentsOf(session)
  return {
    isReady: () => waitForText(source, key) ?? true,
    open() {
      const flow = new FlowPane({
        filePath,
        source,
        layout,
        viewState: { ...session.viewState },
        openSource: () => pane.emit({ type: 'open-source', path: filePath }),
        saveState: state => pane.emit({ type: 'state-change', state })
      })
      pane.connect(flow.handle)
      onCleanup(() => {
        void flow.files.flush().catch(() => undefined)
        flow.dispose()
      })
      createEffect(pane.context, ({ readonly, lspConnection, lspClient, lspUri }) => {
        flow.setReadonly(readonly)
        flow.catalogs.connect({ connection: lspConnection, client: lspClient, uri: lspUri })
      })
      return {
        pane: flow,
        services: {
          identity: key,
          filePath,
          commandForKey: jsonRowCommandForKey,
          codeOptions: () => codeOptionsOf(pane)
        }
      }
    }
  }
}
