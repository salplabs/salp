import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { textureAgentToolkit } from './agentTextureToolkit'

/** Pixel and UV implementations load on the first Agent texture request. */
export const textureAgentFeatureContribution: IdeFeatureBody = {
  agentToolkits: [textureAgentToolkit]
}
