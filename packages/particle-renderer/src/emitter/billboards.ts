import { BILLBOARD_STRIDE } from '@salplabs/pyrosome/billboards'
import { Vector3, worldMatrix } from '@salplabs/pyrosome/spatial'
import type { ParticleState } from '../arena'
import type { ParticleEffectInstance } from '../emitter'
import { number } from '../particleEvaluation'
import { type RendererBundle, commitBatch } from '../particleRendering'
import type { ParticleRenderOrder } from '../particleRenderOrder'
import { SeededRandom } from '../prng'

function writeUvRect(
  target: Float64Array,
  width: number,
  height: number,
  uvX: number,
  uvY: number,
  sizeWidth: number,
  sizeHeight: number
) {
  const safeWidth = Math.max(0.0001, sizeWidth)
  const safeHeight = Math.max(0.0001, sizeHeight)
  // Clamp the complete rectangle, not only its origin. This keeps an
  // authored atlas region inside the actual texture when an expression
  // temporarily produces a negative or overflowing UV.
  const left = Math.max(0, Math.min(width, uvX))
  const top = Math.max(0, Math.min(height, uvY))
  const right = Math.max(left, Math.min(width, uvX + safeWidth))
  const bottom = Math.max(top, Math.min(height, uvY + safeHeight))
  target[0] = left / width
  target[1] = top / height
  target[2] = (right - left) / width
  target[3] = (bottom - top) / height
}

type BillboardHost = Pick<
  ParticleEffectInstance,
  'program' | 'arena' | 'camera' | 'random' | 'billboardBatch' | 'expressions'
>

export class ParticleBillboards {
  readonly #uvRandom = new SeededRandom()
  readonly tempCameraPosition = new Vector3()
  #lastUvTextureWidth = 0
  #lastUvTextureHeight = 0
  pendingUpload = false

  constructor(private readonly host: BillboardHost) {}

  resetDimensions() {
    this.#lastUvTextureWidth = 0
    this.#lastUvTextureHeight = 0
  }

  prepareTexture(bundle: RendererBundle) {
    const program = this.host.program
    const { config } = program
    if (this.pendingUpload) {
      this.pendingUpload = false
      const [rawX, rawY] = config.textureSizeFromImage
      if ((rawX || rawY) && (config.textureUvEnabled || config.textureMode === 'animated')) {
        const image = bundle.texture
        const width = Math.max(1, number(image?.width, 1))
        const height = Math.max(1, number(image?.height, 1))
        const rect = this.#uvRect
        for (let index = 0; index < this.host.arena.activeCount; index++) {
          const particle = this.host.arena.activeParticles[index]!
          writeUvRect(
            rect,
            width,
            height,
            particle.uvX,
            particle.uvY,
            particle.uvWidth,
            particle.uvHeight
          )
          if (rawX) {
            particle.uvX = rect[0]!
            particle.uvWidth = rect[2]!
          }
          if (rawY) {
            particle.uvY = rect[1]!
            particle.uvHeight = rect[3]!
          }
        }
      }
      return true
    }
    for (let index = 0; index < this.host.arena.activeCount; index++) {
      this.host.arena.activeParticles[index]!.uvReady = false
    }
    return false
  }

  write(order: ParticleRenderOrder, bundle: RendererBundle | null, reuseUv: boolean) {
    const program = this.host.program
    const image = bundle?.texture ?? this.host.billboardBatch?.texture
    if (!image && !this.pendingUpload) return
    const imageWidth = Math.max(1, number(image?.width, 1))
    const imageHeight = Math.max(1, number(image?.height, 1))
    const fullTexture = program.fullTexture
    if (!bundle) {
      // UV assignments can feed the next motion step even when a seek skips the upload.
      for (let index = 0; index < this.host.arena.activeCount; index++)
        this.#sampleParticleUv(
          this.host.arena.activeParticles[index]!,
          imageWidth,
          imageHeight,
          fullTexture
        )
      return
    }
    // The shader consumes world coordinates directly, including locator poses.
    let renderParticles: readonly ParticleState[] = this.host.arena.activeParticles
    if (program.requiresTransparencySort) {
      const cameraPosition =
        this.host.camera &&
        this.tempCameraPosition.setFromMatrixPosition(worldMatrix(this.host.camera))
      if (cameraPosition) {
        renderParticles = order.sort(
          this.host.arena.activeParticles,
          this.host.arena.capacity,
          cameraPosition,
          this.host.arena.columns.worldPosition
        )
      }
    }
    const columns = this.host.arena.columns
    const worldPositions = columns.worldPosition
    const worldQuaternions = columns.worldQuaternion
    const sizes = columns.size
    const colors = columns.color
    const uvXs = columns.uvX
    const uvYs = columns.uvY
    const uvWidths = columns.uvWidth
    const uvHeights = columns.uvHeight
    const uvReady = columns.uvReady
    const constantUv = program.constantUv
    if (constantUv) this.#updateConstantUv(imageWidth, imageHeight, fullTexture)
    else if (
      program.uvConstantPerParticle &&
      (imageWidth !== this.#lastUvTextureWidth || imageHeight !== this.#lastUvTextureHeight)
    ) {
      uvReady.fill(0)
      this.#lastUvTextureWidth = imageWidth
      this.#lastUvTextureHeight = imageHeight
    }
    const uv = this.#constantUvRect
    const uvConstantPerParticle = program.uvConstantPerParticle || reuseUv
    const count = renderParticles.length
    if (!count) return commitBatch(bundle, 0)
    // A constant UV cannot execute per-particle expressions. Prove the other
    // columns match before gathering just XYZ in depth order. Check in arena
    // order so the comparison reads successive slots in the common case.
    if (constantUv && count >= 32 && !bundle.exposed) {
      const active = this.host.arena.activeParticles
      const first = active[0]!.slot
      let i = 1
      for (; i < count; i++) {
        const slot = active[i]!.slot
        if (
          !sameLane(sizes[slot * 2]!, sizes[first * 2]!) ||
          !sameLane(sizes[slot * 2 + 1]!, sizes[first * 2 + 1]!) ||
          !same4(colors, slot, first) ||
          !same4(worldQuaternions, slot, first)
        )
          break
      }
      if (i === count) {
        const out = bundle.writeCenters(renderParticles, worldPositions, this.host.arena.capacity)
        for (let j = 0; j < 4; j++) {
          out[j] = worldQuaternions[first * 4 + j]!
          out[6 + j] = colors[first * 4 + j]!
          out[10 + j] = uv[j]!
        }
        out[4] = sizes[first * 2]!
        out[5] = sizes[first * 2 + 1]!
        for (let j = 0; j < count; j++) {
          const slot = active[j]!.slot
          uvXs[slot] = uv[0]!
          uvYs[slot] = uv[1]!
          uvWidths[slot] = uv[2]!
          uvHeights[slot] = uv[3]!
          uvReady[slot] = 1
        }
        return
      }
    }
    const stream = bundle.begin(count, this.host.arena.capacity)
    for (let index = 0; index < count; index++) {
      const particle = renderParticles[index]!
      const slot = particle.slot
      const offset = index * BILLBOARD_STRIDE
      const slot2 = slot * 2
      const slot3 = slot * 3
      const slot4 = slot * 4
      stream[offset + 0] = worldPositions[slot3 + 0]!
      stream[offset + 1] = worldPositions[slot3 + 1]!
      stream[offset + 2] = worldPositions[slot3 + 2]!
      stream[offset + 3] = worldQuaternions[slot4 + 0]!
      stream[offset + 4] = worldQuaternions[slot4 + 1]!
      stream[offset + 5] = worldQuaternions[slot4 + 2]!
      stream[offset + 6] = worldQuaternions[slot4 + 3]!
      stream[offset + 7] = sizes[slot2]!
      stream[offset + 8] = sizes[slot2 + 1]!
      stream[offset + 9] = colors[slot4]!
      stream[offset + 10] = colors[slot4 + 1]!
      stream[offset + 11] = colors[slot4 + 2]!
      stream[offset + 12] = colors[slot4 + 3]!
      if (constantUv) {
        uvXs[slot] = uv[0]!
        uvYs[slot] = uv[1]!
        uvWidths[slot] = uv[2]!
        uvHeights[slot] = uv[3]!
        uvReady[slot] = 1
      } else if (!uvConstantPerParticle || uvReady[slot] === 0) {
        this.#sampleParticleUv(particle, imageWidth, imageHeight, fullTexture)
      }
      stream[offset + 13] = uvXs[slot]!
      stream[offset + 14] = uvYs[slot]!
      stream[offset + 15] = uvWidths[slot]!
      stream[offset + 16] = uvHeights[slot]!
    }
  }

  /** UV rectangle (x, y, width, height) shared by all particles when `constantUv`. */
  readonly #constantUvRect = new Float64Array(4)
  readonly #uvRect = new Float64Array(4)

  #updateConstantUv(imageWidth: number, imageHeight: number, fullTexture: boolean) {
    const program = this.host.program
    const { config } = program
    const width =
      fullTexture || config.textureSizeFromImage[0]
        ? imageWidth
        : Math.max(1, program.uvExpressions[0]!.staticValue!)
    const height =
      fullTexture || config.textureSizeFromImage[1]
        ? imageHeight
        : Math.max(1, program.uvExpressions[1]!.staticValue!)
    if (fullTexture) writeUvRect(this.#constantUvRect, width, height, 0, 0, width, height)
    else
      writeUvRect(
        this.#constantUvRect,
        width,
        height,
        program.uvExpressions[2]!.staticValue!,
        program.uvExpressions[3]!.staticValue!,
        program.uvExpressions[4]!.staticValue!,
        program.uvExpressions[5]!.staticValue!
      )
  }

  #sampleParticleUv(
    particle: ParticleState,
    imageWidth: number,
    imageHeight: number,
    fullTexture: boolean
  ) {
    // Camera moves and texture loads can redraw a frame, and seeks can skip it.
    // Sample UV randomness by particle and age, independent of simulation draws.
    const seed = Math.floor(this.host.arena.columns.randomValues[particle.slot * 4]! * 0x100000000)
    this.host.expressions.randomSource = this.#uvRandom.reset(seed ^ Math.round(particle.age * 1e6))
    try {
      this.#updateParticleUv(particle, imageWidth, imageHeight, fullTexture)
    } finally {
      this.host.expressions.randomSource = this.host.random
    }
  }

  #uvValue(particle: ParticleState, index: number) {
    const expression = this.host.program.uvExpressions[index]!
    return (
      expression.staticValue ?? this.host.expressions.evaluateCompiledParticle(particle, expression)
    )
  }

  #updateParticleUv(
    particle: ParticleState,
    imageWidth: number,
    imageHeight: number,
    fullTexture: boolean
  ) {
    const program = this.host.program
    const { config } = program
    const columns = this.host.arena.columns
    const slot = particle.slot
    const previousParticle = this.host.expressions.enterParticleContext(particle)
    this.host.expressions.restoreCurveSlots(particle)
    const width = fullTexture
      ? imageWidth
      : config.textureSizeFromImage[0]
        ? imageWidth
        : Math.max(1, this.#uvValue(particle, 0))
    const height = fullTexture
      ? imageHeight
      : config.textureSizeFromImage[1]
        ? imageHeight
        : Math.max(1, this.#uvValue(particle, 1))
    let uvX = this.#uvValue(particle, 2)
    let uvY = this.#uvValue(particle, 3)
    let sizeWidth = this.#uvValue(particle, 4)
    let sizeHeight = this.#uvValue(particle, 5)
    if (config.textureMode === 'animated') {
      const maxFrame = Math.max(1, Math.floor(this.#uvValue(particle, 12)))
      const age = columns.age[slot]!
      const lifetime = columns.lifetime[slot]!
      const frameClock = config.flipbookStretchToLifetime
        ? Math.max(0, Math.min(0.999999, age / Math.max(0.0001, lifetime)))
        : age
      let frame = config.flipbookStretchToLifetime
        ? Math.floor(frameClock * maxFrame) + 1
        : Math.floor(frameClock * Math.max(0, config.flipbookFps)) + 1
      if (config.flipbookLoop) frame = ((((frame - 1) % maxFrame) + maxFrame) % maxFrame) + 1
      else frame = Math.min(frame, maxFrame)
      if (columns.uvReady[slot] === 1 && columns.uvFrame[slot] === frame && program.fixedFlipbook) {
        this.host.expressions.leaveParticleContext(particle, previousParticle)
        return
      }
      const baseX = this.#uvValue(particle, 6)
      const baseY = this.#uvValue(particle, 7)
      const frameWidth = this.#uvValue(particle, 8)
      const frameHeight = this.#uvValue(particle, 9)
      const stepX = this.#uvValue(particle, 10)
      const stepY = this.#uvValue(particle, 11)
      if (frameWidth > 0 && frameHeight > 0) {
        columns.uvFrame[slot] = frame
        uvX = baseX + stepX * (frame - 1)
        uvY = baseY + stepY * (frame - 1)
        sizeWidth = frameWidth
        sizeHeight = frameHeight
      }
    }
    this.host.expressions.leaveParticleContext(particle, previousParticle)
    if (fullTexture) {
      uvX = 0
      uvY = 0
      sizeWidth = width
      sizeHeight = height
    }
    const rect = this.#uvRect
    writeUvRect(rect, width, height, uvX, uvY, sizeWidth, sizeHeight)
    // Evaluate writes on the effect's own clock. Keep image-relative axes in
    // pixels until the new atlas arrives so the old dimensions cannot clip them.
    const rawX = this.pendingUpload && !fullTexture && config.textureSizeFromImage[0]
    const rawY = this.pendingUpload && !fullTexture && config.textureSizeFromImage[1]
    columns.uvX[slot] = rawX ? uvX : rect[0]!
    columns.uvY[slot] = rawY ? uvY : rect[1]!
    columns.uvWidth[slot] = rawX ? sizeWidth : rect[2]!
    columns.uvHeight[slot] = rawY ? sizeHeight : rect[3]!
    columns.uvReady[slot] = 1
  }
}

// Keep distinct zero signs and leave NaN payloads in the individual records.
function sameLane(a: number, b: number) {
  return a === b && Object.is(a, b)
}

function same4(column: ArrayLike<number>, a: number, b: number) {
  a *= 4
  b *= 4
  return (
    sameLane(column[a]!, column[b]!) &&
    sameLane(column[a + 1]!, column[b + 1]!) &&
    sameLane(column[a + 2]!, column[b + 2]!) &&
    sameLane(column[a + 3]!, column[b + 3]!)
  )
}
