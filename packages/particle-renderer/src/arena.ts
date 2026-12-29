import type { MolangValue } from '@salpland/molang'
import { Matrix4, Quaternion, Vector2, Vector3, Vector4 } from 'three'
import { SeededRandom } from './prng'
import type { ParticleInspection } from './types'

/**
 * Structure-of-arrays particle storage. Every per-particle scalar and vector
 * lives in one typed-array column indexed by slot (`slot`, `slot * 2`,
 * `slot * 3` or `slot * 4`). Hot loops read and write these columns directly.
 *
 * Arrays are replaced when the arena grows, so callers must read a column from
 * this object after any operation that can acquire a particle instead of
 * holding the array across spawns.
 */
// Wide columns first so even odd capacities keep every view aligned.
// One backing allocation for simulation, UVs and the slot stack.
const SLOT_BYTES = 362
class ParticleColumns {
  age!: Float64Array
  lifetime!: Float64Array
  rotation!: Float64Array
  rotationRate!: Float64Array
  rotationDrag!: Float64Array
  travelledDistance!: Float64Array
  previousPlaneValue!: Float64Array
  randomValues!: Float64Array
  localPosition!: Float64Array
  worldPosition!: Float64Array
  localVelocity!: Float64Array
  worldVelocity!: Float64Array
  inheritedVelocity!: Float64Array
  inheritedLocalVelocity!: Float64Array
  previousWorldPosition!: Float64Array
  size!: Float64Array
  color!: Float64Array
  worldQuaternion!: Float64Array
  uvX!: Float32Array
  uvY!: Float32Array
  uvWidth!: Float32Array
  uvHeight!: Float32Array
  uvFrame!: Int32Array
  freeSlots!: Uint32Array
  hasPreviousPlaneValue!: Uint8Array
  uvReady!: Uint8Array

  grow(capacity: number) {
    const buffer = new ArrayBuffer(capacity * SLOT_BYTES)
    let offset = 0
    function column<T extends Float64Array | Float32Array | Uint8Array | Int32Array | Uint32Array>(
      type: new (buffer: ArrayBuffer, offset: number, size: number) => T,
      previous: T | undefined,
      components = 1
    ) {
      const next = new type(buffer, offset, capacity * components)
      if (previous) next.set(previous)
      offset += next.byteLength
      return next
    }
    this.age = column(Float64Array, this.age)
    this.lifetime = column(Float64Array, this.lifetime)
    this.rotation = column(Float64Array, this.rotation)
    this.rotationRate = column(Float64Array, this.rotationRate)
    this.rotationDrag = column(Float64Array, this.rotationDrag)
    this.travelledDistance = column(Float64Array, this.travelledDistance)
    this.previousPlaneValue = column(Float64Array, this.previousPlaneValue)
    this.randomValues = column(Float64Array, this.randomValues, 4)
    this.localPosition = column(Float64Array, this.localPosition, 3)
    this.worldPosition = column(Float64Array, this.worldPosition, 3)
    this.localVelocity = column(Float64Array, this.localVelocity, 3)
    this.worldVelocity = column(Float64Array, this.worldVelocity, 3)
    this.inheritedVelocity = column(Float64Array, this.inheritedVelocity, 3)
    this.inheritedLocalVelocity = column(Float64Array, this.inheritedLocalVelocity, 3)
    this.previousWorldPosition = column(Float64Array, this.previousWorldPosition, 3)
    this.size = column(Float64Array, this.size, 2)
    this.color = column(Float64Array, this.color, 4)
    this.worldQuaternion = column(Float64Array, this.worldQuaternion, 4)
    this.uvX = column(Float32Array, this.uvX)
    this.uvY = column(Float32Array, this.uvY)
    this.uvWidth = column(Float32Array, this.uvWidth)
    this.uvHeight = column(Float32Array, this.uvHeight)
    this.uvFrame = column(Int32Array, this.uvFrame)
    this.freeSlots = column(Uint32Array, this.freeSlots)
    this.hasPreviousPlaneValue = column(Uint8Array, this.hasPreviousPlaneValue)
    this.uvReady = column(Uint8Array, this.uvReady)
  }
}

/**
 * Three.js views over one column entry. They exist for non-hot callers such
 * as spawning, events, collisions and inspection; all instances of a view
 * class share one hidden class, unlike per-object `defineProperty` accessors.
 * The backing array is rebound when the arena grows.
 */
class ColumnVector3 extends Vector3 {
  array!: Float64Array
  offset!: number

  constructor(array: Float64Array, offset: number) {
    super()
    this.array = array
    this.offset = offset
  }

  /** Detached copies are plain vectors. */
  override clone(): this {
    return new Vector3(this.x, this.y, this.z) as this
  }
}

class ColumnVector2 extends Vector2 {
  array!: Float64Array
  offset!: number

  constructor(array: Float64Array, offset: number) {
    super()
    this.array = array
    this.offset = offset
  }

  override clone(): this {
    return new Vector2(this.x, this.y) as this
  }
}

class ColumnVector4 extends Vector4 {
  array!: Float64Array
  offset!: number

  constructor(array: Float64Array, offset: number) {
    super()
    this.array = array
    this.offset = offset
  }

  override clone(): this {
    return new Vector4(this.x, this.y, this.z, this.w) as this
  }
}

class ColumnQuaternion extends Quaternion {
  array!: Float64Array
  offset!: number

  constructor(array: Float64Array, offset: number) {
    super()
    this.array = array
    this.offset = offset
  }

  override clone(): this {
    return new Quaternion(this.x, this.y, this.z, this.w) as this
  }
}

type ColumnView = { array: Float64Array | undefined; offset: number }

// The base constructors assign their components before the view's backing
// array exists; those writes are dropped because new slots are initialized by
// the arena.
function defineComponents(prototype: object, names: readonly string[]) {
  for (let index = 0; index < names.length; index++) {
    Object.defineProperty(prototype, names[index]!, {
      configurable: true,
      enumerable: true,
      get(this: ColumnView) {
        return this.array![this.offset + index]
      },
      set(this: ColumnView, value: number) {
        const array = this.array
        if (array) array[this.offset + index] = value
      }
    })
  }
}

defineComponents(ColumnVector3.prototype, ['x', 'y', 'z'])
defineComponents(ColumnVector2.prototype, ['x', 'y'])
defineComponents(ColumnVector4.prototype, ['x', 'y', 'z', 'w'])
// Quaternion keeps its components in `_x`..`_w`; the public accessors and the
// change callback remain the base class implementation.
defineComponents(ColumnQuaternion.prototype, ['_x', '_y', '_z', '_w'])

/**
 * A stable per-slot handle. Scalars and vectors are views over the arena's
 * columns; Molang scopes and per-particle random generators stay objects.
 */
export class ParticleState {
  readonly slot: number
  activeIndex = -1
  /** Birth order since the last restart; the same after every seeded replay. */
  id = -1
  /** Absolute effect time at birth, in seconds. */
  bornAt = 0
  // Only inspection, collisions and a subset of facing modes need object views.
  private _localPosition?: ColumnVector3
  get localPosition() {
    return (this._localPosition ??= new ColumnVector3(this.columns.localPosition, this.slot * 3))
  }
  private _worldPosition?: ColumnVector3
  get worldPosition() {
    return (this._worldPosition ??= new ColumnVector3(this.columns.worldPosition, this.slot * 3))
  }
  private _localVelocity?: ColumnVector3
  get localVelocity() {
    return (this._localVelocity ??= new ColumnVector3(this.columns.localVelocity, this.slot * 3))
  }
  private _worldVelocity?: ColumnVector3
  get worldVelocity() {
    return (this._worldVelocity ??= new ColumnVector3(this.columns.worldVelocity, this.slot * 3))
  }
  private _inheritedVelocity?: ColumnVector3
  get inheritedVelocity() {
    return (this._inheritedVelocity ??= new ColumnVector3(
      this.columns.inheritedVelocity,
      this.slot * 3
    ))
  }
  private _inheritedLocalVelocity?: ColumnVector3
  get inheritedLocalVelocity() {
    return (this._inheritedLocalVelocity ??= new ColumnVector3(
      this.columns.inheritedLocalVelocity,
      this.slot * 3
    ))
  }
  private _previousWorldPosition?: ColumnVector3
  get previousWorldPosition() {
    return (this._previousWorldPosition ??= new ColumnVector3(
      this.columns.previousWorldPosition,
      this.slot * 3
    ))
  }
  private _size?: ColumnVector2
  get size() {
    return (this._size ??= new ColumnVector2(this.columns.size, this.slot * 2))
  }
  private _color?: ColumnVector4
  get color() {
    return (this._color ??= new ColumnVector4(this.columns.color, this.slot * 4))
  }
  private _worldQuaternion?: ColumnQuaternion
  get worldQuaternion() {
    return (this._worldQuaternion ??= new ColumnQuaternion(
      this.columns.worldQuaternion,
      this.slot * 4
    ))
  }
  readonly random = new SeededRandom()
  variables: Record<string, MolangValue> = Object.create(null) as Record<string, MolangValue>
  variablesShared = false
  variablesEpoch = -1
  spawnMatrix: Matrix4 = identityMatrix
  readonly spawnRotation = new Quaternion()
  private positionVariable?: [number, number, number]
  private directionVariable?: [number, number, number]
  get particlePositionVariable() {
    return (this.positionVariable ??= [0, 0, 0])
  }
  get particleDirectionVariable() {
    return (this.directionVariable ??= [0, 0, 0])
  }
  private readonly columns: ParticleColumns

  constructor(columns: ParticleColumns, slot: number) {
    this.columns = columns
    this.slot = slot
  }

  /** Rebind only views that have actually escaped. */
  rebind() {
    if (this._localPosition) this._localPosition.array = this.columns.localPosition
    if (this._worldPosition) this._worldPosition.array = this.columns.worldPosition
    if (this._localVelocity) this._localVelocity.array = this.columns.localVelocity
    if (this._worldVelocity) this._worldVelocity.array = this.columns.worldVelocity
    if (this._inheritedVelocity) this._inheritedVelocity.array = this.columns.inheritedVelocity
    if (this._inheritedLocalVelocity)
      this._inheritedLocalVelocity.array = this.columns.inheritedLocalVelocity
    if (this._previousWorldPosition)
      this._previousWorldPosition.array = this.columns.previousWorldPosition
    if (this._size) this._size.array = this.columns.size
    if (this._color) this._color.array = this.columns.color
    if (this._worldQuaternion) this._worldQuaternion.array = this.columns.worldQuaternion
  }

  get age() {
    return this.columns.age[this.slot]!
  }
  set age(value: number) {
    this.columns.age[this.slot] = value
  }
  get lifetime() {
    return this.columns.lifetime[this.slot]!
  }
  set lifetime(value: number) {
    this.columns.lifetime[this.slot] = value
  }
  get rotation() {
    return this.columns.rotation[this.slot]!
  }
  set rotation(value: number) {
    this.columns.rotation[this.slot] = value
  }
  get rotationRate() {
    return this.columns.rotationRate[this.slot]!
  }
  set rotationRate(value: number) {
    this.columns.rotationRate[this.slot] = value
  }
  get rotationDrag() {
    return this.columns.rotationDrag[this.slot]!
  }
  set rotationDrag(value: number) {
    this.columns.rotationDrag[this.slot] = value
  }
  get travelledDistance() {
    return this.columns.travelledDistance[this.slot]!
  }
  set travelledDistance(value: number) {
    this.columns.travelledDistance[this.slot] = value
  }
  get uvX() {
    return this.columns.uvX[this.slot]!
  }
  set uvX(value: number) {
    this.columns.uvX[this.slot] = value
  }
  get uvY() {
    return this.columns.uvY[this.slot]!
  }
  set uvY(value: number) {
    this.columns.uvY[this.slot] = value
  }
  get uvWidth() {
    return this.columns.uvWidth[this.slot]!
  }
  set uvWidth(value: number) {
    this.columns.uvWidth[this.slot] = value
  }
  get uvHeight() {
    return this.columns.uvHeight[this.slot]!
  }
  set uvHeight(value: number) {
    this.columns.uvHeight[this.slot] = value
  }
  get uvReady() {
    return this.columns.uvReady[this.slot] !== 0
  }
  set uvReady(value: boolean) {
    this.columns.uvReady[this.slot] = value ? 1 : 0
  }
  get uvFrame() {
    return this.columns.uvFrame[this.slot]!
  }
  set uvFrame(value: number) {
    this.columns.uvFrame[this.slot] = value
  }
  get previousPlaneValue(): number | undefined {
    return this.columns.hasPreviousPlaneValue[this.slot] !== 0
      ? this.columns.previousPlaneValue[this.slot]
      : undefined
  }
  set previousPlaneValue(value: number | undefined) {
    if (value === undefined) {
      this.columns.hasPreviousPlaneValue[this.slot] = 0
      return
    }
    this.columns.hasPreviousPlaneValue[this.slot] = 1
    this.columns.previousPlaneValue[this.slot] = value
  }
}

type ParticleArenaStats = {
  capacity: number
  growths: number
  poolMisses: number
}

const identityMatrix = new Matrix4()

/**
 * Reusable particle slots over structure-of-arrays columns, with stable
 * per-slot handles and inspection views.
 */
export class ParticleArena {
  readonly maxCapacity: number
  readonly activeParticles: ParticleState[]
  private views?: ParticleInspection[]
  get activeInspections(): ParticleInspection[] {
    if (this.views) return this.views
    const views: ParticleInspection[] = []
    for (const particle of this.activeParticles) views.push(this.inspect(particle))
    return (this.views = views)
  }
  private inspect(particle: ParticleState) {
    return (this.inspections[particle.slot] ??= new Inspection(particle))
  }
  readonly columns = new ParticleColumns()

  private readonly states: ParticleState[] = []
  private _capacity = 0
  private _activeCount = 0
  private freeCount = 0
  private _growths = 0
  private _poolMisses = 0

  constructor(maxCapacity: number, initialCapacity: number) {
    this.maxCapacity = Math.max(1, Math.floor(maxCapacity))
    this.activeParticles = []
    this.grow(Math.min(this.maxCapacity, Math.max(1, Math.floor(initialCapacity))))
  }

  get capacity() {
    return this._capacity
  }

  get activeCount() {
    return this._activeCount
  }

  get stats(): ParticleArenaStats {
    return { capacity: this._capacity, growths: this._growths, poolMisses: this._poolMisses }
  }

  resetStats() {
    this._growths = 0
    this._poolMisses = 0
  }

  acquire(): ParticleState | undefined {
    if (this.freeCount === 0) {
      if (this._capacity >= this.maxCapacity) return undefined
      this._poolMisses++
      this.grow(Math.min(this.maxCapacity, Math.max(this._capacity * 2, this._capacity + 1)))
    }
    const slot = this.columns.freeSlots[--this.freeCount]!
    const particle = (this.states[slot] ??= new ParticleState(this.columns, slot))
    particle.activeIndex = this._activeCount
    this.activeParticles[this._activeCount] = particle
    if (this.views) this.views[this._activeCount] = this.inspect(particle)
    this._activeCount++
    return particle
  }

  release(particle: ParticleState) {
    const index = particle.activeIndex
    if (index < 0 || index >= this._activeCount) return
    const lastIndex = this._activeCount - 1
    if (index !== lastIndex) {
      const replacement = this.activeParticles[lastIndex]!
      this.activeParticles[index] = replacement
      if (this.views) this.views[index] = this.views[lastIndex]!
      replacement.activeIndex = index
    }
    this._activeCount = lastIndex
    this.activeParticles.length = this._activeCount
    if (this.views) this.views.length = this._activeCount
    particle.activeIndex = -1
    this.columns.freeSlots[this.freeCount++] = particle.slot
  }

  clear() {
    while (this._activeCount > 0) this.release(this.activeParticles[this._activeCount - 1]!)
  }

  /** Drop scopes inherited from an earlier definition, including inactive slots. */
  resetVariables() {
    for (const particle of this.states) {
      if (!particle || particle.id < 0) continue
      particle.variables = Object.create(null)
      particle.variablesShared = false
    }
  }

  private grow(nextCapacity: number) {
    const oldCapacity = this._capacity
    if (nextCapacity <= oldCapacity) return
    const columns = this.columns
    columns.grow(nextCapacity)
    for (let slot = 0; slot < oldCapacity; slot++) this.states[slot]?.rebind()

    columns.lifetime.fill(1, oldCapacity)
    columns.uvWidth.fill(1, oldCapacity)
    columns.uvHeight.fill(1, oldCapacity)
    columns.uvFrame.fill(-1, oldCapacity)
    columns.size.fill(0.2, oldCapacity * 2)
    columns.color.fill(1, oldCapacity * 4)
    for (let slot = oldCapacity; slot < nextCapacity; slot++) {
      columns.worldQuaternion[slot * 4 + 3] = 1
      columns.freeSlots[this.freeCount++] = slot
    }
    this._capacity = nextCapacity
    if (oldCapacity > 0) this._growths++
  }

  private readonly inspections: ParticleInspection[] = []
}

/** Shared accessors keep inspection optional without exposing mutable simulation handles. */
class Inspection implements ParticleInspection {
  readonly #state: ParticleState
  constructor(state: ParticleState) {
    this.#state = state
  }
  get id() {
    return this.#state.id
  }
  get bornAt() {
    return this.#state.bornAt
  }
  get worldPosition() {
    return this.#state.worldPosition
  }
  get localPosition() {
    return this.#state.localPosition
  }
  get worldVelocity() {
    return this.#state.worldVelocity
  }
  get localVelocity() {
    return this.#state.localVelocity
  }
  get worldQuaternion() {
    return this.#state.worldQuaternion
  }
  get size() {
    return this.#state.size
  }
  get color() {
    return this.#state.color
  }
  get lifetime() {
    return this.#state.lifetime
  }
  get age() {
    return this.#state.age
  }
  get uvX() {
    return this.#state.uvX
  }
  get uvY() {
    return this.#state.uvY
  }
  get uvWidth() {
    return this.#state.uvWidth
  }
  get uvHeight() {
    return this.#state.uvHeight
  }
  get variables() {
    return this.#state.variables
  }
}
