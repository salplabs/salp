import { connectGpu as connectShared } from '@salplabs/gpu'
import { expect, it, vi } from 'vite-plus/test'
import { connectGpu } from './gpu'

vi.mock('@salplabs/gpu', () => ({ connectGpu: vi.fn() }))

it('shares a pending connection but retries after a missing adapter or a failed start', async () => {
  const request = vi.mocked(connectShared)
  request
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error('device lost'))
    .mockResolvedValueOnce(null)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const first = connectGpu()
    expect(connectGpu()).toBe(first)
    expect(await first).toBeNull()
    expect(await connectGpu()).toBeNull()
    expect(await connectGpu()).toBeNull()
    expect(request).toHaveBeenCalledTimes(3)
  } finally {
    warn.mockRestore()
  }
})
