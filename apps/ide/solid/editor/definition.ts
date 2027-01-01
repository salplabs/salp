import { getContext } from '@solidjs/signals'
import { GitChangesKey } from '~/workbench/codeEditor/gitChangesKey'
import { TexturePreviewKey } from '~/workbench/codeEditor/texturePreviewKey'
import { useScriptDebugger } from '~/workbench/debugger/debuggerContext'
import { createFileTab } from '~/workbench/editor/ideTabs'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { fileSessionDefinition } from '~/workbench/editor/builtinSessionDefinitions'
import { textFileOpener } from '~/workbench/editor/textFileOpener'
import { textPane } from '../runtime/editor/textPane'

export const textEditor = defineEditor({
  kind: 'file',
  tab: { icon: 'i-lucide-file', editable: true, restore: createFileTab },
  openers: [textFileOpener],
  parts: {
    session: fileSessionDefinition,
    createText: pane =>
      textPane(pane, {
        texturePreview: getContext(TexturePreviewKey) ?? undefined,
        debugger: useScriptDebugger(),
        gitChanges: getContext(GitChangesKey) ?? undefined
      })
  }
})
