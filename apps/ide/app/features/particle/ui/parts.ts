import { type IdeParticlePreviewTab, type IdeParticleEditTab } from '../particleContracts'
import {
  type EditorSessionFactoryContext,
  type SessionDefinition
} from '~/workbench/editor/editorDefinitions'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { acquireLinkedFiles, linkedFilesOf } from '~/workbench/editor/linkedFiles'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import { particlePreviewActions, particlePreviewSettingsActions } from '../particlePreviewActions'
import { particleActionAdapter } from '../particleActionAdapter'
import { isVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { type ParticleStudioProps } from '../runtime/createParticleStudio'
import { editorParts } from '~/workbench/editor/defineEditor'
import { previewResourceFor } from '~/workbench/editor/editorBindings'
import { type PaneFor } from '~/workbench/editor/paneInput'
import { documentStudioPane } from '~/workbench/studio/ui/documentStudioPane'
import { ParticleEditor } from './ParticleEditor'

export function createParticleEditSession(
  context: EditorSessionFactoryContext<IdeParticleEditTab>
) {
  const { sourceResource, previewResource, services } = createSessionTools(context)
  const handle = sourceResource(context.tab.path, { readsJson: true })
  return {
    resources: [
      handle,
      previewResource('particle', context.tab.path),
      acquireLinkedFiles(context, { readsJson: true })
    ],
    context: services.contexts.particle
  }
}

export function createParticlePreviewSession(
  context: EditorSessionFactoryContext<IdeParticlePreviewTab>
) {
  const { sourceResource, previewResource, services } = createSessionTools(context)
  return {
    resources: [
      sourceResource(context.tab.path, { readsJson: true }),
      previewResource('particle', context.tab.path)
    ],
    context: services.contexts.particle
  }
}

export const particlePreviewSessionDefinition = {
  kind: 'particle-preview',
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
  }
} satisfies SessionDefinition<IdeParticlePreviewTab>

export const particleEditSessionDefinition = {
  kind: 'particle-edit',
  createViewState: () => ({ cameraView: 'perspective', panels: null }),
  createSession: createParticleEditSession,
  actionAdapter: particleActionAdapter
} satisfies SessionDefinition<IdeParticleEditTab>

function particlePreviewProps(
  pane: PaneFor<typeof particlePreviewSessionDefinition>
): ParticleStudioProps {
  const { tab, session, readonly } = pane.context()
  return {
    path: tab.path,
    readonly,
    context: session.context,
    previewResource: previewResourceFor(session)
  }
}

function particleEditProps(
  pane: PaneFor<typeof particleEditSessionDefinition>
): ParticleStudioProps {
  const { tab, session, readonly, actions, lspConnection, lspUri } = pane.context()
  return {
    path: tab.path,
    // Vanilla effects can be looked at and tested; a duplicate can be edited.
    readonly: readonly || isVanillaResourcePath(tab.path),
    testEntity: tab.testEntity ?? null,
    context: session.context,
    previewResource: previewResourceFor(session),
    links: linkedFilesOf(session),
    actionState: actions.state,
    lspConnection,
    lspUri,
    footerHints: actions.footerHints,
    onStateChange: state => pane.emit({ type: 'state-change', state }),
    onOpenSource: path => pane.emit({ type: 'open-source', path }),
    onOpenTexture: path => pane.emit({ type: 'open-with', openerId: 'image', path, split: true }),
    onOpenWith: (openerId, path, options) =>
      pane.emit({ type: 'open-with', openerId, path, split: true, options })
  }
}

export const particlePreviewParts = editorParts({
  session: particlePreviewSessionDefinition,
  createPane: pane => documentStudioPane(pane, () => particlePreviewProps(pane)),
  component: ParticleEditor
})
export const particleEditParts = editorParts({
  session: particleEditSessionDefinition,
  createPane: pane => documentStudioPane(pane, () => particleEditProps(pane), ['actionState']),
  component: ParticleEditor
})
