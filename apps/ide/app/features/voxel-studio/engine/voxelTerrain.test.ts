import { describe, expect, it } from 'vitest'
import * as three from '@salpland/scene'
import { writeRectQuad } from '@salpland/ide-runtime/protocol'
import { ARENA_ROW_QUADS } from './terrainArena'
import { ALL_FACES_CONNECTED } from './terrainVisibility'
import { createVoxelTerrain, SECTION_SIZE } from './voxelTerrain'
import { createVoxelAtlas } from './voxelAtlas'
import { glWorld } from '@salpland/pyrosome/worldGl'
import { glslFaceUv } from '@salpland/pyrosome/blockUv'

type Call = [string, unknown[]]

/** A WebGL2 context that records every call; enough for the terrain renderer. */
function fakeGl(multiDraw: boolean) {
  const calls: Call[] = []
  const parameters: Record<number, unknown> = { 1: 256, 2: 16, 3: null }
  const constants: Record<string, number> = {
    MAX_VERTEX_UNIFORM_VECTORS: 1,
    MAX_COMBINED_TEXTURE_IMAGE_UNITS: 2,
    VERTEX_ARRAY_BINDING: 3,
    TEXTURE0: 0x84c0,
    TRIANGLES: 4
  }
  const extension = {
    // Recorded as [index byte offsets, index counts, draw count].
    multiDrawElementsWEBGL: (...args: unknown[]) =>
      calls.push([
        'multiDrawElements',
        [
          Array.from(args[4] as Int32Array).slice(0, args[6] as number),
          Array.from(args[1] as Int32Array).slice(0, args[6] as number),
          args[6]
        ]
      ])
  }
  const gl = new Proxy({} as Record<string, unknown>, {
    get(_target, name: string) {
      if (name in constants) return constants[name]
      if (/^[A-Z_0-9]+$/.test(name)) return name
      if (name === 'getParameter') return (key: number) => parameters[key]
      if (name === 'getExtension')
        return (id: string) => (id === 'WEBGL_multi_draw' && multiDraw ? extension : null)
      if (name === 'getProgramParameter') return () => true
      if (name === 'getUniformLocation') return (_program: unknown, uniform: string) => uniform
      if (name.startsWith('create')) return () => ({ kind: name })
      if (name === 'isContextLost') return () => false
      return (...args: unknown[]) => {
        if (name === 'texSubImage2D' && args.length === 10) {
          const offset = args[9] as number
          args[8] = (args[8] as Uint32Array).subarray(
            offset,
            offset + 4 * (args[4] as number) * (args[5] as number)
          )
        }
        // Preserve the integer bits in the mixed float/int frame block.
        if (name === 'bufferSubData' && args[0] === 'UNIFORM_BUFFER') {
          const frame = args[2] as Float32Array
          args[2] = new Int32Array(frame.buffer, frame.byteOffset, frame.length)
        }
        const copied = args.map(arg =>
          ArrayBuffer.isView(arg) ? Array.from(arg as unknown as ArrayLike<number>) : arg
        )
        calls.push([name, copied])
      }
    }
  })
  return { gl: gl as unknown as WebGL2RenderingContext, calls }
}

function setup(multiDraw = true) {
  const { gl, calls } = fakeGl(multiDraw)
  const pass = glWorld({ getContext: () => gl } as unknown as HTMLCanvasElement, glslFaceUv())
  const atlas = createVoxelAtlas(three)
  atlas.setFog(0, 1, 2)
  const terrain = createVoxelTerrain(three, pass, atlas)
  const camera = new three.PerspectiveCamera(90, 1, 0.1, 1000)
  const draw = (blended = false) => {
    calls.length = 0
    terrain.begin(camera)
    terrain.draw(blended)
    pass.end()
    return calls
  }
  return { terrain, calls, camera, draw }
}

function quads(count: number) {
  const out = new Uint32Array(count * 4)
  for (let quad = 0; quad < count; quad++)
    writeRectQuad(out, quad, 3, Int16Array.of(16, 0, 0, 16, 16), Uint8Array.of(0xff), 0)
  return out
}

const uploads = (calls: Call[]) =>
  calls
    .filter(([name, args]) => name === 'texSubImage2D' && args[7] === 'UNSIGNED_INT')
    .map(([, args]) => args.slice(2, 6))

/** Origin texels written, as `[slot x, slot y, x, y, z]`. */
const originWrites = (calls: Call[]) =>
  calls
    .filter(([name, args]) => name === 'texSubImage2D' && args[7] === 'INT')
    .map(([, args]) => args)

describe('voxel terrain', () => {
  it('retains the range for a same-size edit and invalidates changed visibility', () => {
    const { terrain, calls, draw } = setup()
    const input = {
      origin: { x: 0, y: 0, z: 0 },
      quads: quads(6),
      solid: 6,
      cutout: 0,
      bounds: [0, 0, -10, 1, 1, -9] as const
    }
    terrain.set('a', input)
    const draws = () => draw().filter(([name]) => name === 'multiDrawElements')
    const before = draws()
    expect(before).toHaveLength(1)
    calls.length = 0
    terrain.set('a', { ...input, quads: quads(6) })
    expect(uploads(calls)).toEqual([[0, 0, 6, 1]])
    expect(draws()).toEqual(before)
    terrain.set('a', { ...input, solid: 3, cutout: 3 })
    expect(draws()).toHaveLength(2)
    terrain.set('a', { ...input, bounds: [0, 0, 9, 1, 1, 10] })
    expect(draws()).toHaveLength(0)
  })

  it('uploads a section range as partial and whole texture rows', () => {
    const { terrain, calls } = setup()
    terrain.set('a', {
      origin: { x: 0, y: 0, z: 0 },
      quads: quads(10),
      solid: 10,
      cutout: 0,
      bounds: [0, 0, 0, 1, 1, 1]
    })
    calls.length = 0
    terrain.set('b', {
      origin: { x: 0, y: 0, z: 0 },
      quads: quads(2 * ARENA_ROW_QUADS + 5),
      solid: 1,
      cutout: 0,
      bounds: [0, 0, 0, 1, 1, 1]
    })
    // Starts after the 10 quads of `a`: the rest of row 0, row 1, then 15 quads.
    expect(uploads(calls)).toEqual([
      [10, 0, ARENA_ROW_QUADS - 10, 1],
      [0, 1, ARENA_ROW_QUADS, 1],
      [0, 2, 15, 1]
    ])
    // A replacement is uploaded before the old range is freed, so it lands
    // after `b`; the freed range serves the next section.
    calls.length = 0
    terrain.set('a', {
      origin: { x: 0, y: 0, z: 0 },
      quads: quads(3),
      solid: 3,
      cutout: 0,
      bounds: [0, 0, 0, 1, 1, 1]
    })
    expect(uploads(calls)).toEqual([[15, 2, 3, 1]])
    calls.length = 0
    terrain.set('c', {
      origin: { x: 0, y: 0, z: 0 },
      quads: quads(4),
      solid: 4,
      cutout: 0,
      bounds: [0, 0, 0, 1, 1, 1]
    })
    expect(uploads(calls)).toEqual([[0, 0, 4, 1]])
  })

  it('draws visible sections with separate solid, cutout and blended multi-draws', () => {
    const { terrain, camera, draw } = setup()
    camera.position.set(1000, 40, 1000)
    camera.lookAt(1000, 40, 2000)
    terrain.set('near', {
      origin: { x: 960, y: 0, z: 1024 },
      quads: quads(6),
      solid: 3,
      cutout: 2,
      bounds: [960, 0, 1024, 1024, 64, 1088]
    })
    terrain.set('behind', {
      origin: { x: 960, y: 0, z: 0 },
      quads: quads(2),
      solid: 2,
      cutout: 0,
      bounds: [960, 0, 0, 1024, 64, 64]
    })
    const opaque = draw()
    const multi = opaque.filter(([name]) => name === 'multiDrawElements')
    // Solid draws first (quads 0..3), then cutout (quads 3..5).
    expect(multi).toEqual([
      ['multiDrawElements', [[0], [3 * 6], 1]],
      ['multiDrawElements', [[3 * 6 * 4], [2 * 6], 1]]
    ])
    // One shared frame for both programs, with the whole-block camera after two matrices.
    const writes = opaque.filter(
      ([name, args]) => name === 'bufferSubData' && args[0] === 'UNIFORM_BUFFER'
    )
    expect(writes).toHaveLength(1)
    const frame = writes[0]![1][2] as number[]
    expect(frame).toHaveLength(68)
    expect(frame.slice(32, 35)).toEqual([1000, 40, 1000])
    // The blended pass draws the remaining quad after solid + cutout (quad 5).
    const blended = draw(true).filter(([name]) => name === 'multiDrawElements')
    expect(blended).toEqual([['multiDrawElements', [[5 * 6 * 4], [6], 1]]])
    expect(terrain.stats()).toMatchObject({ sections: 2, drawn: 1, culled: 1 })
  })

  it('culls world sections hidden behind solid ones', () => {
    const { terrain, camera, draw } = setup()
    const [w, h, d] = SECTION_SIZE
    camera.position.set(w / 2, h / 2, d / 2)
    camera.lookAt(w * 4, h / 2, d / 2)
    const section = (x: number, visibility: number) =>
      terrain.set(`s${x}`, {
        origin: { x: x * w, y: 0, z: 0 },
        quads: quads(1),
        solid: 1,
        cutout: 0,
        bounds: [x * w, 0, 0, (x + 1) * w, h, d],
        cell: { x, y: 0, z: 0, visibility }
      })
    section(0, ALL_FACES_CONNECTED)
    section(1, ALL_FACES_CONNECTED)
    section(2, 0)
    section(3, ALL_FACES_CONNECTED)
    // Solid sections all around the row, so nothing can be seen around the wall.
    for (let x = -1; x <= 4; x++) {
      for (const [y, z] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1]
      ] as const)
        terrain.set(`wall ${x} ${y} ${z}`, {
          origin: { x: x * w, y: y * h, z: z * d },
          quads: new Uint32Array(),
          solid: 0,
          cutout: 0,
          bounds: [0, 0, 0, 0, 0, 0],
          cell: { x, y, z, visibility: 0 }
        })
    }
    draw()
    // Sections 0, 1 and the wall 2 draw; 3 is hidden.
    expect(terrain.stats()).toMatchObject({ sections: 4, drawn: 3, culled: 1 })
  })

  it('coalesces contiguous sections without multi-draw', () => {
    const { terrain, draw } = setup(false)
    for (const x of [0, 1])
      terrain.set(`s${x}`, {
        origin: { x: x * 64, y: 0, z: -200 },
        quads: quads(2),
        solid: 2,
        cutout: 0,
        bounds: [x * 64, 0, -200, x * 64 + 64, 64, -136]
      })
    const calls = draw()
    const draws = calls.filter(([name]) => name === 'drawElements')
    expect(draws).toHaveLength(1)
    expect(draws[0]![1][1]).toBe(4 * 6)
    expect(terrain.stats()).toMatchObject({ drawCalls: 1, drawn: 2 })
  })

  it('keeps holes out of a joined range when a section is removed', () => {
    const { terrain, draw } = setup(false)
    for (let i = 0; i < 4; i++) {
      const z = -10 - i
      terrain.set(String(i), {
        origin: { x: 0, y: 0, z },
        quads: quads(1),
        solid: 1,
        cutout: 0,
        bounds: [0, 0, z, 1, 1, z + 1]
      })
    }
    terrain.remove('1')
    const draws = draw().filter(([name]) => name === 'drawElements')
    expect(draws.map(([, args]) => [args[1], args[3]])).toEqual([
      [6, 0],
      [12, 48]
    ])
  })

  it('removes sections and releases their storage', () => {
    const { terrain, draw } = setup()
    terrain.set('a', {
      origin: { x: 0, y: 0, z: -100 },
      quads: quads(5),
      solid: 5,
      cutout: 0,
      bounds: [0, 0, -100, 1, 1, -99]
    })
    terrain.remove('a')
    expect(terrain.keys()).toEqual([])
    expect(draw().some(([name]) => name === 'multiDrawElements')).toBe(false)
  })

  it('stores origins and distant flag by slot and writes the slot into each record', () => {
    const { terrain, calls } = setup()
    const a = quads(2)
    terrain.set('a', {
      origin: { x: 64, y: 0, z: -128 },
      quads: a,
      solid: 2,
      cutout: 0,
      bounds: [0, 0, 0, 1, 1, 1]
    })
    const b = quads(1)
    terrain.set('b', {
      origin: { x: -1e6, y: 32, z: 7 },
      quads: b,
      solid: 1,
      cutout: 0,
      bounds: [0, 0, 0, 1, 1, 1],
      far: true
    })
    expect(a[3]! >>> 16).toBe(0)
    expect(a[7]! >>> 16).toBe(0)
    expect(b[3]! >>> 16).toBe(1)
    // The kind and lights in the low half survive.
    expect(b[3]! & 0xffff).toBe(quads(1)[3]! & 0xffff)
    const writes = originWrites(calls)
    // The first write creates the texture with every slot; later ones one texel
    // with `.w` carrying the distant flag.
    expect(writes.at(-1)!.slice(2, 6)).toEqual([1, 0, 1, 1])
    expect((writes.at(-1)![8] as number[]).slice(0, 4)).toEqual([-1e6, 32, 7, 1])
    // A freed slot reused by another section gets its own origin and far flag again.
    terrain.remove('a')
    calls.length = 0
    terrain.set('c', {
      origin: { x: 0, y: 0, z: 0 },
      quads: quads(1),
      solid: 1,
      cutout: 0,
      bounds: [0, 0, 0, 1, 1, 1]
    })
    expect(originWrites(calls).map(args => (args[8] as number[]).slice(0, 4))).toEqual([
      [0, 0, 0, 0]
    ])
  })

  it('cross-fades replaced and removed sections in the cut-out pass', () => {
    const { terrain, camera, draw, calls } = setup()
    camera.position.set(1000, 40, 1000)
    camera.lookAt(1000, 40, 2000)
    const section = (solid: number) => ({
      origin: { x: 960, y: 0, z: 1024 },
      quads: quads(solid),
      solid,
      cutout: 0,
      bounds: [960, 0, 1024, 1024, 64, 1088] as const
    })
    terrain.set('lod', section(2))
    draw()
    // Replacing with a fade keeps the old section drawing while it fades out.
    calls.length = 0
    terrain.set('lod', section(3), { fade: true })
    expect(terrain.keys()).toHaveLength(2)
    expect(terrain.animating()).toBe(true)
    // Fade words are written once, as the fades start: bit 1 fading, bit 2
    // outgoing, then the start time; the shader derives progress from it.
    const words = originWrites(calls).map(args => (args[8] as number[])[3]!)
    expect(words.map(word => word & 7).sort()).toEqual([2, 6])
    expect(words.every(word => word >>> 3 > 0)).toBe(true)
    const fadeFrame = draw()
    expect(originWrites(fadeFrame)).toEqual([])
    const multi = fadeFrame.filter(([name]) => name === 'multiDrawElements')
    // Both draw in the cut-out (second) bucket; the opaque bucket is empty.
    expect(multi).toHaveLength(1)
    expect(multi[0]![1]).toEqual([[0], [5 * 6], 1])
    // After the fade, only the new section remains and draws opaque again.
    const now = performance.now
    performance.now = () => now.call(performance) + 1000
    try {
      draw()
    } finally {
      performance.now = now
    }
    expect(terrain.keys()).toEqual(['lod'])
    expect(terrain.animating()).toBe(false)
    const settled = draw().filter(([name]) => name === 'multiDrawElements')
    // Opaque again, from the new section's range after the old one's.
    expect(settled).toEqual([['multiDrawElements', [[2 * 6 * 4], [3 * 6], 1]]])
    // A faded removal keeps drawing until its fade ends; a plain one does not.
    terrain.remove('lod', { fade: true })
    expect(terrain.has('lod')).toBe(false)
    expect(terrain.animating()).toBe(true)
    calls.length = 0
    terrain.clear()
    expect(terrain.animating()).toBe(false)
  })

  it('indexes every quad and the outer corners of each 16-quad strip on the largest page', () => {
    const { terrain, calls } = setup()
    terrain.set('a', {
      origin: { x: 0, y: 0, z: 0 },
      quads: quads(1),
      solid: 1,
      cutout: 0,
      bounds: [0, 0, 0, 1, 1, 1]
    })
    const indices = calls.find(
      ([name, args]) => name === 'bufferData' && args[0] === 'ELEMENT_ARRAY_BUFFER'
    )![1][1] as number[]
    expect(indices.slice(0, 12)).toEqual([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7])
    const quadsPerPage = 64 * ARENA_ROW_QUADS
    const split = quadsPerPage * 6
    expect(indices.length).toBe(split + split / 16)
    const last = quadsPerPage * 4
    expect(indices.slice(split - 6, split)).toEqual([
      last - 4,
      last - 3,
      last - 2,
      last - 4,
      last - 2,
      last - 1
    ])
    expect(indices.slice(split, split + 6)).toEqual([0, 61, 62, 0, 62, 3])
    expect(indices.slice(-6)).toEqual([
      last - 64,
      last - 3,
      last - 2,
      last - 64,
      last - 2,
      last - 61
    ])
  })

  it('culls distant sections hidden beyond fogFar', () => {
    const { terrain, camera, draw } = setup()
    camera.position.set(0, 0, 0)
    camera.lookAt(0, 0, -100)
    // Test fixture sets fogFar = 2: a far section at z = -100 is hidden in fog,
    // while a near-range far section at z = -1.5 is drawn.
    terrain.set('beyond-fog', {
      origin: { x: 0, y: 0, z: -100 },
      quads: quads(2),
      solid: 2,
      cutout: 0,
      bounds: [-1, -1, -100, 1, 1, -99],
      far: true
    })
    terrain.set('in-fog', {
      origin: { x: 0, y: 0, z: -2 },
      quads: quads(2),
      solid: 2,
      cutout: 0,
      bounds: [-1, -1, -2, 1, 1, -1],
      far: true
    })
    draw()
    expect(terrain.stats()).toMatchObject({ sections: 2, drawn: 1, culled: 1 })
  })

  it('reuses the visible list while the camera and sections stay put', () => {
    const { terrain, camera, draw } = setup()
    camera.position.set(0, 0, 0)
    camera.lookAt(0, 0, -100)
    terrain.set('a', {
      origin: { x: 0, y: 0, z: -100 },
      quads: quads(2),
      solid: 2,
      cutout: 0,
      bounds: [0, 0, -100, 1, 1, -99]
    })
    draw()
    const before = terrain.stats()
    terrain.set('b', {
      origin: { x: 0, y: 0, z: 100 },
      quads: quads(2),
      solid: 2,
      cutout: 0,
      bounds: [0, 0, 100, 1, 1, 101]
    })
    draw()
    expect(terrain.stats().sections).toBe(before.sections + 1)
    camera.lookAt(0, 0, 100)
    draw()
    expect(terrain.stats().drawn).toBe(1)
  })

  it('draws blended sections far-to-near even when they span different arena pages', () => {
    const { terrain, camera, draw } = setup()
    camera.position.set(0, 0, 0)
    camera.lookAt(0, 0, -100)
    // Fill almost all of page 0 (64 * 2048 = 131072 quads) with a behind-camera
    // filler, leaving room for `near` and `far` on page 0 while `mid` spills to page 1.
    const fillerCount = 64 * ARENA_ROW_QUADS - 10
    terrain.set('filler', {
      origin: { x: 0, y: 0, z: 100 },
      quads: quads(fillerCount),
      solid: fillerCount,
      cutout: 0,
      bounds: [0, 0, 100, 1, 1, 101]
    })
    terrain.set('near', {
      origin: { x: 0, y: 0, z: -5 },
      quads: quads(1),
      solid: 0,
      cutout: 0,
      bounds: [-1, -1, -5, 1, 1, -4]
    })
    terrain.set('far', {
      origin: { x: 0, y: 0, z: -30 },
      quads: quads(3),
      solid: 0,
      cutout: 0,
      bounds: [-1, -1, -30, 1, 1, -29]
    })
    terrain.set('mid', {
      origin: { x: 0, y: 0, z: -20 },
      quads: quads(20),
      solid: 18,
      cutout: 0,
      bounds: [-1, -1, -20, 1, 1, -19]
    })
    const blendedCalls = draw(true).filter(([name]) => name === 'multiDrawElements')
    // Far (3 quads = 18 indices, page 0), then mid (2 quads = 12 indices, page 1),
    // then near (1 quad = 6 indices, page 0).
    expect(blendedCalls.map(([, args]) => args[1])).toEqual([[18], [12], [6]])
  })
})
