import { paneRenderer, type PaneContribution } from '~/workbench/editor/paneRegistrations'
import { ParticleEditor } from './ParticleEditor'
import { useDocumentStudioPane } from '../../runtime/editor/remainders/useDocumentStudioPane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { particleEditorDefinitions } from '~/features/particle/particleEditorDefinitions'
import { PARTICLE_PANEL_DESCRIPTORS } from '~/features/particle/particlePanels'

/** Action chrome props update without replacing the canonical presentation. */
const PARTICLE_PRESENTATION_IGNORE = ['actionState'] as const

const createPane = (input: Parameters<typeof useDocumentStudioPane>[0]) =>
  useDocumentStudioPane(input, ['particle-preview', 'particle-edit'], 'particle', {
    ignorePresentationKeys: PARTICLE_PRESENTATION_IGNORE
  })

const particlePanes: PaneContribution = {
  adapters: { 'particle-preview': createPane, 'particle-edit': createPane },
  renderers: { particle: paneRenderer(ParticleEditor) }
}

/** Full Particle Studio contribution. */
export const particleFeatureContribution: IdeFeatureBody = {
  panes: particlePanes,
  editors: particleEditorDefinitions,
  panels: () => PARTICLE_PANEL_DESCRIPTORS
}
