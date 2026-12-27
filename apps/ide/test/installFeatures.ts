import { installIdeComposition } from '~/workbench/editor/ideComposition'
import { IdeFeatureCatalog, type IdeFeatureDescriptor } from '~/workbench/editor/ideFeatureCatalog'

export function installFeatures(features: readonly IdeFeatureDescriptor[]) {
  installIdeComposition(() => {
    const contributions = new IdeFeatureCatalog(features)
    return { contributions, dispose: () => contributions.dispose() }
  })
}
