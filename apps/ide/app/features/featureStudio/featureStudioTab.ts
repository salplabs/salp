import { createTabId, type EditorTabBase } from '~/workbench/tabs/editorTabs'

/**
 * Create Feature: one tab per workspace. Tabs carry a path everywhere in the
 * workbench (as Agent tabs do); the empty one keeps it out of source tabs.
 */
export interface FeatureStudioTab extends EditorTabBase {
  kind: 'create-feature'
  path: ''
}

export function createFeatureStudioTab(id?: string): FeatureStudioTab {
  return {
    id: id ?? createTabId(),
    kind: 'create-feature',
    path: '',
    title: 'Create Feature',
    preview: false
  }
}

declare module '~/workbench/tabs/editorTabs' {
  interface ContributedEditorTabs {
    'create-feature': FeatureStudioTab
  }
}
