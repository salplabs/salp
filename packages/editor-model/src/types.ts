export type ModelPreviewSelection = {
  geometries: string[]
  textures: string[]
  selectedGeometry: string | null
  selectedTexture: string | null
}

/** Render-context metadata declared by an attachable description. */
export type AttachablePreviewContext = {
  identifier: string | null
  materials: Record<string, unknown>
  /** Resolved project paths for texture aliases declared by the attachable. */
  materialTexturePaths?: Record<string, string>
  /** The biome tint each of a block's material instances takes. */
  materialTintMethods?: Record<string, string>
  /** A block's material instances without face dimming. */
  unshadedMaterials?: string[]
}

export type ResolvedPreviewAssets = {
  geometryPath: string
  geometryIdentifier: string | null
  /** All geometry ids from lightning cache (for the preview selector). */
  geometryIdentifiers: string[]
  texturePath: string | null
  /** Connected texture paths from lightning cache (client entity / block). */
  texturePaths?: string[]
  animationPaths: string[]
  attachableContext?: AttachablePreviewContext
}

/** Geometry + textures grouped for animation preview (geometry drives texture list). */
export type GroupedGeometryEntry = {
  geometryId: string
  geometryPath: string
  texturePaths: string[]
  attachableContext?: AttachablePreviewContext
}

export type AnimationOwner = {
  clientEntityPath: string
  geometries: GroupedGeometryEntry[]
}

export type ResolvedAnimationAssets = {
  animationPath: string
  /** Clip identifiers declared in the animation file. */
  animationIds: string[]
  owners: AnimationOwner[]
  /** Flat deduplicated geometry list for selectors (textures union per geometry). */
  geometries: GroupedGeometryEntry[]
}

/** Seed kinds that can resolve into a grouped model preview. */
export type GroupedPreviewSeedKind = 'geometry' | 'clientEntity' | 'block' | 'entity' | 'attachable'

/** What a model needs that neither the project nor vanilla has. */
export type MissingModelAssets = {
  /** The entity no client entity draws. */
  clientEntity?: string
  geometries: string[]
}

export type ResolvedGroupedPreviewAssets = {
  seedPath: string
  seedKind: GroupedPreviewSeedKind
  owners: AnimationOwner[]
  geometries: GroupedGeometryEntry[]
  missing?: MissingModelAssets
  attachableContext?: AttachablePreviewContext
}
