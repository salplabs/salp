/** Pure built-in presentation declarations, leased by the application catalog. */
import { lazy } from 'solid-js'
import {
  nativeRenderer,
  type NativeEditorContribution
} from '../../solid/editor/nativeRegistrations'

const ExtensionTab = lazy(() =>
  import('../../solid/extensions/ExtensionTab').then(m => ({ default: m.ExtensionTab }))
)
const AudioEditor = lazy(() =>
  import('../../solid/features/audio/AudioEditor').then(m => ({ default: m.AudioEditor }))
)
const DiffEditor = lazy(() =>
  import('../../solid/features/diff/DiffEditor').then(m => ({ default: m.DiffEditor }))
)
const AgentThreadEditor = lazy(() =>
  import('../../solid/agent/AgentThreadEditor').then(m => ({ default: m.AgentThreadEditor }))
)
const AgentReviewEditor = lazy(() =>
  import('../../solid/agent/AgentReviewEditor').then(m => ({ default: m.AgentReviewEditor }))
)
const FeatureStudioEditor = lazy(() =>
  import('../../solid/featureStudio/FeatureStudioEditor').then(m => ({
    default: m.FeatureStudioEditor
  }))
)

export const workbenchNativeRenderers: NonNullable<NativeEditorContribution['renderers']> = {
  'extension-view': nativeRenderer(ExtensionTab),
  audio: nativeRenderer(AudioEditor),
  diff: nativeRenderer(DiffEditor),
  agent: nativeRenderer(AgentThreadEditor),
  'agent-review': nativeRenderer(AgentReviewEditor),
  'create-feature': nativeRenderer(FeatureStudioEditor)
}
