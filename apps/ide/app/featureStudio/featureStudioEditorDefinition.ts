import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import { emptyActionAdapter } from '~/workbench/editor/editorActionAdapters'
import type { EditorPaneDefinition } from '~/workbench/editor/editorRegistry'
import { createFeatureStudioTab } from './featureStudioTab'

/** Create Feature owns no resources; its drafts live in the pane. */
export const featureStudioEditorDefinition: EditorPaneDefinition = {
  type: 'create-feature',
  recovery: {
    restoreTab: stored =>
      typeof stored.id === 'string' && stored.id ? createFeatureStudioTab(stored.id) : null
  },
  createViewState: () => ({}),
  createSession: context => {
    if (context.tab.kind !== 'create-feature')
      throw new Error('Create Feature session factory received another tab kind.')
    return { resources: [] }
  },
  actionAdapter: emptyActionAdapter as EditorActionAdapter<unknown>,
  getProps: () => ({})
}
