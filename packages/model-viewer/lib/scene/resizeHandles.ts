import {
  BoxGeometry,
  CylinderGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Quaternion,
  Vector3,
  type Object3D,
  type Ray,
  type Raycaster
} from '@salplabs/scene'

type ResizeAxis = 0 | 1 | 2
type ResizeSide = 1 | -1
export type ResizeHandle = { axis: ResizeAxis; side: ResizeSide }

/** The move and rotate gizmos' axis colours and their hover colour. */
export const AXIS_COLORS = [0xff0000, 0x00ff00, 0x0000ff] as const
export const ACTIVE_COLOR = 0xffff00
/** The move and rotate gizmos' `setSize`, so all three gizmos are the same size on screen. */
const GIZMO_SIZE = 0.85
/** An arm's length and its tip's size, in gizmo units (Three's scale gizmo). */
const ARM = 0.5
const TIP = 0.08
/** Arms looking almost straight at the camera hide, as the other gizmos' do. */
const AXIS_HIDE_THRESHOLD = 0.99
const UP = new Vector3(0, 1, 0)

export function handleSize(camera: PerspectiveCamera | OrthographicCamera, position: Vector3) {
  const span =
    camera instanceof OrthographicCamera
      ? (camera.top - camera.bottom) / camera.zoom
      : position.distanceTo(camera.position) *
        Math.min((1.9 * Math.tan((camera.fov * Math.PI) / 360)) / camera.zoom, 7)
  return Math.max(0.00001, (span * GIZMO_SIZE) / 4)
}

type Arm = {
  handle: ResizeHandle
  group: Group
  stem: Mesh
  tip: Mesh
  picker: Mesh
  material: MeshBasicMaterial
}

const sameHandle = (left: ResizeHandle | null, right: ResizeHandle | null) =>
  !!left && !!right && left.axis === right.axis && left.side === right.side

/**
 * Six arms from a box's centre, one toward each face, in the box's own axes.
 * They look and size like the move gizmo (a constant size on screen, whatever
 * the box's size) and dragging one moves that face alone: the box grows or
 * shrinks on that side only.
 */
export class ResizeHandles {
  readonly group = new Group()
  private readonly arms: Arm[] = []
  private readonly stemGeometry = new CylinderGeometry(0.0075, 0.0075, ARM, 3).translate(
    0,
    ARM / 2,
    0
  )
  private readonly tipGeometry = new BoxGeometry(TIP, TIP, TIP).translate(0, TIP / 2, 0)
  /** A wide invisible cone along each arm, easier to grab than the arm itself. */
  private readonly pickerGeometry = new CylinderGeometry(0.2, 0, 0.6, 4).translate(0, 0.3, 0)
  private readonly pickerMaterial = new MeshBasicMaterial({ visible: false })
  private hovered: ResizeHandle | null = null
  private active: ResizeHandle | null = null
  /** How far the active arm is pulled out, in the box's units. */
  private stretch = 0
  /** Gizmo units per box unit along each axis, as last drawn. */
  private readonly center = new Vector3()
  private readonly parentScale = new Vector3()
  private readonly eye = new Vector3()
  private readonly rotation = new Quaternion()
  private readonly direction = new Vector3()
  private readonly unit = new Vector3(1, 1, 1)

  constructor() {
    this.group.name = '#resize-handles'
    for (const axis of [0, 1, 2] as const)
      for (const side of [1, -1] as const) {
        const handle = { axis, side } satisfies ResizeHandle
        const material = new MeshBasicMaterial({
          color: AXIS_COLORS[axis],
          depthTest: false,
          depthWrite: false,
          fog: false,
          toneMapped: false,
          transparent: true
        })
        const group = new Group()
        group.quaternion.setFromUnitVectors(UP, new Vector3().setComponent(axis, side))
        const stem = new Mesh(this.stemGeometry, material)
        const tip = new Mesh(this.tipGeometry, material)
        tip.position.y = ARM
        const picker = new Mesh(this.pickerGeometry, this.pickerMaterial)
        picker.userData.resize = handle
        for (const mesh of [stem, tip]) {
          mesh.renderOrder = 1001
          mesh.raycast = () => {}
        }
        group.add(stem, tip, picker)
        this.arms.push({ handle, group, stem, tip, picker, material })
        this.group.add(group)
      }
  }

  /** Sit on a box centred at `center`, in `parent`'s space. */
  attach(parent: Object3D, center: Vector3) {
    parent.add(this.group)
    this.place(center)
  }

  /** Move the gizmo to a box's centre. */
  place(center: Vector3) {
    this.group.position.copy(center)
  }

  /** Highlight the arm under the pointer (or none); true when that changed. */
  setHovered(handle: ResizeHandle | null): boolean {
    if (sameHandle(this.hovered, handle) || (!this.hovered && !handle)) return false
    this.hovered = handle
    this.paint()
    return true
  }

  /** The arm being dragged and how far it is pulled out (box units), or null when none is. */
  setActive(handle: ResizeHandle | null, stretch = 0) {
    this.active = handle
    this.stretch = handle ? stretch : 0
    this.paint()
  }

  private paint() {
    const lit = this.active ?? this.hovered
    for (const arm of this.arms)
      arm.material.color.set(
        sameHandle(arm.handle, lit) ? ACTIVE_COLOR : AXIS_COLORS[arm.handle.axis]
      )
  }

  /**
   * Keep the gizmo the move gizmo's size on screen, hide arms that point at
   * the camera and pull the dragged arm out to the pointer.
   */
  updateScale(camera: PerspectiveCamera | OrthographicCamera) {
    const parent = this.group.parent
    if (!parent) return
    parent.updateWorldMatrix(true, false)
    const position = this.center.copy(this.group.position).applyMatrix4(parent.matrixWorld)
    const size = handleSize(camera, position)
    const parentScale = this.parentScale
    parent.getWorldScale(parentScale)
    this.group.scale.set(size / parentScale.x, size / parentScale.y, size / parentScale.z)
    this.unit.set(parentScale.x / size, parentScale.y / size, parentScale.z / size)
    const eye =
      camera instanceof OrthographicCamera
        ? camera.getWorldDirection(this.eye).negate()
        : this.eye.subVectors(camera.position, position).normalize()
    const rotation = parent.getWorldQuaternion(this.rotation)
    for (const arm of this.arms) {
      const direction = this.direction
        .setScalar(0)
        .setComponent(arm.handle.axis, 1)
        .applyQuaternion(rotation)
      const dragging = sameHandle(arm.handle, this.active)
      // The dragged arm stays, so the drag never loses its handle.
      arm.group.visible = dragging || Math.abs(direction.dot(eye)) <= AXIS_HIDE_THRESHOLD
      const length = dragging
        ? Math.max(TIP, ARM + this.stretch * this.unit.getComponent(arm.handle.axis))
        : ARM
      arm.tip.position.y = length
      arm.stem.scale.y = length / ARM
    }
    this.group.updateMatrixWorld(true)
  }

  /** The handle a ray meets first, or null. */
  pick(raycaster: Raycaster): ResizeHandle | null {
    const pickers = this.arms.filter(arm => arm.group.visible).map(arm => arm.picker)
    const hit = raycaster.intersectObjects(pickers, false)[0]
    return hit ? (hit.object.userData.resize as ResizeHandle) : null
  }

  /**
   * The handle's axis in world space and where its tip sits, for dragging
   * along it; `scale` is world units per box unit along it.
   */
  axisLine(handle: ResizeHandle): { origin: Vector3; direction: Vector3; scale: number } {
    const arm = this.arms.find(entry => sameHandle(entry.handle, handle))!
    const origin = arm.tip.getWorldPosition(new Vector3())
    const parent = this.group.parent
    const direction = new Vector3().setComponent(handle.axis, 1)
    const parentScale = new Vector3(1, 1, 1)
    if (parent) {
      direction.transformDirection(parent.matrixWorld)
      parent.getWorldScale(parentScale)
    }
    return { origin, direction, scale: parentScale.getComponent(handle.axis) || 1 }
  }

  dispose() {
    this.group.removeFromParent()
    this.stemGeometry.dispose()
    this.tipGeometry.dispose()
    this.pickerGeometry.dispose()
    this.pickerMaterial.dispose()
    for (const arm of this.arms) arm.material.dispose()
  }
}

/** How far along a line (from `origin`, unit `direction`) a ray passes closest to it. */
export function closestLineParameter(ray: Ray, origin: Vector3, direction: Vector3): number {
  const x = origin.x - ray.origin.x,
    y = origin.y - ray.origin.y,
    z = origin.z - ray.origin.z
  const b = direction.dot(ray.direction)
  const d = direction.x * x + direction.y * y + direction.z * z
  const e = ray.direction.x * x + ray.direction.y * y + ray.direction.z * z
  const denominator = 1 - b * b
  // Looking straight down the axis: no drag along it.
  if (Math.abs(denominator) < 1e-6) return 0
  return (b * e - d) / denominator
}
