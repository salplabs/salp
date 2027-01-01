import { expect, it } from 'vite-plus/test'
import type { BillboardSurface } from '@salplabs/pyrosome/billboards'
import { ParticleArena } from './arena'
import { ParticleDrawList } from './particleDrawList'
import { RendererBundle } from './particleRendering'
import type { ParticleRuntime } from './runtime'

it('counts one uploaded texture across batches and retains the capacity of both streams', () => {
  const texture = { width: 4, height: 4, data: new Uint8Array(64) }
  const first = new RendererBundle(texture, 32, 'alpha')
  const second = new RendererBundle(texture, 16, 'blend')
  const full = first.begin(1, 32)
  const centers = first.begin(1, 32, true)
  const other = second.begin(1, 16)
  const a = new ParticleArena(32, 32)
  const b = new ParticleArena(16, 16)
  const runtime = {
    effects: [
      { billboardBatch: first, arena: a },
      { billboardBatch: second, arena: b }
    ]
  } as unknown as ParticleRuntime
  const surface = {
    batch: () => ({ draw() {}, dispose() {}, heldBytes: () => 256 }),
    begin() {},
    end() {}
  } as unknown as BillboardSurface
  const list = new ParticleDrawList()
  list.render(surface, runtime, new Float32Array(16))
  expect(list.heldBytes(runtime, new Set())).toBe(
    a.columns.age.buffer.byteLength +
      b.columns.age.buffer.byteLength +
      2 * 64 +
      2 * 256 +
      full.byteLength +
      centers.byteLength +
      other.byteLength
  )
  list.dispose()
  expect(list.heldBytes(undefined, new Set())).toBe(0)
})
