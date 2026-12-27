import {
  nativeRenderer,
  type NativeEditorContribution
} from '../../../solid/editor/nativeRegistrations'
import { ParticleEditor } from '../../../solid/features/particle/ParticleEditor'
import { useCanonicalFeaturePane } from '../../../solid/runtime/editor/remainders/useCanonicalFeaturePane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { particleEditorDefinitions } from './particleEditorDefinitions'
import { PARTICLE_PANEL_DESCRIPTORS } from './particlePanels'

/** Action chrome props update without replacing the canonical presentation. */
const PARTICLE_PRESENTATION_IGNORE = ['actionState'] as const

const createPane = (input: Parameters<typeof useCanonicalFeaturePane>[0]) =>
  useCanonicalFeaturePane(input, ['particle-preview', 'particle-edit'], 'particle', {
    ignorePresentationKeys: PARTICLE_PRESENTATION_IGNORE
  })

const particleNativeEditors: NativeEditorContribution = {
  adapters: { 'particle-preview': createPane, 'particle-edit': createPane },
  renderers: { particle: nativeRenderer(ParticleEditor) }
}

/** Full Particle Studio contribution. */
export const particleFeatureContribution: IdeFeatureBody = {
  native: particleNativeEditors,
  editors: particleEditorDefinitions,
  panels: () => PARTICLE_PANEL_DESCRIPTORS
}
