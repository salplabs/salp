import { expect, it } from 'vite-plus/test'
import { compositeLayers } from './composite'
import { BLEND_MODES, type BlendMode, blendPixel } from './packedColor'
import { TiledImage } from './tiledImage'

it('composites every blend mode bit-for-bit like blendPixel', () => {
  let seed = 7
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 16) & 0xff
  const W = 70,
    H = 40
  let maxDiff = 0
  for (const mode of BLEND_MODES)
    for (const opacity of [255, 200, 77, 1])
      for (const base of [255, 130]) {
        const a = new Uint8Array(W * H * 4).map(() => rnd())
        const b = new Uint8Array(W * H * 4).map(() => rnd())
        for (let i = 3; i < a.length; i += 16) {
          a[i] = 0
          b[i + 4] = 255
        }
        const layers = [
          {
            id: 'a',
            name: 'a',
            kind: 'pixel',
            visible: true,
            locked: false,
            opacity: base,
            blend: 'normal'
          },
          { id: 'b', name: 'b', kind: 'pixel', visible: true, locked: false, opacity, blend: mode }
        ] as const
        const ia = TiledImage.fromRgba(W, H, a),
          ib = TiledImage.fromRgba(W, H, b)
        const sprite = {
          width: W,
          height: H,
          layers,
          frames: [{ id: 'f' }],
          cels: new Map([
            ['a/f', { image: ia }],
            ['b/f', { image: ib }]
          ]),
          tags: [],
          palette: [],
          nextId: 0
        }
        const out = compositeLayers(sprite as never, 'f', layers as never, {
          x: 3,
          y: 5,
          width: 60,
          height: 30
        })
        const pa = new Uint32Array(a.buffer),
          pb = new Uint32Array(b.buffer)
        for (let y = 0; y < 30; y++)
          for (let x = 0; x < 60; x++) {
            const i = (y + 5) * W + x + 3
            let ref = 0
            if (pa[i]! >>> 24) ref = blendPixel(ref, pa[i]!, base, 'normal')
            if (pb[i]! >>> 24) ref = blendPixel(ref, pb[i]!, opacity, mode)
            const o = out[y * 60 + x]!
            for (let s = 0; s < 32; s += 8)
              maxDiff = Math.max(maxDiff, Math.abs(((ref >>> s) & 0xff) - ((o >>> s) & 0xff)))
          }
      }
  expect(maxDiff).toBe(0)
})

it('composites whole tiles of every alpha pair and three layers bit-for-bit like blendPixel', () => {
  let seed = 3
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 16) & 0xff
  // Every (bottom alpha, top alpha) pair on 32×32 tiles, so the whole-tile
  // kernels and the multi-layer scratch path are checked, not just edge tiles.
  const W = 256,
    H = 256
  const layerOf = (id: string, opacity: number, blend: BlendMode) =>
    ({ id, name: id, kind: 'pixel', visible: true, locked: false, opacity, blend }) as const
  let mismatches = 0
  for (const mode of BLEND_MODES)
    for (const opacity of [255, 180, 33]) {
      const a = new Uint8Array(W * H * 4).map(() => rnd())
      const b = new Uint8Array(W * H * 4).map(() => rnd())
      const c = new Uint8Array(W * H * 4).map(() => rnd())
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4 + 3
          a[i] = y
          b[i] = x
          if (c[i]! < 128) c[i] = 0
        }
      const layers = [
        layerOf('a', 255, 'normal'),
        layerOf('b', opacity, mode),
        layerOf('c', 120, mode)
      ]
      const sprite = {
        width: W,
        height: H,
        layers,
        frames: [{ id: 'f' }],
        cels: new Map([
          ['a/f', { image: TiledImage.fromRgba(W, H, a) }],
          ['b/f', { image: TiledImage.fromRgba(W, H, b) }],
          ['c/f', { image: TiledImage.fromRgba(W, H, c) }]
        ]),
        tags: [],
        palette: [],
        nextId: 0
      }
      const pa = new Uint32Array(a.buffer),
        pb = new Uint32Array(b.buffer),
        pc = new Uint32Array(c.buffer)
      for (const rect of [
        { x: 0, y: 0, width: W, height: H },
        { x: 1, y: 1, width: W - 1, height: H - 1 }
      ]) {
        const out = compositeLayers(sprite as never, 'f', layers as never, rect)
        for (let y = 0; y < rect.height; y++)
          for (let x = 0; x < rect.width; x++) {
            const i = (y + rect.y) * W + x + rect.x
            let ref = blendPixel(0, pa[i]!, 255, 'normal')
            ref = blendPixel(ref, pb[i]!, opacity, mode)
            ref = blendPixel(ref, pc[i]!, 120, mode)
            if (out[y * rect.width + x] !== ref) mismatches++
          }
      }
    }
  expect(mismatches).toBe(0)
})

it.each(['normal', 'multiply'] as const)(
  'composites %s over an opaque tile exactly like blendPixel for every channel pair and alpha',
  mode => {
    const layerOf = (id: string, blend: BlendMode) =>
      ({ id, name: id, kind: 'pixel', visible: true, locked: false, opacity: 255, blend }) as const
    const layers = [layerOf('a', 'normal'), layerOf('b', mode)]
    const bottom = new Uint32Array(256 * 256)
    for (let i = 0; i < bottom.length; i++)
      bottom[i] = (0xff000000 | ((255 - (i >> 8)) << 16) | ((i & 0xff) << 8) | (i >> 8)) >>> 0
    const a = TiledImage.fromRgba(256, 256, new Uint8Array(bottom.buffer))
    const top = new Uint32Array(256 * 256)
    const out = new Uint32Array(256 * 256)
    let mismatches = 0
    for (let alpha = 0; alpha < 256; alpha++) {
      for (let i = 0; i < top.length; i++)
        top[i] = ((alpha << 24) | ((i & 0xff) << 16) | ((i >> 8) << 8) | (i & 0xff)) >>> 0
      const b = TiledImage.fromRgba(256, 256, new Uint8Array(top.buffer))
      const sprite = {
        width: 256,
        height: 256,
        layers,
        frames: [{ id: 'f' }],
        cels: new Map([
          ['a/f', { image: a }],
          ['b/f', { image: b }]
        ])
      }
      compositeLayers(sprite as never, 'f', layers, undefined, out)
      for (let i = 0; i < out.length; i++)
        if (out[i] !== blendPixel(bottom[i]!, top[i]!, 255, mode)) mismatches++
    }
    expect(mismatches).toBe(0)
  }
)
