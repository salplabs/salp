import { lazy } from 'solid-js'
import { defineEditor, editorParts } from '~/workbench/editor/defineEditor'
import { audioSessionDefinition } from '~/workbench/editor/builtinSessionDefinitions'
import type { ReadonlyResource } from '~/workbench/resources/editorResources'
import { documentStudioPane } from '../studio/documentStudioPane'

const AudioEditor = lazy(() => import('./AudioEditor').then(m => ({ default: m.AudioEditor })))

export const audioEditor = defineEditor({
  kind: 'audio',
  parts: editorParts({
    session: audioSessionDefinition,
    createPane: pane =>
      documentStudioPane(pane, () => {
        const { tab, session } = pane.context()
        return {
          path: tab.path,
          objectUrl: tab.objectUrl,
          resource: session.resources.find(({ kind }) => kind === 'readonly') as
            | ReadonlyResource<Uint8Array | undefined>
            | undefined
        }
      }),
    component: AudioEditor
  })
})
