import { describe, expect, it } from 'vitest'
import { isLspScratchUri, lspScratchUri } from './lspScratch'

describe('LSP scratch documents', () => {
  it('places scratch documents beside their source in a reserved folder', () => {
    const scratch = lspScratchUri('file:///project/BP/entities/demo.json')
    expect(scratch).toBe('file:///project/BP/entities/.salp-scratch/demo.json')
    expect(isLspScratchUri(scratch)).toBe(true)
    expect(isLspScratchUri('file:///project/BP/entities/demo.json')).toBe(false)
  })
})
