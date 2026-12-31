import type { ContributedFileOpenOptions } from '@salplabs/ide-core'
import { linkedFilesOf } from '~/workbench/editor/linkedFiles'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import type { ModelPreviewSelection } from './types'
import { modelPreviewActionAdapter, modelPreviewControls } from './modelPreviewControls'
import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import { createModelEditSetup, createModelPreviewSession } from './modelSessions'
import { modelActionAdapter } from './modelActionAdapter'
import type { EditorPaneDefinition } from '~/workbench/editor/editorRegistry'
import { createModelEditTab, createModelPreviewTab } from './modelContracts'
import { isRecoveryPath, recoveryTabInput } from '~/workbench/editor/editorTabRecovery'

export const modelEditorDefinitions: EditorPaneDefinition[] = [
  {
    type: 'model-preview',
    recovery: {
      serializeTab: tab =>
        tab.kind === 'model-preview' ? { seedIdentifier: tab.seedIdentifier ?? null } : {},
      restoreTab: stored => {
        const input = recoveryTabInput(stored)
        return input
          ? createModelPreviewTab({
              ...input,
              seedIdentifier:
                typeof stored.seedIdentifier === 'string' ? stored.seedIdentifier : null
            })
          : null
      }
    },
    createViewState: () => ({
      cameraView: 'perspective',
      selectedGeometry: null,
      selectedTexture: null
    }),
    createSession: createModelPreviewSession,
    actionAdapter: modelPreviewActionAdapter as EditorActionAdapter<unknown>,
    toolbarControls: modelPreviewControls,
    getProps: context => {
      const tab = context.tab.kind === 'model-preview' ? context.tab : null
      return {
        path: tab?.path ?? '',
        seedIdentifier: tab?.seedIdentifier ?? null,
        context: editorSessionContext<ModelPreviewContext>(context.session),
        previewResource: context.session.resources.find(resource => resource.kind === 'preview'),
        class: 'h-full min-h-0',
        onSelectionChange: (selection: ModelPreviewSelection | null) =>
          context.actions.emit({ type: 'state-change', state: selection })
      }
    }
  },
  {
    type: 'model-edit',
    recovery: {
      serializeTab: tab =>
        tab.kind === 'model-edit'
          ? {
              seedIdentifier: tab.seedIdentifier ?? null,
              animationPath: tab.animationPath ?? null,
              initialTool: tab.animationPath ? 'animate' : null
            }
          : {},
      restoreTab: stored => {
        const input = recoveryTabInput(stored)
        if (!input) return null
        return createModelEditTab({
          ...input,
          seedIdentifier: typeof stored.seedIdentifier === 'string' ? stored.seedIdentifier : null,
          animationPath: isRecoveryPath(stored.animationPath) ? stored.animationPath : null,
          initialTool: stored.initialTool === 'animate' ? 'animate' : null,
          animateLaunchId:
            typeof stored.animateLaunchId === 'number' && Number.isFinite(stored.animateLaunchId)
              ? stored.animateLaunchId
              : undefined
        })
      }
    },
    createViewState: () => ({
      modelView: {
        tool: 'select',
        sidePanel: 'none',
        outlinerCollapsed: false,
        cameraView: 'perspective',
        snap: false,
        texturePath: null,
        animate: null
      }
    }),
    createSession: createModelEditSetup,
    actionAdapter: modelActionAdapter as unknown as EditorActionAdapter<unknown>,
    getProps: context => {
      const tab = context.tab.kind === 'model-edit' ? context.tab : null
      return {
        key: tab?.id,
        path: tab?.path ?? '',
        seedIdentifier: tab?.seedIdentifier ?? null,
        animationPath: tab?.animationPath ?? null,
        initialTool: tab?.initialTool ?? null,
        animateLaunchId: tab?.animateLaunchId ?? 0,
        focusPart: tab?.focusPart ?? null,
        context: editorSessionContext<ModelPreviewContext>(context.session),
        files: linkedFilesOf(context.session),
        previewResource: context.session.resources.find(resource => resource.kind === 'preview'),
        footerHints: context.actions.footerHints,
        class: 'h-full min-h-0',
        onStateChange: (state: unknown) => context.actions.emit({ type: 'state-change', state }),
        onOpenWith: (openerId: string, path: string, options?: ContributedFileOpenOptions) =>
          context.actions.emit({ type: 'open-with', openerId, path, split: true, options }),
        onOpenPath: (path: string) =>
          context.actions.emit({ type: 'open-path', path, preview: false })
      }
    }
  }
]
