import type { EditorPaneDefinition } from './editorRegistry'
import { recoveryTabInput, isRecoveryPath } from './editorTabRecovery'
import { createTabId, type EditorTabLifecycle, type IdeTabBase } from './ideTabs'
import { documentPathSuffix } from './documentIdentity'

/** Cold composite editor used to verify shell ownership without feature dependencies. */
export interface FeatureCompositeProbeTab extends IdeTabBase {
  kind: 'feature-composite-probe'
  path: string
  memberSource: string
}

declare module './ideTabs' {
  interface ContributedEditorTabs {
    'feature-composite-probe': FeatureCompositeProbeTab
  }
}

const lifecycle: EditorTabLifecycle = {
  editable: true,
  identity: tab =>
    tab.kind === 'feature-composite-probe' ? `${tab.path}:${tab.memberSource}` : tab.id,
  viewPath: tab => (tab.kind === 'feature-composite-probe' ? tab.memberSource : tab.path),
  sourcePaths: tab => (tab.kind === 'feature-composite-probe' ? [tab.path, tab.memberSource] : []),
  remapPath: (tab, from, to) => {
    if (tab.kind !== 'feature-composite-probe') return
    const suffix = documentPathSuffix(tab.memberSource, from)
    if (suffix !== null) tab.memberSource = `${to}${suffix}`
  }
}

export function createFeatureCompositeProbe(input: {
  path: string
  memberSource: string
  preview?: boolean
}): FeatureCompositeProbeTab {
  return {
    ...input,
    id: createTabId(),
    kind: 'feature-composite-probe',
    lifecycle,
    title: input.path,
    preview: input.preview ?? false
  }
}

export function reuseFeatureCompositeProbe(
  tab: FeatureCompositeProbeTab,
  input: { path: string; memberSource: string }
): void {
  tab.memberSource = input.memberSource
}

/** Minimal contributed lifecycle for portable/restart tests without feature imports. */
export const featureCompositeProbeDefinition: EditorPaneDefinition = {
  type: 'feature-composite-probe',
  getProps: () => ({}),
  createViewState: () => ({}),
  createSession: () => ({ resources: [] }),
  actionAdapter: { getState: () => ({}), writeState: () => {}, createGroups: () => [] },
  recovery: {
    serializeTab: tab =>
      tab.kind === 'feature-composite-probe' ? { memberSource: tab.memberSource } : {},
    restoreTab: stored => {
      const input = recoveryTabInput(stored)
      return input && isRecoveryPath(stored.memberSource)
        ? {
            ...createFeatureCompositeProbe({ ...input, memberSource: stored.memberSource }),
            id: input.id
          }
        : null
    }
  }
}
