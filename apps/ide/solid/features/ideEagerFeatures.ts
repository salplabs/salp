/**
 * Features that stay on the cold composition graph: workbench shell editors
 * and toolkit metadata. Feature implementations register thin hosts
 * separately and load editors, panels and Agent toolkits on demand.
 */
import type { LazyIdeFeatureContribution } from '~/workbench/editor/ideFeatureCatalog'
import type { IdeFeatureRegistration } from '~/workbench/editor/ideComposition'
import { workbenchEditorDefinitions } from '~/workbench/editor/builtinEditorDefinitions'
import { workbenchFileOpeners } from '~/workbench/editor/workbenchFileOpeners'
import { workbenchPaneAdapters } from './workbenchPaneAdapters'
import { workbenchPaneRenderers } from './workbenchPaneRenderers'

export const workbenchFeatureContribution: IdeFeatureRegistration = {
  id: 'workbench',
  panes: { adapters: workbenchPaneAdapters, renderers: workbenchPaneRenderers },
  editors: workbenchEditorDefinitions,
  openers: workbenchFileOpeners
}

/** The texture editor's pixel operations and the model preview's UV mapping, lent to the IDE agent. */
export const textureAgentContribution: LazyIdeFeatureContribution = {
  id: 'texture-agent',
  agentToolkitIds: ['texture'],
  load: () =>
    import('./texture/textureAgentFeatureContribution').then(
      module => module.textureAgentFeatureContribution
    )
}

/** Agent inspection loads canonical engines without constructing studio sessions. */
export const modelAgentContribution: LazyIdeFeatureContribution = {
  id: 'model-agent',
  agentToolkitIds: ['model'],
  load: () =>
    import('~/features/model/agentModelToolkit').then(module => ({
      agentToolkits: [module.modelAgentToolkit]
    }))
}
export const particleAgentContribution: LazyIdeFeatureContribution = {
  id: 'particle-agent',
  agentToolkitIds: ['particle'],
  load: () =>
    import('~/features/particle/agentParticleToolkit').then(module => ({
      agentToolkits: [module.particleAgentToolkit]
    }))
}
/** The structure engine, block-state transforms and a flat-color renderer, without a Structure Studio session. */
export const structureAgentContribution: LazyIdeFeatureContribution = {
  id: 'structure-agent',
  agentToolkitIds: ['structure'],
  load: () =>
    import('~/features/structure/agentStructureToolkit').then(module => ({
      agentToolkits: [module.structureAgentToolkit]
    }))
}

/** Numeric model/animation commands load independently of the Model Studio and rendering toolkit. */
export const modelCommandContribution: LazyIdeFeatureContribution = {
  id: 'model-command-agent',
  agentToolkitIds: ['model-commands'],
  load: () =>
    import('./model/modelCommandFeatureContribution').then(
      module => module.modelCommandFeatureContribution
    )
}
