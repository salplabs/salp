import { getContext } from '@solidjs/signals'
import { GitChangesKey } from '~/workbench/codeEditor/gitChangesKey'
import { TexturePreviewKey } from '~/workbench/codeEditor/texturePreviewKey'
import { useScriptDebugger } from '~/workbench/debugger/debuggerContext'
import { createFileTab } from '~/workbench/tabs/editorTabs'
import { defineEditor } from '../defineEditor'
import { fileSessionDefinition } from '../builtinSessionDefinitions'
import { textFileOpener } from '../textFileOpener'
import { textPane } from '~/workbench/codeEditor/textPane'

export const textEditor = defineEditor({
  paneLifetime: 'shared',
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
