import { untrack } from '@solidjs/signals'
import { useIdePrefs } from '../../../app/composables/useIdePrefs'
import { documentResourceFor } from '../../../app/workbench/editor/editorBindings'
import type { IdeTab } from '~/workbench/editor/ideTabs'
import type { PaneContent, SessionPane } from '~/workbench/editor/paneInput'
import type { DocumentStudioModel } from './documentStudio'
import { studioPane } from './studioPane'

/** The pane of a studio that edits one document. For `read` and `quiet` see `studioPane`. */
export function documentStudioPane<Tab extends IdeTab, Props extends object>(
  pane: SessionPane<Tab>,
  read: () => Props,
  quiet?: readonly (keyof Props)[]
): PaneContent<DocumentStudioModel<Props>> {
  const { previewLocale } = useIdePrefs()
  const { session } = pane
  const { props, callbacks, commands } = studioPane(pane, read, quiet)
  return {
    open: () => ({
      kind: session.tab.kind,
      props,
      callbacks,
      locale: previewLocale,
      commands: {
        ...commands,
        document: () => documentResourceFor(session),
        viewState: () => session.snapshotViewState?.() ?? session.viewState,
        codeOptions: () => untrack(commands.codeOptions)
      }
    })
  }
}
