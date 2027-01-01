import { lazy } from 'solid-js'
import { createFeatureStudioTab } from '~/featureStudio/featureStudioTab'
import { defineEditor, editorParts } from '~/workbench/editor/defineEditor'
import { featureStudioSessionDefinition } from '~/featureStudio/featureStudioSessionDefinition'
import { featureStudioPane } from '../runtime/featureStudioPane'

const FeatureStudioEditor = lazy(() =>
  import('./FeatureStudioEditor').then(m => ({ default: m.FeatureStudioEditor }))
)

export const featureStudioEditor = defineEditor({
  kind: 'create-feature',
  tab: {
    icon: 'i-lucide-file-plus',
    keepsFile: false,
    restore: ({ id }) => createFeatureStudioTab(id)
  },
  parts: editorParts({
    session: featureStudioSessionDefinition,
    createPane: featureStudioPane,
    component: FeatureStudioEditor
  })
})
