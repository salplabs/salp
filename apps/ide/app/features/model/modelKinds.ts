import { bedrockFileType, resolveBedrockFileType } from '~/utils/bedrockFileTypes'

export type ModelPreviewSeedKind = 'geometry' | 'clientEntity' | 'block' | 'entity' | 'attachable'

function modelPreviewSeedKindForType(id: string | null | undefined): ModelPreviewSeedKind | null {
  return id === 'geometry' ||
    id === 'clientEntity' ||
    id === 'block' ||
    id === 'entity' ||
    id === 'attachable'
    ? id
    : null
}

/** Whether a project file can seed a 3D model preview. */
export function modelPreviewSeedKindForPath(path: string): ModelPreviewSeedKind | null {
  return modelPreviewSeedKindForType(bedrockFileType(path))
}

/** Resolve through Rust before deriving a model seed outside reactive UI. */
export async function resolveModelPreviewSeedKind(
  path: string
): Promise<ModelPreviewSeedKind | null> {
  await resolveBedrockFileType(path)
  return modelPreviewSeedKindForPath(path)
}

/** Direct Bedrock geometry documents that can be edited in the Model Studio. */
export function supportsModelEdit(path: string): boolean {
  return bedrockFileType(path) === 'geometry'
}

export function supportsAnimationEditType(id: string | null | undefined): boolean {
  return id === 'clientAnimation'
}

/** Files Model Studio opens: a geometry, or what draws one (an entity, attachable or block). */
export function supportsModelEditSeedType(id: string | null | undefined): boolean {
  return id === 'geometry' || id === 'clientEntity' || id === 'attachable' || id === 'block'
}
