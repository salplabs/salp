import { installEditor } from '../../../test/editors'
import type { SessionDefinition } from './editorDefinitions'
import { isRecoveryPath } from '~/workbench/tabs/editorTabRecovery'
import { createTabId, type EditorTabBase } from '~/workbench/tabs/editorTabs'

/** Cold composite editor used to verify shell ownership without feature dependencies. */
export interface FeatureCompositeProbeTab extends EditorTabBase {
  kind: 'feature-composite-probe'
  path: string
  memberSource: string
}

declare module '~/workbench/tabs/editorTabs' {
  interface ContributedEditorTabs {
    'feature-composite-probe'?: FeatureCompositeProbeTab
  }
}

/** Minimal contributed lifecycle for portable/restart tests without feature imports. */
export const featureCompositeProbeDefinition: SessionDefinition = {
  kind: 'feature-composite-probe',
  createViewState: () => ({}),
  createSession: () => ({ resources: [] }),
  actionAdapter: { getState: () => ({}), writeState: () => {}, createGroups: () => [] }
}

installEditor(
  'feature-composite-probe',
  {
    icon: 'i-probe',
    editable: true,
    paths: ['memberSource'],
    memberPath: 'memberSource',
    restore: (input, { memberSource }) =>
      isRecoveryPath(memberSource)
        ? { ...createFeatureCompositeProbe({ ...input, memberSource }), id: input.id }
        : null
  },
  featureCompositeProbeDefinition
)

export function createFeatureCompositeProbe(input: {
  path: string
  memberSource: string
  preview?: boolean
}): FeatureCompositeProbeTab {
  return {
    ...input,
    id: createTabId(),
    kind: 'feature-composite-probe',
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
