/** The panes that belong to no studio. Each loads on first use. */
import { lazy } from 'solid-js'
import { paneRenderer, type PaneContribution } from '~/workbench/editor/paneRegistrations'

const ExtensionTab = lazy(() =>
  import('../extensions/ExtensionTab').then(m => ({ default: m.ExtensionTab }))
)
const AudioEditor = lazy(() =>
  import('./audio/AudioEditor').then(m => ({ default: m.AudioEditor }))
)
const DiffEditor = lazy(() => import('./diff/DiffEditor').then(m => ({ default: m.DiffEditor })))
const AgentThreadEditor = lazy(() =>
  import('../agent/AgentThreadEditor').then(m => ({ default: m.AgentThreadEditor }))
)
const AgentReviewEditor = lazy(() =>
  import('../agent/AgentReviewEditor').then(m => ({ default: m.AgentReviewEditor }))
)
const FeatureStudioEditor = lazy(() =>
  import('../featureStudio/FeatureStudioEditor').then(m => ({
    default: m.FeatureStudioEditor
  }))
)

export const workbenchPaneRenderers: NonNullable<PaneContribution['renderers']> = {
  'extension-view': paneRenderer(ExtensionTab),
  audio: paneRenderer(AudioEditor),
  diff: paneRenderer(DiffEditor),
  agent: paneRenderer(AgentThreadEditor),
  'agent-review': paneRenderer(AgentReviewEditor),
  'create-feature': paneRenderer(FeatureStudioEditor)
}
