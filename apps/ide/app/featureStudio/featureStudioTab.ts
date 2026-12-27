import { createTabId, type IdeTabBase } from '~/workbench/editor/ideTabs'

/**
 * Create Feature: one tab per workspace. Tabs carry a path everywhere in the
 * workbench (as Agent tabs do); the empty one keeps it out of source tabs.
 */
export interface IdeFeatureStudioTab extends IdeTabBase {
  kind: 'create-feature'
  path: ''
}

export function createFeatureStudioTab(id?: string): IdeFeatureStudioTab {
  return {
    id: id ?? createTabId(),
    kind: 'create-feature',
    presentation: { icon: 'i-lucide-file-plus', primary: true },
    path: '',
    title: 'Create Feature',
    preview: false,
    lifecycle: { editable: false, identity: () => 'create-feature' }
  }
}

declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    'create-feature': IdeFeatureStudioTab
  }
}
