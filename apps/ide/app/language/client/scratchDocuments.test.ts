import { describe, expect, it } from 'vitest'
import { agentSchemaScratchPath, SCRATCH_DOCUMENT } from './scratchDocuments'

describe('agent schema scratch paths', () => {
  it.each([
    'RP/manifest.json',
    'RP/textures/terrain_texture.json',
    'RP/sounds/sound_definitions.json',
    'BP/entities/example.json'
  ])('preserves the full classification suffix for %s and isolates concurrent lookups', path => {
    const first = agentSchemaScratchPath(path)
    const second = agentSchemaScratchPath(path)
    expect(first).toMatch(new RegExp(`^${SCRATCH_DOCUMENT}/[a-f0-9-]+/`))
    expect(first.endsWith(`/${path}`)).toBe(true)
    expect(second).not.toBe(first)
  })
})
