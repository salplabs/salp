import { lazy } from 'solid-js'
import { defineEditor, editorParts } from '~/workbench/editor/defineEditor'
import { diffSessionDefinition } from '~/workbench/editor/builtinSessionDefinitions'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import type { GitEditorContext } from '~/workbench/editor/gitDiffSelection'
import { documentStudioPane } from '../../studio/ui/documentStudioPane'

const DiffEditor = lazy(() => import('./DiffEditor').then(m => ({ default: m.DiffEditor })))

export const diffEditor = defineEditor({
  kind: 'diff',
  tab: {
    icon: 'i-lucide-git-compare',
    titlePrefix: 'Diff',
    followsFile: false,
    view: ['staged']
  },
  parts: editorParts({
    session: diffSessionDefinition,
    createPane: pane =>
      documentStudioPane(pane, () => {
        const { tab, session } = pane.context()
        const { path, originalPath, patch, original, modified, texture, staged } = tab
        const context = editorSessionContext<GitEditorContext>(session)
        return { path, originalPath, patch, original, modified, texture, staged, context }
      }),
    component: DiffEditor
  })
})
