import { afterAll, describe, test } from 'vitest'
import { VOXEL_QUAD_WORDS, type VoxelGpuMesh } from '@salplabs/ide-runtime/protocol'
import { createRegionUploadQueue } from './regionUploadQueue'
import { terrainQuads } from './voxelModelGeometry'
import type { RegionUpload } from './voxelRenderer'

// A pair of eight-region responses, each split into twelve vertical sections.
// Measures CPU section preparation/scheduling (materials, bounds), excluding
// RAF waiting and the one WebGL texture upload per section. The vertex counts
// match the former packed-vertex benchmark: four vertices per quad.
const SECTION_COUNT = 192
let consumed = 0
for (const VERTICES of [24_576, 98_304]) {
  const quads = VERTICES / 4
  const mesh: VoxelGpuMesh = {
    quads: new Uint32Array(quads * VOXEL_QUAD_WORDS),
    groups: [
      {
        paletteIndex: 0,
        direction: 'north' as const,
        materialClass: 0,
        color: 0,
        firstQuad: 0,
        quadCount: quads
      }
    ]
  }
  const uploads = Array.from({ length: SECTION_COUNT }, (_, index): RegionUpload => ({
    key: String(index),
    origin: { x: 0, y: 0, z: 0 },
    mesh,
    palette: []
  }))
  const replaced = new Set<number>()
  const sink = {
    set: (upload: RegionUpload) => {
      consumed += terrainQuads(upload.mesh, replaced, () => 1).quads.length
    },
    remove: (_key: string) => {},
    clear: () => {}
  }

  function synchronous() {
    const start = performance.now()
    for (const upload of uploads) sink.set(upload)
    return performance.now() - start
  }

  function budgeted() {
    const frames = new Map<number, FrameRequestCallback>()
    let next = 0
    const queue = createRegionUploadQueue(sink, {
      requestFrame: run => {
        frames.set(++next, run)
        return next
      },
      cancelFrame: id => {
        frames.delete(id)
      }
    })
    for (const upload of uploads) queue.set(upload)
    while (frames.size) {
      const callbacks = [...frames.values()]
      frames.clear()
      for (const run of callbacks) run(performance.now())
    }
    return queue.stats()
  }

  describe(`192-section burst, ${VERTICES.toLocaleString('en-US')} terrain vertices per section`, () => {
    test('synchronous CPU geometry preparation', async ({ bench }) => {
      await bench('synchronous CPU geometry preparation', () => {
        synchronous()
      }).run({ time: 250, warmupTime: 100 })
    })
    test('2 ms cooperative CPU upload queue', async ({ bench }) => {
      await bench('2 ms cooperative CPU upload queue', () => {
        budgeted()
      }).run({ time: 250, warmupTime: 100 })
    })
  })

  afterAll(() => {
    const reference: number[] = []
    const queued: number[] = []
    const singleUpload: number[] = []
    let frames = 0
    for (let index = 0; index < 30; index++) {
      reference.push(synchronous())
      const result = budgeted()
      queued.push(result.maxFrameWorkMs)
      singleUpload.push(result.maxUploadWorkMs)
      frames += result.frames
    }
    const p95 = (values: number[]) =>
      values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!.toFixed(3)
    console.info(
      `${VERTICES} vertices/section CPU burst p95: synchronous ${p95(reference)} ms; budgeted busiest-frame p95 ${p95(queued)} ms; slowest individual upload p95 ${p95(singleUpload)} ms; average drain ${(frames / 30).toFixed(1)} frames. No RAF waiting or WebGL measured.`
    )
    if (!Number.isFinite(consumed)) throw new Error('Invalid streaming benchmark result.')
  })
}
