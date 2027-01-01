import { lazy } from 'solid-js'
import { createFeatureStudioTab } from '../featureStudioTab'
import { defineEditor, editorParts } from '~/workbench/editor/defineEditor'
import { featureStudioSessionDefinition } from '../featureStudioSessionDefinition'
import { featureStudioPane } from '../featureStudioPane'

const FeatureStudioEditor = lazy(() =>
  import('./FeatureStudioEditor').then(m => ({ default: m.FeatureStudioEditor }))
)

export const featureStudioEditor = defineEditor({
  paneLifetime: 'shared',
  kind: 'create-feature',
  tab: {
    icon: 'i-lucide-file-plus',
    keepsFile: false,
    reuse: 'workspace',
    restore: ({ id }) => createFeatureStudioTab(id)
  },
  parts: editorParts({
    session: featureStudioSessionDefinition,
    createPane: featureStudioPane,
    component: FeatureStudioEditor
  })
})
