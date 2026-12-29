import {
  IDENTITY_MAT4,
  multiplyMat4,
  rotationMat4,
  transformPoint,
  translationMat4
} from './math'
import type { CompiledBounds, Mat4, Vec3 } from './types'

export const ITEM_DISPLAY_CONTEXTS = [
  'gui',
  'firstperson_righthand',
  'firstperson_lefthand',
  'thirdperson_righthand',
  'thirdperson_lefthand',
  'ground',
  'fixed',
  'head',
  'embedded',
  'shelf'
] as const
export type ItemDisplayContext = (typeof ITEM_DISPLAY_CONTEXTS)[number]

const VECTOR_FIELDS = ['translation', 'rotation', 'rotation_pivot', 'scale', 'scale_pivot'] as const
type VectorField = (typeof VECTOR_FIELDS)[number]
type DisplayValues = Record<VectorField, Vec3>

/** How a geometry's item is shown in one context, or why it cannot be. */
export type ItemDisplay =
  | { status: 'ready'; matrix: Mat4; values: DisplayValues; authored: VectorField[]; note: string }
  | { status: 'unavailable'; reason: string }

/** Microsoft's Item Display Transforms page; it documents none for `embedded` and `shelf`. */
export const ITEM_DISPLAY_DEFAULTS: Partial<
  Record<ItemDisplayContext, Record<'translation' | 'rotation' | 'scale', Vec3>>
> = {
  gui: { translation: [0, 0, 0], rotation: [30, 225, 0], scale: [0.625, 0.625, 0.625] },
  firstperson_righthand: { translation: [0, 0, 0], rotation: [0, 45, 0], scale: [0.4, 0.4, 0.4] },
  firstperson_lefthand: { translation: [0, 0, 0], rotation: [0, -135, 0], scale: [0.4, 0.4, 0.4] },
  thirdperson_righthand: {
    translation: [0, 2.5, 0],
    rotation: [75, 45, 0],
    scale: [0.375, 0.375, 0.375]
  },
  thirdperson_lefthand: {
    translation: [0, 2.5, 0],
    rotation: [75, 45, 0],
    scale: [0.375, 0.375, 0.375]
  },
  ground: { translation: [0, 3, 0], rotation: [0, 0, 0], scale: [0.25, 0.25, 0.25] },
  fixed: { translation: [0, 0, 0], rotation: [0, 0, 0], scale: [0.5, 0.5, 0.5] },
  head: { translation: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }
}

/** The documented range of each field. */
const RANGES: Record<VectorField, readonly [number, number]> = {
  translation: [-80, 80],
  rotation: [-360, 360],
  rotation_pivot: [-80, 80],
  scale: [0, 4],
  scale_pivot: [-80, 80]
}

/** The frame an item fits: one block, in model units. */
const FRAME_SIZE = 16
/** A model stands on its base; display transforms turn it about the block's centre. */
const BLOCK_CENTRE = translationMat4([0, -FRAME_SIZE / 2, 0])

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function scaleMat4([x, y, z]: Vec3): Mat4 {
  const matrix = [...IDENTITY_MAT4] as Mat4
  matrix[0] = x
  matrix[5] = y
  matrix[10] = z
  return matrix
}

/**
 * The matrix of a display transform, as Blockbench's display mode composes it
 * (Microsoft's page recommends that mode): XYZ Euler rotation, a left hand
 * mirrored in X, pivots in blocks. This is not the basis bones rotate in, and
 * compiled geometry is already in viewer space, so neither is converted again.
 */
export function itemDisplayMatrix(
  values: DisplayValues,
  leftHand: boolean,
  frame: Mat4 = BLOCK_CENTRE
): Mat4 {
  const [rx, ry, rz] = values.rotation
  const side = leftHand ? -1 : 1
  const rotation = multiplyMat4(
    rotationMat4([rx, 0, 0]),
    multiplyMat4(rotationMat4([0, side * ry, 0]), rotationMat4([0, 0, side * rz]))
  )
  const inUnits = (pivot: Vec3) => pivot.map(value => value * FRAME_SIZE) as Vec3
  const rotationPivot = inUnits(values.rotation_pivot)
  const turnedRotationPivot = transformPoint(rotation, rotationPivot)
  const turnedScalePivot = transformPoint(rotation, inUnits(values.scale_pivot))
  const position = values.translation.map(
    (value, axis) =>
      (axis === 0 ? side * value : value) +
      rotationPivot[axis]! -
      turnedRotationPivot[axis]! +
      (1 - values.scale[axis]!) * turnedScalePivot[axis]!
  ) as Vec3
  return multiplyMat4(
    translationMat4(position),
    multiplyMat4(rotation, multiplyMat4(scaleMat4(values.scale), frame))
  )
}

/** Centre the model and scale its largest side to one block; null when it has no volume. */
export function itemDisplayFit(bounds: CompiledBounds | null | undefined): Mat4 | null {
  if (!bounds || ![...bounds.min, ...bounds.max].every(Number.isFinite)) return null
  const extent = largestSide(bounds)
  if (extent <= 1e-8) return null
  const scale = FRAME_SIZE / extent
  const centre = bounds.max.map((value, axis) => (value + bounds.min[axis]!) / 2)
  return multiplyMat4(
    scaleMat4([scale, scale, scale]),
    translationMat4(centre.map(value => -value) as Vec3)
  )
}

const largestSide = (bounds: CompiledBounds) =>
  Math.max(...bounds.max.map((value, axis) => value - bounds.min[axis]!))

/** `1.21.110` as numbers; null for a version that is not `major.minor.patch`. */
function versionParts(version: string | null | undefined): number[] | null {
  return version && /^\d+\.\d+\.\d+$/.test(version) ? version.split('.').map(Number) : null
}

function atLeast(version: readonly number[], minimum: readonly number[]): boolean {
  for (const [index, part] of minimum.entries())
    if (version[index] !== part) return version[index]! > part
  return true
}

/**
 * How the game shows a geometry's item in `context`. Omitted fields use the
 * documented defaults; what the game or this preview cannot show says why.
 */
export function resolveItemDisplay(options: {
  formatVersion: string | null | undefined
  /** The geometry's `item_display_transforms`. */
  transforms: unknown
  context: ItemDisplayContext
  /** The geometry's rest bounds, which `fit_to_frame` measures. */
  bounds?: CompiledBounds | null
}): ItemDisplay {
  const { context, transforms } = options
  const unavailable = (reason: string): ItemDisplay => ({ status: 'unavailable', reason })
  const version = versionParts(options.formatVersion)
  if (!version || !atLeast(version, [1, 21, 20]))
    return unavailable('Display transforms need geometry format_version 1.21.20 or later.')
  if (transforms !== undefined && !isObject(transforms))
    return unavailable('item_display_transforms must be an object.')
  const source = transforms?.[context]
  if (source !== undefined && !isObject(source))
    return unavailable(`item_display_transforms.${context} must be an object.`)
  const defaults = ITEM_DISPLAY_DEFAULTS[context]
  if (!defaults) return unavailable(`Minecraft documents no default transform for "${context}".`)

  const values = {} as DisplayValues
  const authored: VectorField[] = []
  for (const field of VECTOR_FIELDS) {
    const value = source?.[field]
    if (value === undefined) {
      values[field] =
        field === 'rotation_pivot' || field === 'scale_pivot' ? [0, 0, 0] : defaults[field]
      continue
    }
    const [minimum, maximum] = RANGES[field]
    if (
      !Array.isArray(value) ||
      value.length !== 3 ||
      !value.every(part => typeof part === 'number' && part >= minimum && part <= maximum)
    )
      return unavailable(`${context}.${field} needs three numbers from ${minimum} to ${maximum}.`)
    values[field] = [...value] as Vec3
    authored.push(field)
  }

  let frame: Mat4 | undefined
  let note = ''
  if (context === 'gui') {
    const asked = source?.fit_to_frame ?? true
    if (typeof asked !== 'boolean') return unavailable('gui.fit_to_frame must be true or false.')
    // From 1.21.130 a model larger than its frame is always fitted.
    const forced =
      !asked &&
      atLeast(version, [1, 21, 130]) &&
      !!options.bounds &&
      largestSide(options.bounds) > FRAME_SIZE
    if (asked || forced) {
      const fit = itemDisplayFit(options.bounds)
      if (!fit) return unavailable('This geometry has no cubes to fit into the GUI frame.')
      frame = fit
    }
    if (forced)
      note =
        'From format 1.21.130 the game fits models larger than a block, whatever fit_to_frame says.'
  }
  return {
    status: 'ready',
    matrix: itemDisplayMatrix(values, context.endsWith('_lefthand'), frame),
    values,
    authored,
    note
  }
}
