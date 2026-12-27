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
class ParticleColumns {
  age = new Float64Array(0)
  lifetime = new Float64Array(0)
  rotation = new Float64Array(0)
  rotationRate = new Float64Array(0)
  rotationDrag = new Float64Array(0)
  travelledDistance = new Float64Array(0)
  previousPlaneValue = new Float64Array(0)
  hasPreviousPlaneValue = new Uint8Array(0)
  uvX = new Float32Array(0)
  uvY = new Float32Array(0)
  uvWidth = new Float32Array(0)
  uvHeight = new Float32Array(0)
  uvReady = new Uint8Array(0)
  uvFrame = new Int32Array(0)
  /** Four values per slot. */
  randomValues = new Float64Array(0)
  /** Three values per slot. */
  localPosition = new Float64Array(0)
  worldPosition = new Float64Array(0)
  localVelocity = new Float64Array(0)
  worldVelocity = new Float64Array(0)
  inheritedVelocity = new Float64Array(0)
  inheritedLocalVelocity = new Float64Array(0)
  acceleration = new Float64Array(0)
  previousWorldPosition = new Float64Array(0)
  /** Two values per slot. */
  size = new Float64Array(0)
  /** Four values per slot (x, y, z, w). */
  color = new Float64Array(0)
  /** Four values per slot (x, y, z, w). */
  worldQuaternion = new Float64Array(0)

  grow(capacity: number) {
    this.age = grown(this.age, capacity)
    this.lifetime = grown(this.lifetime, capacity)
    this.rotation = grown(this.rotation, capacity)
    this.rotationRate = grown(this.rotationRate, capacity)
    this.rotationDrag = grown(this.rotationDrag, capacity)
    this.travelledDistance = grown(this.travelledDistance, capacity)
    this.previousPlaneValue = grown(this.previousPlaneValue, capacity)
    this.hasPreviousPlaneValue = grown(this.hasPreviousPlaneValue, capacity)
    this.uvX = grown(this.uvX, capacity)
    this.uvY = grown(this.uvY, capacity)
    this.uvWidth = grown(this.uvWidth, capacity)
    this.uvHeight = grown(this.uvHeight, capacity)
    this.uvReady = grown(this.uvReady, capacity)
    this.uvFrame = grown(this.uvFrame, capacity)
    this.randomValues = grown(this.randomValues, capacity * 4)
    this.localPosition = grown(this.localPosition, capacity * 3)
    this.worldPosition = grown(this.worldPosition, capacity * 3)
    this.localVelocity = grown(this.localVelocity, capacity * 3)
    this.worldVelocity = grown(this.worldVelocity, capacity * 3)
    this.inheritedVelocity = grown(this.inheritedVelocity, capacity * 3)
    this.inheritedLocalVelocity = grown(this.inheritedLocalVelocity, capacity * 3)
    this.acceleration = grown(this.acceleration, capacity * 3)
    this.previousWorldPosition = grown(this.previousWorldPosition, capacity * 3)
    this.size = grown(this.size, capacity * 2)
    this.color = grown(this.color, capacity * 4)
    this.worldQuaternion = grown(this.worldQuaternion, capacity * 4)
  }
}

type NumericArray = Float32Array | Float64Array | Int32Array | Uint8Array | Uint32Array

function grown<T extends NumericArray>(array: T, length: number): T {
  const result = new (array.constructor as { new (length: number): T })(length)
  result.set(array as never)
  return result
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
  readonly localPosition: ColumnVector3
  readonly worldPosition: ColumnVector3
  readonly localVelocity: ColumnVector3
  readonly worldVelocity: ColumnVector3
  readonly inheritedVelocity: ColumnVector3
  readonly inheritedLocalVelocity: ColumnVector3
  readonly acceleration: ColumnVector3
  readonly previousWorldPosition: ColumnVector3
  readonly size: ColumnVector2
  readonly color: ColumnVector4
  readonly worldQuaternion: ColumnQuaternion
  readonly random = new SeededRandom()
  randomValues: Float64Array
  variables: Record<string, MolangValue> = Object.create(null) as Record<string, MolangValue>
  variablesShared = false
  variablesEpoch = -1
  spawnMatrix: Matrix4 = identityMatrix
  readonly spawnRotation = new Quaternion()
  readonly particlePositionVariable: [number, number, number] = [0, 0, 0]
  readonly particleDirectionVariable: [number, number, number] = [0, 0, 0]
  private readonly columns: ParticleColumns

  constructor(columns: ParticleColumns, slot: number) {
    this.columns = columns
    this.slot = slot
    const offset3 = slot * 3
    this.localPosition = new ColumnVector3(columns.localPosition, offset3)
    this.worldPosition = new ColumnVector3(columns.worldPosition, offset3)
    this.localVelocity = new ColumnVector3(columns.localVelocity, offset3)
    this.worldVelocity = new ColumnVector3(columns.worldVelocity, offset3)
    this.inheritedVelocity = new ColumnVector3(columns.inheritedVelocity, offset3)
    this.inheritedLocalVelocity = new ColumnVector3(columns.inheritedLocalVelocity, offset3)
    this.acceleration = new ColumnVector3(columns.acceleration, offset3)
    this.previousWorldPosition = new ColumnVector3(columns.previousWorldPosition, offset3)
    this.size = new ColumnVector2(columns.size, slot * 2)
    this.color = new ColumnVector4(columns.color, slot * 4)
    this.worldQuaternion = new ColumnQuaternion(columns.worldQuaternion, slot * 4)
    this.randomValues = columns.randomValues.subarray(slot * 4, slot * 4 + 4)
  }

  /** Point the views at the arrays installed by the latest arena growth. */
  rebind() {
    const columns = this.columns
    this.localPosition.array = columns.localPosition
    this.worldPosition.array = columns.worldPosition
    this.localVelocity.array = columns.localVelocity
    this.worldVelocity.array = columns.worldVelocity
    this.inheritedVelocity.array = columns.inheritedVelocity
    this.inheritedLocalVelocity.array = columns.inheritedLocalVelocity
    this.acceleration.array = columns.acceleration
    this.previousWorldPosition.array = columns.previousWorldPosition
    this.size.array = columns.size
    this.color.array = columns.color
    this.worldQuaternion.array = columns.worldQuaternion
    this.randomValues = columns.randomValues.subarray(this.slot * 4, this.slot * 4 + 4)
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
  readonly activeInspections: ParticleInspection[]
  readonly columns = new ParticleColumns()

  private freeSlotArray = new Uint32Array(0)
  private readonly states: ParticleState[] = []
  private _capacity = 0
  private _activeCount = 0
  private freeCount = 0
  private _growths = 0
  private _poolMisses = 0

  constructor(maxCapacity: number, initialCapacity: number) {
    this.maxCapacity = Math.max(1, Math.floor(maxCapacity))
    this.activeParticles = []
    this.activeInspections = []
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
    const slot = this.freeSlotArray[--this.freeCount]!
    const particle = this.states[slot]!
    particle.activeIndex = this._activeCount
    this.activeParticles[this._activeCount] = particle
    this.activeInspections[this._activeCount] = this.inspections[slot]!
    this._activeCount++
    this.activeParticles.length = this._activeCount
    this.activeInspections.length = this._activeCount
    return particle
  }

  release(particle: ParticleState) {
    const index = particle.activeIndex
    if (index < 0 || index >= this._activeCount) return
    const lastIndex = this._activeCount - 1
    if (index !== lastIndex) {
      const replacement = this.activeParticles[lastIndex]!
      this.activeParticles[index] = replacement
      this.activeInspections[index] = this.inspections[replacement.slot]!
      replacement.activeIndex = index
    }
    this._activeCount = lastIndex
    this.activeParticles.length = this._activeCount
    this.activeInspections.length = this._activeCount
    particle.activeIndex = -1
    this.freeSlotArray[this.freeCount++] = particle.slot
  }

  clear() {
    while (this._activeCount > 0) this.release(this.activeParticles[this._activeCount - 1]!)
  }

  /** Drop scopes inherited from an earlier definition, including inactive slots. */
  resetVariables() {
    for (const particle of this.states) {
      if (particle.id < 0) continue
      particle.variables = Object.create(null)
      particle.variablesShared = false
    }
  }

  private grow(nextCapacity: number) {
    const oldCapacity = this._capacity
    if (nextCapacity <= oldCapacity) return
    this.freeSlotArray = grown(this.freeSlotArray, nextCapacity)
    const columns = this.columns
    columns.grow(nextCapacity)
    for (let slot = 0; slot < oldCapacity; slot++) this.states[slot]!.rebind()

    for (let slot = oldCapacity; slot < nextCapacity; slot++) {
      const state = new ParticleState(columns, slot)
      columns.lifetime[slot] = 1
      columns.uvWidth[slot] = 1
      columns.uvHeight[slot] = 1
      columns.uvFrame[slot] = -1
      columns.size[slot * 2] = 0.2
      columns.size[slot * 2 + 1] = 0.2
      columns.color.fill(1, slot * 4, slot * 4 + 4)
      columns.worldQuaternion[slot * 4 + 3] = 1
      this.states[slot] = state
      this.inspections[slot] = this.createInspection(state)
      this.freeSlotArray[this.freeCount++] = slot
    }
    this._capacity = nextCapacity
    if (oldCapacity > 0) this._growths++
  }

  private readonly inspections: ParticleInspection[] = []

  private createInspection(state: ParticleState): ParticleInspection {
    return {
      get id() {
        return state.id
      },
      get bornAt() {
        return state.bornAt
      },
      get worldPosition() {
        return state.worldPosition
      },
      get localPosition() {
        return state.localPosition
      },
      get worldVelocity() {
        return state.worldVelocity
      },
      get localVelocity() {
        return state.localVelocity
      },
      get worldQuaternion() {
        return state.worldQuaternion
      },
      get size() {
        return state.size
      },
      get color() {
        return state.color
      },
      get lifetime() {
        return state.lifetime
      },
      get age() {
        return state.age
      },
      get uvX() {
        return state.uvX
      },
      get uvY() {
        return state.uvY
      },
      get uvWidth() {
        return state.uvWidth
      },
      get uvHeight() {
        return state.uvHeight
      },
      get variables() {
        return state.variables
      }
    }
  }
}
