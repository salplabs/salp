import { createContext, useContext } from 'solid-js'
import type { FeatureRuntime } from '../../../app/features/studio/runtime/featureRuntime'
import type { CodeEditorInput } from '../../../app/workbench/codeEditor/types'
import type { ParticleStudio } from './types'

type ParticleViewContext = {
  studio: ParticleStudio
  features: FeatureRuntime
  readOnly(): boolean
  codeOptions(): Partial<CodeEditorInput>
}
export const ParticleContext = createContext<ParticleViewContext>()
export const useParticle = () => useContext(ParticleContext)
