import { paneRenderer, type PaneContribution } from '~/workbench/editor/paneRegistrations'
import { TextureEditor } from './TextureEditor'
import { useTexturePane } from '../../runtime/editor/texture/useTexturePane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { textureEditorDefinitions } from '~/features/texture/textureEditorDefinitions'
import { studioPanelDescriptors } from '~/features/texture/studio/studioPanels'

const texturePanes: PaneContribution = {
  adapters: { image: useTexturePane },
  renderers: { texture: paneRenderer(TextureEditor) }
}

export const textureFeatureContribution: IdeFeatureBody = {
  panes: texturePanes,
  editors: textureEditorDefinitions,
  panels: () =>
    studioPanelDescriptors({ canAnimate: true, hasTextureSet: true, hasBiomeTint: true })
}
