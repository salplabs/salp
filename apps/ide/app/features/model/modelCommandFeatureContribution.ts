import { editAnimationSource, editModelSource } from '@salpland/editor-model/sourceCommands'
import { animationEditorDataPath } from '@salpland/editor-model'
import type { ModelCommandToolkit } from '~/workbench/agent/modelCommandToolkit'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { parseJsonc } from '@salpland/ide-runtime/browser'
export const modelCommandToolkit: ModelCommandToolkit = {
  id: 'model-commands',
  async model(source, identifier, commands) {
    return editModelSource(source, await parseJsonc(source), identifier, commands)
  },
  async animation(source, identifier, commands, path, read) {
    if (await read(animationEditorDataPath(path)))
      throw new Error(
        'This animation has curve metadata. Use the animation editor so its sidecar remains synchronized.'
      )
    return editAnimationSource(source, await parseJsonc(source), identifier, commands)
  },
  async particle(source, commands) {
    // Rejects a file that does not parse before a command touches it.
    await parseJsonc(source)
    const { editParticleSource } = await import('@salpland/editor-particle')
    return editParticleSource(source, commands)
  }
}
export const modelCommandFeatureContribution: IdeFeatureBody = {
  agentToolkits: [modelCommandToolkit]
}
