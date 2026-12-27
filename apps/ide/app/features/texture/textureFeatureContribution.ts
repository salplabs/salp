import {
  nativeRenderer,
  type NativeEditorContribution
} from '../../../solid/editor/nativeRegistrations'
import { TextureEditor } from '../../../solid/features/texture/TextureEditor'
import { useNativeTexturePane } from '../../../solid/runtime/editor/texture/useNativeTexturePane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { textureEditorDefinitions } from './textureEditorDefinitions'
import { studioPanelDescriptors } from './studio/studioPanels'

const textureNativeEditors: NativeEditorContribution = {
  adapters: { image: useNativeTexturePane },
  renderers: { texture: nativeRenderer(TextureEditor) }
}

/** Full Texture Studio contribution. */
export const textureFeatureContribution: IdeFeatureBody = {
  native: textureNativeEditors,
  editors: textureEditorDefinitions,
  panels: () =>
    studioPanelDescriptors({ canAnimate: true, hasTextureSet: true, hasBiomeTint: true })
}
