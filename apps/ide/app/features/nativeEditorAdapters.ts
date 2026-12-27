import { useNativeTextPane } from '../../solid/runtime/editor/useNativeTextPane'
import {
  useNativeAgentPane,
  useNativeAgentReviewPane
} from '../../solid/runtime/agent/useNativeAgentPane'
import { useNativeFeatureStudioPane } from '../../solid/runtime/featureStudioPane'
import { useCanonicalFeaturePane } from '../../solid/runtime/editor/remainders/useCanonicalFeaturePane'
import { getContext } from '@solidjs/signals'
import { TexturePreviewKey } from '../workbench/codemirror/texturePreviewKey'
import { GitChangesKey } from '../workbench/codemirror/gitChangesKey'
import { useScriptDebugger } from '../workbench/debugger/scriptDebugger'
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
  agent: useNativeAgentPane,
  'agent-review': useNativeAgentReviewPane,
  'create-feature': useNativeFeatureStudioPane
}
