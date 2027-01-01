import { useTextPane } from '../runtime/editor/useTextPane'
import { useAgentPane, useAgentReviewPane } from '../runtime/agent/panes'
import { useFeatureStudioPane } from '../runtime/featureStudioPane'
import { useDocumentStudioPane } from '../runtime/editor/remainders/useDocumentStudioPane'
import { getContext } from '@solidjs/signals'
import { TexturePreviewKey } from '~/workbench/codeEditor/texturePreviewKey'
import { GitChangesKey } from '~/workbench/codeEditor/gitChangesKey'
import { useScriptDebugger } from '~/workbench/debugger/debuggerContext'
import type { PaneAdapterInput } from '~/workbench/editor/paneInput'
import type { PaneContribution } from '~/workbench/editor/paneRegistrations'

export const workbenchPaneAdapters: NonNullable<PaneContribution['adapters']> = {
  file: input =>
    useTextPane(input, {
      texturePreview: getContext(TexturePreviewKey) ?? undefined,
      debugger: useScriptDebugger(),
      gitChanges: getContext(GitChangesKey) ?? undefined
    }),
  'extension-view': input => useDocumentStudioPane(input, ['extension-view'], 'extension-view'),
  audio: (input: PaneAdapterInput) => useDocumentStudioPane(input, ['audio'], 'audio'),
  diff: (input: PaneAdapterInput) => useDocumentStudioPane(input, ['diff'], 'diff'),
  agent: useAgentPane,
  'agent-review': useAgentReviewPane,
  'create-feature': useFeatureStudioPane
}
