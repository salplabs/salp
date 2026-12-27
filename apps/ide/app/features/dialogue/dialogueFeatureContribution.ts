import {
  nativeRenderer,
  type NativeEditorContribution
} from '../../../solid/editor/nativeRegistrations'
import { DialogueEditor } from '../../../solid/features/dialogue/DialogueEditor'
import { useCanonicalFeaturePane } from '../../../solid/runtime/editor/remainders/useCanonicalFeaturePane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { dialogueEditorDefinitions } from './dialogueEditorDefinitions'
import { DIALOGUE_PANEL_DESCRIPTORS } from './dialoguePanels'

/** Action chrome props update without replacing the canonical presentation. */
const DIALOGUE_PRESENTATION_IGNORE = ['actionState'] as const

const createPane = (input: Parameters<typeof useCanonicalFeaturePane>[0]) =>
  useCanonicalFeaturePane(input, ['dialogue'], 'dialogue', {
    ignorePresentationKeys: DIALOGUE_PRESENTATION_IGNORE
  })

const dialogueNativeEditors: NativeEditorContribution = {
  adapters: { dialogue: createPane },
  renderers: { dialogue: nativeRenderer(DialogueEditor) }
}

/** Full Dialogue Studio contribution. */
export const dialogueFeatureContribution: IdeFeatureBody = {
  native: dialogueNativeEditors,
  editors: dialogueEditorDefinitions,
  panels: () => DIALOGUE_PANEL_DESCRIPTORS
}
