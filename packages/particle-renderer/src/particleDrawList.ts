import type { RendererBundle as Batch } from './particleRendering'
import type { ParticleRuntime } from './runtime'
import type { BillboardDraw, BillboardSurface } from '@salplabs/pyrosome/billboards'

type Draw = { source: Batch; draw: BillboardDraw }
function byOrder(a: Draw, b: Draw) {
  return order[a.source.mode] - order[b.source.mode]
}
const order = { opaque: 0, alpha: 0, blend: 1, add: 2 }

export class ParticleDrawList {
  private readonly draws: Draw[] = []
  private readonly ordered: Draw[] = []
  heldBytes(runtime: ParticleRuntime | undefined, textures: Set<Batch['texture']>) {
    let bytes = 0
    // Each arena's simulation columns share one backing allocation.
    if (runtime)
      for (const effect of runtime.effects) bytes += effect.arena.columns.age.buffer.byteLength
    for (const { source, draw } of this.draws) {
      bytes += source.heldBytes() + draw.heldBytes()
      const image = source.texture
      if (textures.has(image)) continue
      textures.add(image)
      bytes += image.width * image.height * 8
    }
    return bytes
  }
  dispose() {
    for (const entry of this.draws) entry.draw.dispose()
    this.draws.length = this.ordered.length = 0
  }
  render(
    renderer: BillboardSurface,
    runtime: ParticleRuntime,
    matrix: Float32Array<ArrayBuffer>,
    ground?: Float32Array
  ) {
    const entries = this.draws
    // Runtime insertion order is stable between spawns. Keep the draw order
    // separate so a steady frame only needs one identity check per effect.
    let count = 0
    let changed = false
    for (const effect of runtime.effects) {
      const source = effect.billboardBatch
      if (!source || effect.hidden) continue
      if (entries[count]?.source !== source) {
        changed = true
        let index = count + 1
        while (index < entries.length && entries[index]!.source !== source) index++
        if (index < entries.length) {
          const moved = entries[index]!
          entries[index] = entries[count]!
          entries[count] = moved
        } else {
          const pass = renderer.batch(source.texture, source.capacity, source.mode)
          if (count < entries.length) entries.push(entries[count]!)
          entries[count] = { source, draw: pass }
        }
      }
      count++
    }
    const ordered = this.ordered
    if (changed || count !== entries.length) {
      while (entries.length > count) entries.pop()!.draw.dispose()
      ordered.length = count
      for (let i = 0; i < count; i++) {
        ordered[i] = entries[i]!
      }
      ordered.sort(byOrder)
    }
    renderer.begin()
    for (let i = 0; i < count; i++) {
      const entry = ordered[i]!
      if (ground && order[entry.source.mode] > 0) {
        renderer.ground(matrix, ground)
        ground = undefined
      }
      entry.draw.draw(matrix, entry.source.stream, entry.source.count, entry.source.centersOnly)
    }
    if (ground) renderer.ground(matrix, ground)
    renderer.end()
  }
}
