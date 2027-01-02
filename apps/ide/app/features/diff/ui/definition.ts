import { lazy } from 'solid-js'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { diffSessionDefinition } from '~/workbench/editor/builtinSessionDefinitions'
import { documentParts } from '~/workbench/studio/ui/documentEditor'

const DiffEditor = lazy(() => import('./DiffEditor').then(m => ({ default: m.DiffEditor })))

export const diffEditor = defineEditor({
  paneLifetime: 'shared',
  kind: 'diff',
  tab: {
    icon: 'i-lucide-git-compare',
    titlePrefix: 'Diff',
    reuse: 'view',
    refresh(tab, incoming) {
      tab.patch = incoming.patch
      tab.originalPath = incoming.originalPath
      tab.original = incoming.original
      tab.modified = incoming.modified
      tab.texture = incoming.texture
      tab.title = incoming.title
    },
    followsFile: false,
    view: ['staged']
  },
  parts: documentParts(diffSessionDefinition, {
    component: DiffEditor,
    props({ tab, session }) {
      const { path, originalPath, patch, original, modified, texture, staged } = tab
      const context = session.context
      return { path, originalPath, patch, original, modified, texture, staged, context }
    }
  })
})
