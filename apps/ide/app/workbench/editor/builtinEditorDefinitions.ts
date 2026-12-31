import { isProjectTypesPath } from '@salplabs/ide-runtime/protocol'
import { languageFromPath } from '~/workbench/codeEditor/editorLanguage'
import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import {
  createAudioSession,
  createDiffSession,
  createFileSession
} from '~/workbench/editor/editorSessionFactories'
import { emptyActionAdapter } from '~/workbench/editor/editorActionAdapters'
import type { EditorPaneDefinition } from '~/workbench/editor/editorRegistry'
import {
  agentEditorDefinition,
  agentReviewEditorDefinition
} from '~/workbench/agent/agentEditorDefinition'
import { featureStudioEditorDefinition } from '~/featureStudio/featureStudioEditorDefinition'
import { editorSessionContext } from './editorDefinitions'
import type { GitEditorContext } from './gitDiffSelection'
import { createFileTab, createMediaTab } from './ideTabs'
import { recoveryTabInput } from './editorTabRecovery'
import { mimeForPath } from './mediaKinds'
import { extensionTabDefinition } from '../../extensions/uiExtensionTabs'
import type { ReadonlyResource } from '../resources/editorResources'

export const workbenchEditorDefinitions: EditorPaneDefinition[] = [
  agentEditorDefinition,
  agentReviewEditorDefinition,
  featureStudioEditorDefinition,
  extensionTabDefinition,
  {
    type: 'file',
    createViewState: () => ({ cursor: { line: 1, column: 1 } }),
    createSession: createFileSession,
    recovery: {
      restoreTab: (stored, context) => {
        const input = recoveryTabInput(stored)
        return context.isCurrent() &&
          input &&
          typeof stored.documentId === 'string' &&
          stored.documentId
          ? createFileTab({ ...input, documentId: stored.documentId })
          : null
      }
    },
    actionAdapter: emptyActionAdapter as EditorActionAdapter<unknown>,
    getProps: context => {
      const tab = context.tab.kind === 'file' ? context.tab : null
      return {
        documentKey: tab?.id ?? '',
        language: tab ? languageFromPath(tab.path) : 'plaintext',
        readonly: context.readonly || Boolean(tab && isProjectTypesPath(tab.path)),
        lspClient: context.lspClient,
        lspConnection: context.lspConnection,
        lspUri: context.lspUri,
        filePath: tab?.path ?? '',
        fontSize: context.fontSize,
        tabSize: context.tabSize,
        indentSpaces: context.indentSpaces,
        onUpdateCursor: context.onCursor
      }
    }
  },
  {
    type: 'audio',
    createViewState: () => ({ currentTime: 0 }),
    createSession: createAudioSession,
    recovery: {
      restoreTab: async (stored, context) => {
        const input = recoveryTabInput(stored)
        if (!input || !context.isCurrent()) return null
        const bytes = await context.readBytes(input.path)
        if (!bytes || !context.isCurrent()) return null
        const mime = mimeForPath(input.path)
        const objectUrl = URL.createObjectURL(
          new Blob([new Uint8Array(bytes).buffer], { type: mime })
        )
        return createMediaTab({ ...input, kind: 'audio', objectUrl, mime })
      },
      releaseTab: tab => {
        if (tab.kind === 'audio' && tab.objectUrl.startsWith('blob:'))
          URL.revokeObjectURL(tab.objectUrl)
      }
    },
    actionAdapter: emptyActionAdapter as EditorActionAdapter<unknown>,
    getProps: context => {
      const tab = context.tab.kind === 'audio' ? context.tab : null
      return {
        path: tab?.path ?? '',
        objectUrl: tab?.objectUrl ?? '',
        resource: context.session.resources.find(resource => resource.kind === 'readonly') as
          | ReadonlyResource<Uint8Array | undefined>
          | undefined
      }
    }
  },
  {
    type: 'diff',
    createViewState: () => ({}),
    createSession: createDiffSession,
    actionAdapter: emptyActionAdapter as EditorActionAdapter<unknown>,
    getProps: context => {
      const tab = context.tab.kind === 'diff' ? context.tab : null
      return {
        path: tab?.path ?? '',
        originalPath: tab?.originalPath ?? null,
        patch: tab?.patch ?? '',
        original: tab?.original ?? null,
        modified: tab?.modified ?? null,
        texture: tab?.texture ?? null,
        staged: tab?.staged ?? false,
        context: editorSessionContext<GitEditorContext>(context.session)
      }
    }
  }
]
