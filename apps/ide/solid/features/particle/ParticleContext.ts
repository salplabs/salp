import { createContext, useContext } from 'solid-js'
import type { FeatureRuntime } from '../../../app/features/studio/runtime/featureRuntime'
import type { CodeMirrorRuntimeInput } from '../../../app/workbench/codemirror/runtime/types'
import type { ParticleStudio } from './types'

type ParticleViewContext = {
  studio: ParticleStudio
  features: FeatureRuntime
  readOnly(): boolean
  codeOptions(): Partial<CodeMirrorRuntimeInput>
}
export const ParticleContext = createContext<ParticleViewContext>()
export const useParticle = () => useContext(ParticleContext)
