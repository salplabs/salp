import type { EntityState, ISingleAnimation } from '@salplabs/model-viewer/core'
import { scenarioFor } from './entityScenario'
import { loadEntityState } from './entityStateSources'
import { parseJsonc } from '~/workbench/agent/tools/jsonc'
import type { ModelToolkit } from '~/workbench/agent/tools/visualToolkit'
import { renderAgentFrames } from '~/workbench/preview/agentPreviewRenderer'
import { agentGeometry } from './agentModelToolkit'
import { loadGeometryParents } from './geometryParents'
import { MAIN_TEXTURE, PreviewModel } from './previewModel'

export async function renderAgentModel(input: Parameters<ModelToolkit['render']>[0]) {
  // Legacy parents another file defines resolve as thumbnails and Model Studio resolve them.
  const parent = input.geometrySources
    ? await loadGeometryParents({ ...input.geometrySources, parseJsonc }, input.value)
    : undefined
  const { geometry } = agentGeometry(input.value, input.identifier, parent ? { parent } : undefined)
  const model = new PreviewModel(
    geometry,
    new Map(input.texture ? [[MAIN_TEXTURE, input.texture]] : [])
  )
  try {
    await model.create()
    if (input.animation) {
      const animations = (input.animation as { animations?: Record<string, ISingleAnimation> })
        .animations
      const ids = Object.keys(animations ?? {})
      if (!input.animationId && ids.length !== 1)
        throw new Error(`Choose animation_id: ${ids.join(', ')}`)
      const id = input.animationId ?? ids[0]!
      if (!animations?.[id]) throw new Error(`Unknown animation_id ${id}.`)
      // Gameplay controllers, random expressions and implicit variables cannot be reproduced here.
      if (
        /\b(?:math\.(?:random|random_integer|die_roll|die_roll_integer)|(?:variable|v)\.)/i.test(
          JSON.stringify(animations[id])
        )
      )
        throw new Error(
          'This isolated animation preview does not support random expressions or implicit variables.'
        )
      model.animator.addAnimation(id, animations[id]!)
    }
    const animationId = input.animationId ?? model.animator.listAnimationIds()[0]
    const sources = input.geometrySources
    let entity: EntityState | undefined
    if (input.entityPath) {
      if (!sources) throw new Error('Entities cannot be resolved in this project.')
      entity = await loadEntityState(
        {
          readText: path => sources.readText(path),
          parseJsonc: async text => parseJsonc(text),
          requestLightningFind: params => sources.requestLightningFind(params)
        },
        input.entityPath
      )
      if (!entity.definition)
        throw new Error(`${input.entityPath} is not a client entity or attachable.`)
    }
    // An entity runs from rest to each frame's time, as the Play dock runs it.
    const STEP = 1 / 20
    const runEntity = (time: number) => {
      if (!entity) return
      let clock = 0
      model.setEntityRendering(true)
      model.animator.setEntity(
        entity,
        scenarioFor(input.scenario ?? {}, () => clock)
      )
      model.tick(0)
      while (clock + 1e-9 < time) {
        const step = Math.min(STEP, time - clock)
        clock += step
        model.tick(step)
      }
    }
    return await renderAgentFrames({
      root: model.getGroup(),
      isCurrent: input.isCurrent,
      frames: input.times.flatMap(time =>
        input.views.map(view => ({ time, view, label: `${view} · ${time}s` }))
      ),
      beforeFrame: time => {
        if (entity) runEntity(time)
        else if (animationId) model.animator.seek(animationId, time)
      }
    })
  } finally {
    model.dispose()
  }
}
