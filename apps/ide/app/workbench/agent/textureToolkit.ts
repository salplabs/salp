import type { TextureOperation } from '@salplabs/agent-host/textureContracts'

/**
 * What the agent's texture tools need from the texture feature: pixel operations from the texture
 * editor and UV faces from the model preview's mapping. The feature contributes the implementation
 * (`agentToolkits` in its contribution), so workbench code never imports editor packages itself.
 */

export type Rgba = [number, number, number, number]

export type FaceName = 'north' | 'south' | 'east' | 'west' | 'up' | 'down'

/** One face of one cube, as a texture-pixel rectangle. Flips say how it is mirrored on the model. */
export type FaceRegion = {
  bone: string
  cube: number
  face: FaceName
  x: number
  y: number
  w: number
  h: number
  flipX: boolean
  flipY: boolean
}

export type Palette = Map<string, Rgba>

export type { TextureOperation } from '@salplabs/agent-host/textureContracts'

export type EditOutcome = { image: ImageData; changed: number }

/** A geometry the tools can lay out, independent of the editor's document model. */
export type ToolkitGeometry = {
  identifier: string
  textureWidth: number | null
  textureHeight: number | null
  bones: readonly { name: string; cubes: number }[]
  /** Faces in pixels of a texture `scale` times the geometry's texture size. */
  faces(scale: number): FaceRegion[]
}

export type TextureToolkit = {
  id: 'texture'
  /** Every geometry in a parsed `.geo.json` document. */
  parseGeometries(json: unknown): ToolkitGeometry[]
  resolveFaces(regions: readonly FaceRegion[], target: unknown): FaceRegion[] | string
  parsePalette(value: unknown): Palette | string
  /** Apply operations in order; the first invalid one stops the batch. */
  applyOperations(input: {
    image: ImageData
    operations: readonly TextureOperation[]
    palette: Palette
    strict: boolean
    faces: readonly FaceRegion[] | null
  }): EditOutcome | string
  /** Every face filled in its bone's color, up lighter and down darker. */
  blockOutTexture(
    width: number,
    height: number,
    faces: readonly FaceRegion[],
    colors: ReadonlyMap<string, Rgba>
  ): ImageData
  boneColors(bones: readonly string[], given: Palette): Map<string, Rgba>
  colorHistogram(image: ImageData, limit?: number): { hex: string; count: number }[]
  uniqueColorCount(image: ImageData): number
  transparentShare(image: ImageData): number
  rgbaHex(rgba: Rgba | readonly number[]): string
  makeImage(width: number, height: number): ImageData
}

/** Names the face like the layout text: `head/north`, or `leg/1/north` when a bone has several cubes. */
export function regionLabel(region: FaceRegion, cubesInBone: number): string {
  return cubesInBone > 1
    ? `${region.bone}/${region.cube}/${region.face}`
    : `${region.bone}/${region.face}`
}
