import type { ContributedFileOpenOptions } from '@salplabs/ide-core'
import { isVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import type { ParticlePreviewContext } from '~/shared/preview/previewContext'
import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import { createParticleEditSession, createParticlePreviewSession } from './particleSessions'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import { particlePreviewActions, particlePreviewSettingsActions } from './particlePreviewActions'
import { particleActionAdapter } from './particleActionAdapter'
import type { EditorPaneDefinition } from '~/workbench/editor/editorRegistry'
import { createParticleEditTab, createParticlePreviewTab } from './particleContracts'
import { recoveryTabInput } from '~/workbench/editor/editorTabRecovery'

export const particleEditorDefinitions: EditorPaneDefinition[] = [
  {
    type: 'particle-preview',
    recovery: {
      restoreTab: stored => {
        const input = recoveryTabInput(stored)
        return input ? createParticlePreviewTab(input) : null
      }
    },
    createViewState: () => ({ cameraView: 'perspective' }),
    createSession: createParticlePreviewSession,
    actionAdapter: {
      getState: () => ({}),
      writeState: () => undefined,
      createGroups: context => [
        ...markGroupsRequiresEditorFocus(particlePreviewActions(context.onReloadPreview)),
        ...createRuntimeLocalActionGroups(context)
      ],
      createSettingsGroups: () => particlePreviewSettingsActions()
    } as EditorActionAdapter<unknown>,
    getProps: context => {
      const tab = context.tab.kind === 'particle-preview' ? context.tab : null
      return {
        path: tab?.path ?? '',
        context: editorSessionContext<ParticlePreviewContext>(context.session),
        previewResource: context.session.resources.find(resource => resource.kind === 'preview'),
        class: 'h-full min-h-0'
      }
    }
  },
  {
    type: 'particle-edit',
    recovery: {
      restoreTab: stored => {
        const input = recoveryTabInput(stored)
        return input ? createParticleEditTab(input) : null
      }
    },
    createViewState: () => ({ cameraView: 'perspective', panels: null }),
    createSession: createParticleEditSession,
    actionAdapter: particleActionAdapter as unknown as EditorActionAdapter<unknown>,
    getProps: context => {
      const tab = context.tab.kind === 'particle-edit' ? context.tab : null
      return {
        path: tab?.path ?? '',
        // Vanilla effects can be looked at and tested; a duplicate can be edited.
        readonly: !!tab && isVanillaResourcePath(tab.path),
        testEntity: tab?.testEntity ?? null,
        context: editorSessionContext<ParticlePreviewContext>(context.session),
        previewResource: context.session.resources.find(resource => resource.kind === 'preview'),
        links: context.session.resources.find(resource => resource.kind === 'collection'),
        actionState: context.actions.state,
        lspConnection: context.lspConnection,
        lspUri: context.lspUri,
        footerHints: context.actions.footerHints,
        class: 'h-full min-h-0',
        onStateChange: (state: unknown) => context.actions.emit({ type: 'state-change', state }),
        onOpenSource: (path: string) => context.actions.emit({ type: 'open-source', path }),
        onOpenTexture: (path: string) =>
          context.actions.emit({ type: 'open-with', openerId: 'image', path, split: true }),
        onOpenWith: (openerId: string, path: string, options?: ContributedFileOpenOptions) =>
          context.actions.emit({ type: 'open-with', openerId, path, split: true, options })
      }
    }
  }
]
