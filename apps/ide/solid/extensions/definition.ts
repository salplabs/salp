import { lazy } from 'solid-js'
import { defineEditor, editorParts } from '~/workbench/editor/defineEditor'
import { extensionSessionDefinition } from '~/extensions/uiExtensionTabs'
import { documentStudioPane } from '../features/studio/documentStudioPane'

const ExtensionTab = lazy(() => import('./ExtensionTab').then(m => ({ default: m.ExtensionTab })))

export const extensionEditor = defineEditor({
  kind: 'extension-view',
  parts: editorParts({
    session: extensionSessionDefinition,
    createPane: pane =>
      documentStudioPane(pane, () => {
        const { path, contribution } = pane.context().tab
        return { path, render: contribution.render }
      }),
    component: ExtensionTab
  })
})
