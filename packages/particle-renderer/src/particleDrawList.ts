import type { RendererBundle as Batch } from './particleRendering'
import type { ParticleRuntime } from './runtime'
import type { BillboardDraw, BillboardSurface, SpriteImage } from '@salpland/pyrosome/billboards'
import { BILLBOARD_STRIDE } from '@salpland/pyrosome/billboards'

type Draw = { source: Batch; draw: BillboardDraw }
function byOrder(a: Draw, b: Draw) {
  return order[a.source.mode] - order[b.source.mode]
}
const order = { opaque: 0, alpha: 0, blend: 1, add: 2 }

export class ParticleDrawList {
  private readonly draws: Draw[] = []
  private readonly ordered: Draw[] = []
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
      if (!source || !effect.renderNode.visible) continue
      if (entries[count]?.source !== source) {
        changed = true
        let index = count + 1
        while (index < entries.length && entries[index]!.source !== source) index++
        if (index < entries.length) {
          const moved = entries[index]!
          entries[index] = entries[count]!
          entries[count] = moved
        } else {
          const pass = renderer.batch(
            source.texture.image as SpriteImage,
            source.data.length / BILLBOARD_STRIDE,
            source.mode
          )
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
      entry.draw.draw(matrix, entry.source.data, entry.source.count)
    }
    if (ground) renderer.ground(matrix, ground)
    renderer.end()
  }
}
