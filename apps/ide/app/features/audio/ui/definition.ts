import { lazy } from 'solid-js'
import { createMediaTab } from '~/workbench/tabs/ideTabs'
import { defineEditor, editorParts } from '~/workbench/editor/defineEditor'
import { audioSessionDefinition } from '~/workbench/editor/builtinSessionDefinitions'
import type { Sound } from '~/workbench/editor/editorSessionFactories'
import type { ReadonlyResource } from '~/workbench/resources/editorResources'
import { documentStudioPane } from '~/workbench/studio/ui/documentStudioPane'

const AudioEditor = lazy(() => import('./AudioEditor').then(m => ({ default: m.AudioEditor })))

export const audioEditor = defineEditor({
  paneLifetime: 'shared',
  kind: 'audio',
  tab: { icon: 'i-lucide-audio-lines', restore: createMediaTab },
  parts: editorParts({
    session: audioSessionDefinition,
    createPane(pane) {
      const resource = pane.session.resources[0] as ReadonlyResource<Sound>
      return {
        ...documentStudioPane(pane, () => ({ path: pane.context().tab.path, resource })),
        isReady() {
          const { value, error } = resource.read()
          if (value || !error) return true
          const retry = () => void resource.load()
          return { type: 'error', key: pane.key, message: error, retry }
        }
      }
    },
    component: AudioEditor
  })
})
