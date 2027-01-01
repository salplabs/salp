import { paneRenderer, type PaneContribution } from '~/workbench/editor/paneRegistrations'
import { DialogueEditor } from './DialogueEditor'
import { useDocumentStudioPane } from '../../runtime/editor/remainders/useDocumentStudioPane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { dialogueEditorDefinitions } from '~/features/dialogue/dialogueEditorDefinitions'
import { DIALOGUE_PANEL_DESCRIPTORS } from '~/features/dialogue/dialoguePanels'

/** Action chrome props update without replacing the canonical presentation. */
const DIALOGUE_PRESENTATION_IGNORE = ['actionState'] as const

const createPane = (input: Parameters<typeof useDocumentStudioPane>[0]) =>
  useDocumentStudioPane(input, ['dialogue'], 'dialogue', {
    ignorePresentationKeys: DIALOGUE_PRESENTATION_IGNORE
  })

const dialoguePanes: PaneContribution = {
  adapters: { dialogue: createPane },
  renderers: { dialogue: paneRenderer(DialogueEditor) }
}

/** Full Dialogue Studio contribution. */
export const dialogueFeatureContribution: IdeFeatureBody = {
  panes: dialoguePanes,
  editors: dialogueEditorDefinitions,
  panels: () => DIALOGUE_PANEL_DESCRIPTORS
}
