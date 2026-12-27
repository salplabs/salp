import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import { worldDirectoryFromConfigValue } from '@salpland/ide-runtime/browser'
import type {
  EditorActionAdapter,
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import type { EditorPaneDefinition } from '~/workbench/editor/editorRegistry'
import type { EditorPanelActionState } from '~/workbench/panels/editorPanels'
import type { EditorResourceHandle } from '~/workbench/resources/editorResourceStore'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import '../voxel-studio/studioContracts'
import { voxelStudioPanelState } from '~/features/voxel-studio/studioPanels'
import {
  createVoxelStudioActions,
  type VoxelStudioActionState
} from '~/features/voxel-studio/studioActions'
import { studioToolOf } from '~/features/voxel-studio/engine/studioViewState'
import { studioControlGroups } from '~/features/voxel-studio/studioControls'
import { createWorldPreviewResource, type WorldPreviewResource } from './worldResource'
import type { WorldPreviewContext } from './worldPreviewContext'
import { createWorldTab } from './worldContracts'
import { recoveryTabInput } from '~/workbench/editor/editorTabRecovery'

export function createWorldPreviewSession(
  context: EditorSessionFactoryContext
): EditorSessionSetup {
  if (context.tab.kind !== 'world')
    throw new Error('World session factory received another tab kind.')
  const tab = context.tab
  const identity = `world:${normalizeDocumentPath(tab.path)}:${tab.projectPath}`
  const handle = context.resources.acquire(identity, () =>
    createWorldPreviewResource(identity, tab.projectPath, tab.path, {
      webRoot: () => context.services.webProjectRoot?.() ?? null,
      webWorldRoots: async () => {
        const source = context.services.readExternalText
          ? await context.services.readExternalText('config.json')
          : context.services.readText
            ? await context.services.readText('config.json')
            : undefined
        if (!source) return ['worlds']
        try {
          const parsed = context.services.parseJsonc
            ? await context.services.parseJsonc(source)
            : JSON.parse(source)
          const values = (parsed as { worlds?: unknown }).worlds
          if (Array.isArray(values)) {
            const roots = values
              .filter((value): value is string => typeof value === 'string')
              .map(worldDirectoryFromConfigValue)
              .filter((value): value is string => value !== null)
            if (roots.length > 0) return [...new Set(roots)]
          }
        } catch {
          // Fall back to the conventional worlds/ root.
        }
        return ['worlds']
      }
    })
  ) as EditorResourceHandle<WorldPreviewResource>
  let previous: WorldPreviewContext | null | undefined
  let worldContext: WorldPreviewContext | null = null
  return {
    resources: [handle],
    context: () => {
      const previewContext = context.services.getContext?.('texture') as
        | WorldPreviewContext
        | null
        | undefined
      if (previewContext === previous && worldContext) return worldContext
      previous = previewContext
      worldContext = {
        readBytes: previewContext?.readBytes ?? context.services.readBytes,
        assetStore: previewContext?.assetStore,
        // Without these, worlds resolve blocks and their images from the
        // vanilla release alone and project resource packs never apply.
        ...(previewContext?.requestWorldBlocks
          ? { requestWorldBlocks: previewContext.requestWorldBlocks }
          : {}),
        ...(previewContext?.requestBlockTextures
          ? { requestBlockTextures: previewContext.requestBlockTextures }
          : {}),
        ...(previewContext?.revision ? { revision: previewContext.revision } : {}),
        ...(previewContext?.indexReady ? { indexReady: previewContext.indexReady } : {}),
        ...(previewContext?.indexError ? { indexError: previewContext.indexError } : {})
      }
      return worldContext
    }
  }
}

export const worldActionAdapter: EditorActionAdapter<VoxelStudioActionState> = {
  getState: (viewState, session) => ({
    panels: voxelStudioPanelState(
      viewState.panelLayout as Partial<EditorPanelActionState> | undefined
    ),
    tool: studioToolOf(viewState),
    editable: session?.tab.kind === 'world'
  }),
  writeState: (viewState, state) => {
    Object.assign(viewState, { panelLayout: state.panels })
  },
  createGroups: (context, state) =>
    markGroupsRequiresEditorFocus([
      ...createRuntimeLocalActionGroups(context),
      ...createVoxelStudioActions('world', state, context.pane ?? null)
    ]),
  createSettingsGroups: () =>
    createVoxelStudioActions('world', worldActionAdapter.getState({}), null)
}

export const worldEditorDefinition: EditorPaneDefinition = {
  type: 'world',
  recovery: {
    restoreTab: (stored, context) => {
      const input = recoveryTabInput(stored)
      return input ? createWorldTab({ ...input, projectPath: context.projectPath }) : null
    },
    openDraft: (draft, context) =>
      draft.kind === 'session' && draft.type === 'salp-world-cells-v1'
        ? createWorldTab({ path: draft.path, projectPath: context.projectPath })
        : null
  },
  createViewState: () => ({
    dimension: 'overworld'
  }),
  createSession: createWorldPreviewSession,
  controls: studioControlGroups,
  actionAdapter: worldActionAdapter as EditorActionAdapter<unknown>,
  getProps: context => {
    const tab = context.tab.kind === 'world' ? context.tab : null
    return {
      path: tab?.path ?? '',
      projectPath: tab?.projectPath ?? '',
      resource: context.session.resources.find(resource => resource.identity.startsWith('world:')),
      viewState: context.viewState,
      context: editorSessionContext<WorldPreviewContext>(context.session),
      class: 'h-full min-h-0'
    }
  }
}
