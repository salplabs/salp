import {
  geometryEntryFromValue,
  geometryIdentifiersFromValue,
  transformOldModels,
  type GeometrySelectOptions
} from '@salplabs/editor-model'
import {
  compileBedrockGeometry,
  compiledElements,
  compiledFaces,
  type IGeoSchema
} from '@salplabs/model-viewer/core'
import type { ModelToolkit } from '~/workbench/agent/tools/visualToolkit'

export function agentGeometry(
  value: unknown,
  identifier?: string,
  options?: GeometrySelectOptions
): { geometry: IGeoSchema; identifiers: string[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a Bedrock geometry document.')
  const entries = transformOldModels(value as Record<string, unknown>)['minecraft:geometry']
  if (!Array.isArray(entries) || !entries.length) throw new Error('No Bedrock geometries found.')
  const identifiers = geometryIdentifiersFromValue(value)
  if (!identifier && entries.length > 1)
    throw new Error(`Choose geometry_id: ${identifiers.join(', ')}`)
  // The selection Model Studio previews, with legacy inheritance resolved.
  const geometry = (geometryEntryFromValue(value, identifier, options) ?? undefined) as
    | IGeoSchema
    | undefined
  if (!geometry)
    throw new Error(`Unknown geometry_id ${identifier}. Available: ${identifiers.join(', ')}`)
  if (
    (geometry.bones?.length ?? 0) > 256 ||
    (geometry.bones ?? []).reduce((count, bone) => count + (bone.cubes?.length ?? 0), 0) > 4096
  )
    throw new Error('Model inspection supports at most 256 bones and 4096 cubes.')
  if (
    identifiers.some(id => id.length > 128) ||
    (geometry.bones ?? []).some(bone => typeof bone.name !== 'string' || bone.name.length > 128)
  )
    throw new Error(
      'Model identifiers and bone names must fit the 128-character inspection budget.'
    )
  for (const bone of geometry.bones ?? [])
    if (bone.poly_mesh && JSON.stringify(bone.poly_mesh).length > 500_000)
      throw new Error('Poly mesh exceeds the bounded inspection budget.')
  return { geometry, identifiers }
}

export const modelAgentToolkit: ModelToolkit = {
  id: 'model',
  inspect(value, identifier) {
    const { geometry, identifiers } = agentGeometry(value, identifier)
    const compiled = compileBedrockGeometry(geometry)
    // The agent reports cube faces; poly-mesh polygons have no direction.
    const faces = compiledFaces(compiled, { cubesOnly: true })
    const elements = compiledElements(compiled)
    return {
      identifier: geometry.description?.identifier ?? '',
      identifiers,
      bounds: compiled.bounds,
      textureSize: compiled.textureSize,
      bones: compiled.bones.map(bone => ({
        name: bone.name,
        parent: compiled.bones[bone.parentIndex]?.name ?? null,
        cubes: elements.filter(
          element => element.boneIndex === bone.index && element.kind === 'cube'
        ).length,
        pivot: bone.pivot,
        rotation: bone.rotation
      })),
      faces: faces.map(face => ({
        bone: compiled.bones[face.boneIndex]!.name,
        cube: face.cubeIndex!,
        direction: face.direction!,
        material: face.materialInstance,
        uv: Array.from(compiled.uvs.slice(face.vertexStart * 2, (face.vertexStart + 4) * 2))
      })),
      materials: [...new Set(faces.map(face => face.materialInstance ?? 'default'))],
      diagnostics: compiled.diagnostics
    }
  },
  async render(input) {
    return (await import('./agentModelPreview')).renderAgentModel(input)
  }
}
