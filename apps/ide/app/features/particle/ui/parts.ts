import { isVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import type {
  IdeParticleEditTab,
  IdeParticlePreviewTab
} from '~/features/particle/particleContracts'
import {
  particleEditSessionDefinition,
  particlePreviewSessionDefinition
} from '~/features/particle/particleSessionDefinitions'
import type { ParticleStudioProps } from '~/features/particle/runtime/createParticleStudio'
import { editorParts } from '~/workbench/editor/defineEditor'
import { previewResourceFor } from '~/workbench/editor/editorBindings'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import { linkedFilesOf } from '~/workbench/editor/linkedFiles'
import type { SessionPane } from '~/workbench/editor/paneInput'
import { documentStudioPane } from '../../studio/ui/documentStudioPane'
import { ParticleEditor } from './ParticleEditor'

function particlePreviewProps(pane: SessionPane<IdeParticlePreviewTab>): ParticleStudioProps {
  const { tab, session, readonly } = pane.context()
  return {
    path: tab.path,
    readonly,
    context: editorSessionContext(session),
    previewResource: previewResourceFor(session)
  }
}

function particleEditProps(pane: SessionPane<IdeParticleEditTab>): ParticleStudioProps {
  const { tab, session, readonly, actions, lspConnection, lspUri } = pane.context()
  return {
    path: tab.path,
    // Vanilla effects can be looked at and tested; a duplicate can be edited.
    readonly: readonly || isVanillaResourcePath(tab.path),
    testEntity: tab.testEntity ?? null,
    context: editorSessionContext(session),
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
