import { describe, expect, it } from 'vitest'
import { readProjectPackIcon } from './projectPackIcon'

function memoryFs(files: Record<string, string | Uint8Array>) {
  return {
    readText: async (path: string) => {
      const file = files[path]
      if (typeof file !== 'string') throw new Error(`missing ${path}`)
      return file
    },
    readBytes: async (path: string) => {
      const file = files[path]
      if (!(file instanceof Uint8Array)) throw new Error(`missing ${path}`)
      return file
    }
  }
}

describe('readProjectPackIcon', () => {
  it('prefers the resource pack icon', async () => {
    const icon = await readProjectPackIcon(
      memoryFs({
        'config.json': JSON.stringify({ packs: { behaviorPack: './BP', resourcePack: './RP/' } }),
        'BP/pack_icon.png': new Uint8Array([1]),
        'RP/pack_icon.png': new Uint8Array([2])
      })
    )
    expect(icon).toEqual(new Uint8Array([2]))
  })

  it('falls back to the next pack that has an icon', async () => {
    const icon = await readProjectPackIcon(
      memoryFs({
        'config.json':
          '\uFEFF{\n// comment\n"packs": { "resourcePack": "RP", "behaviorPack": "BP" } }',
        'BP/pack_icon.png': new Uint8Array([1])
      })
    )
    expect(icon).toEqual(new Uint8Array([1]))
  })

  it('returns null without config, packs, or icons', async () => {
    expect(await readProjectPackIcon(memoryFs({}))).toBeNull()
    expect(await readProjectPackIcon(memoryFs({ 'config.json': '{}' }))).toBeNull()
    expect(
      await readProjectPackIcon(
        memoryFs({ 'config.json': '{ "packs": { "behaviorPack": "../BP" } }' })
      )
    ).toBeNull()
  })
})
