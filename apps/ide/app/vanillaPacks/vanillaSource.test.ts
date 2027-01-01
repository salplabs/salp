import { afterEach, describe, expect, it, vi } from 'vitest'
import { requestVanillaCatalog, requestVanillaFile } from '@salplabs/ide-runtime/browser'
import { resetPreference, updatePreference } from '~/settings/idePreferences'
import {
  forgetVanillaCatalogs,
  isVanillaSourcePath,
  loadVanillaCatalog,
  readVanillaFile,
  vanillaSourceOptions
} from './vanillaSource'

vi.mock('@salplabs/ide-runtime/browser', () => ({
  requestVanillaCatalog: vi.fn(),
  requestVanillaFile: vi.fn()
}))

const version = { edition: 'stable' as const, version: '1.21.50', revision: 'r1' }

afterEach(() => {
  forgetVanillaCatalogs()
  resetPreference('vanillaEdition')
  resetPreference('vanillaVersion')
  vi.mocked(requestVanillaCatalog).mockReset()
  vi.mocked(requestVanillaFile).mockReset()
})

describe('vanilla source', () => {
  it('reads edition and pinned version from settings', () => {
    expect(vanillaSourceOptions()).toEqual({ edition: 'stable', version: null })
    updatePreference('vanillaEdition', 'preview')
    updatePreference('vanillaVersion', ' 1.21.60 ')
    expect(vanillaSourceOptions()).toEqual({ edition: 'preview', version: '1.21.60' })
  })

  it('shares one catalog request per option key and retries after a rejection', async () => {
    vi.mocked(requestVanillaCatalog)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ version, files: [] })
    const first = loadVanillaCatalog({ edition: 'stable', version: null })
    expect(loadVanillaCatalog({ edition: 'stable', version: null })).toBe(first)
    await expect(first).rejects.toThrow('offline')
    const retried = await loadVanillaCatalog({ edition: 'stable', version: null })
    expect(retried.version).toEqual(version)
    await loadVanillaCatalog({ edition: 'stable', version: null })
    await loadVanillaCatalog({ edition: 'preview', version: '1.21.60' })
    expect(vi.mocked(requestVanillaCatalog).mock.calls).toEqual([
      [{ edition: 'stable', version: null }],
      [{ edition: 'stable', version: null }],
      [{ edition: 'stable', version: null }],
      [{ edition: 'preview', version: '1.21.60' }]
    ])
  })

  it('accepts only canonical pack paths', async () => {
    expect(isVanillaSourcePath('resource_pack/textures/blocks/stone.png')).toBe(true)
    expect(isVanillaSourcePath('behavior_pack/')).toBe(false)
    expect(isVanillaSourcePath('RP/textures/blocks/stone.png')).toBe(false)
    expect(isVanillaSourcePath('resource_pack/../secret')).toBe(false)
    await expect(readVanillaFile(version, 'textures/blocks/stone.png')).rejects.toThrow(
      'Not a vanilla pack path'
    )
    expect(requestVanillaFile).not.toHaveBeenCalled()
  })

  it('shares in-flight reads of one file', async () => {
    vi.mocked(requestVanillaFile).mockResolvedValue(new Uint8Array([1, 2]))
    const [a, b] = await Promise.all([
      readVanillaFile(version, 'resource_pack/textures/blocks/stone.png'),
      readVanillaFile(version, 'resource_pack/textures/blocks/stone.png')
    ])
    expect(a).toEqual(new Uint8Array([1, 2]))
    expect(b).toBe(a)
    expect(requestVanillaFile).toHaveBeenCalledTimes(1)
    expect(requestVanillaFile).toHaveBeenCalledWith(
      version,
      'resource_pack/textures/blocks/stone.png'
    )
  })
})
