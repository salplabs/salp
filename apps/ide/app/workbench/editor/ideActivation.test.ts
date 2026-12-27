import { describe, expect, it, vi } from 'vitest'
import { createIdeActivation } from './ideActivation'

describe('IDE activation cleanup', () => {
  it('clears both clipboards even when tab-host cleanup fails', async () => {
    const activation = createIdeActivation()
    const failure = new Error('tab cleanup failed')
    vi.spyOn(activation.tabHost, 'clear').mockRejectedValueOnce(failure)
    const explorer = vi.spyOn(activation.explorerClipboard, 'clear')
    const voxel = vi.spyOn(activation.voxelClipboard, 'clear')
    await expect(activation.dispose()).rejects.toBe(failure)
    expect(explorer).toHaveBeenCalledOnce()
    expect(voxel).toHaveBeenCalledOnce()
  })

  it('still clears the voxel clipboard after explorer cleanup fails', async () => {
    const activation = createIdeActivation()
    const failure = new Error('clipboard cleanup failed')
    vi.spyOn(activation.explorerClipboard, 'clear').mockImplementationOnce(() => {
      throw failure
    })
    const voxel = vi.spyOn(activation.voxelClipboard, 'clear')
    await expect(activation.dispose()).rejects.toBe(failure)
    expect(voxel).toHaveBeenCalledOnce()
  })
})
