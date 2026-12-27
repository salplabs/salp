import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { changedPixels } from '../page/pixels.ts'
import { parseVisuals, visualCounts, visualsPage } from '../src/visuals.mjs'

const texture = { kind: 'texture', name: 'RP/textures/a.png', before: null, after: 0 }
const make = (over = {}) => ({
  version: 1,
  items: [texture],
  files: [{ path: 'RP/textures/a.png', data: 'AAAA' }],
  omitted: 0,
  ...over
})
const parse = over => parseVisuals(JSON.stringify(make(over)))
const pr = {
  number: 5,
  html_url: 'https://github.com/ada/blocks/pull/5',
  head: { sha: 'abcdef123' }
}

describe('visuals of a build', () => {
  it('keep what is known and count it', () => {
    const look = {
      owner: 0,
      identifier: 'geometry.a',
      geometry: 0,
      textures: [0],
      animations: [],
      animationControllers: [],
      renderControllers: []
    }
    const model = { kind: 'model', name: 'demo:a', before: null, after: { ...look, extra: 1 } }
    const visuals = parse({ items: [texture, model] })
    expect(visuals.items[1].after).toEqual(look)
    expect(visualCounts(visuals)).toEqual({ model: 1, particle: 0, texture: 1, sound: 0 })
  })

  it('counts changes beyond the page limit along with omissions from the build', () => {
    const visuals = parse({ items: Array(205).fill(texture), omitted: 2 })
    expect(visuals.items).toHaveLength(200)
    expect(visuals.omitted).toBe(7)
  })

  it('are refused when anything is unexpected', () => {
    expect(parseVisuals('{')).toBeUndefined()
    expect(parse({ version: 2 })).toBeUndefined()
    expect(parse({ items: [] })).toBeUndefined()
    expect(parse({ items: [{ ...texture, after: null }] })).toBeUndefined()
    expect(parse({ items: [{ ...texture, kind: 'script' }] })).toBeUndefined()
    expect(parse({ items: [{ ...texture, name: { a: 1 } }] })).toBeUndefined()
    for (const after of [1, -1, 0.5, '0', 'length'])
      expect(parse({ items: [{ ...texture, after }] })).toBeUndefined()
    for (const data of ['"><script>', undefined, 5, { a: 1 }])
      expect(parse({ files: [{ path: 'a', data }] })).toBeUndefined()
  })

  it('cannot leave their place in the page, which only runs its own script', () => {
    const name = '</script><script>alert(1)</script>'
    const visuals = parse({ items: [{ ...texture, name }] })
    const page = visualsPage({ pr, visuals, script: 'let a = "</script>\0\r\n"' })
    expect(page).not.toContain('alert(1)</script>')
    const [, code] = /<\/script>\n<script>([^]*?)<\/script>/.exec(page)
    expect(code).toBe('let a = "<\\/script>\\x00\n"')
    const hash = createHash('sha256').update(code).digest('base64')
    expect(page).toContain(`script-src 'sha256-${hash}' 'wasm-unsafe-eval'`)
    expect(page).toContain("default-src 'none'")
    const data = /id="visuals">([^]*?)<\/script>/.exec(page)[1]
    expect(JSON.parse(data)).toEqual(visuals)
  })
})

it('marks changed pixels, but not the colour of invisible ones', () => {
  const before = Uint8ClampedArray.of(1, 2, 3, 255, 9, 9, 9, 0, 5, 5, 5, 255)
  const after = Uint8ClampedArray.of(1, 2, 3, 255, 0, 0, 0, 0, 5, 5, 6, 255)
  const { out, count } = changedPixels(before, after)
  expect(count).toBe(1)
  expect([...out.slice(8)]).toEqual([255, 77, 109, 255])
  expect(out[3]).toBe(51)
})
