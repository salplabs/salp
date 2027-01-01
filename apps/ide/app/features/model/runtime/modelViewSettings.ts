import { FACE_NAMES } from '@salplabs/editor-model'
export type ModelEditTool = ReturnType<typeof restoreModelView>['tool']
export type ModelCameraView = (typeof MODEL_CAMERA_VIEWS)[number]
export type ModelSidePanel = ReturnType<typeof restoreModelView>['sidePanel']

const MODEL_CAMERA_VIEWS = [
  'perspective',
  'front',
  'back',
  'left',
  'right',
  'top',
  'bottom',
  'side'
] as const

export type ModelViewportSettings = {
  projection: 'perspective' | 'orthographic'
  grid: boolean
  wireframe: boolean
  transformSpace: 'local' | 'world'
  /** Translation snap increment in model pixels. */
  snapStep: number
  /** Rotation snap increment in degrees. */
  rotationSnapStep: number
  /** Resizing a cube resizes the face mappings that fitted it. */
  keepUvFitted: boolean
}

export const MODEL_SNAP_STEPS = [1, 0.5, 0.25, 0.125, 0.0625] as const
export const MODEL_ROTATION_SNAP_STEPS = [45, 22.5, 15, 5, 1] as const

function pick<const T>(allowed: readonly T[], candidate: unknown, fallback: NoInfer<T>): T {
  return allowed.find(value => value === candidate) ?? fallback
}

export function restoreViewportSettings(value: unknown): ModelViewportSettings {
  const stored = storedRecord(value)
  return {
    projection: pick(['perspective', 'orthographic'] as const, stored.projection, 'perspective'),
    grid: typeof stored.grid === 'boolean' ? stored.grid : true,
    wireframe: typeof stored.wireframe === 'boolean' ? stored.wireframe : false,
    transformSpace: pick(['local', 'world'] as const, stored.transformSpace, 'local'),
    snapStep: pick(MODEL_SNAP_STEPS, stored.snapStep, 1),
    rotationSnapStep: pick(MODEL_ROTATION_SNAP_STEPS, stored.rotationSnapStep, 15),
    keepUvFitted: typeof stored.keepUvFitted === 'boolean' ? stored.keepUvFitted : true
  }
}

export function storedRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function storedBooleanRecord(value: unknown): Record<string, boolean> {
  return Object.fromEntries(
    Object.entries(storedRecord(value)).filter(([, entry]) => typeof entry === 'boolean')
  ) as Record<string, boolean>
}

export type ModelView = ReturnType<typeof restoreModelView>

export function restoreModelView(value: unknown) {
  const stored = storedRecord(value)
  return {
    texturePath: typeof stored.texturePath === 'string' ? stored.texturePath : null,
    selectedAnimation:
      typeof stored.selectedAnimation === 'string' ? stored.selectedAnimation : null,
    animateTime: typeof stored.animateTime === 'number' ? stored.animateTime : 0,
    timelineView: pick(['dope', 'graph'], stored.timelineView, 'dope'),
    sidePanel: pick(['none', 'texture', 'animate'], String(stored.sidePanel), 'none'),
    tool: pick(['select', 'move', 'rotate', 'scale', 'pivot'], String(stored.tool), 'select'),
    cameraView: pick(MODEL_CAMERA_VIEWS, String(stored.cameraView), 'perspective'),
    snap: typeof stored.snap === 'boolean' ? stored.snap : true,
    selectedFace: pick(FACE_NAMES, String(stored.selectedFace), 'north'),
    viewport: restoreViewportSettings(stored.viewport),
    expandedBones: storedBooleanRecord(stored.expandedBones),
    hiddenBones: storedBooleanRecord(stored.hiddenBones)
  }
}
