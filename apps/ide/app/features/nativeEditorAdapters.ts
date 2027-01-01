import { useNativeTextPane } from '../../solid/runtime/editor/useNativeTextPane'
import { useAgentPane, useAgentReviewPane } from '../../solid/runtime/agent/panes'
import { useNativeFeatureStudioPane } from '../../solid/runtime/featureStudioPane'
import { useCanonicalFeaturePane } from '../../solid/runtime/editor/remainders/useCanonicalFeaturePane'
import { getContext } from '@solidjs/signals'
import { TexturePreviewKey } from '../workbench/codeEditor/texturePreviewKey'
import { GitChangesKey } from '../workbench/codeEditor/gitChangesKey'
import { useScriptDebugger } from '../workbench/debugger/debuggerContext'
import type { NativePaneAdapterInput } from '../../solid/runtime/editor/nativePaneInput'
import type { NativeEditorContribution } from '../../solid/editor/nativeRegistrations'

export const workbenchNativeAdapters: NonNullable<NativeEditorContribution['adapters']> = {
  file: input =>
    useNativeTextPane(input, {
      texturePreview: getContext(TexturePreviewKey) ?? undefined,
      debugger: useScriptDebugger(),
      gitChanges: getContext(GitChangesKey) ?? undefined
    }),
  'extension-view': input => useCanonicalFeaturePane(input, ['extension-view'], 'extension-view'),
  audio: (input: NativePaneAdapterInput) => useCanonicalFeaturePane(input, ['audio'], 'audio'),
  diff: (input: NativePaneAdapterInput) => useCanonicalFeaturePane(input, ['diff'], 'diff'),
  agent: useAgentPane,
  'agent-review': useAgentReviewPane,
  'create-feature': useNativeFeatureStudioPane
}
