import { fireEvent, render } from '@solidjs/testing-library'
import { describe, expect, it, vi } from 'vitest'
import { writeClipboardText } from '@salplabs/ui'
import { testModel } from '../testState'
import type { DeviceDependencies } from '../runtime/serviceContracts'
import { DeviceLinkWindow } from './DeviceLinkWindow'

vi.mock('@salplabs/ui', async original => ({
  ...(await original<typeof import('@salplabs/ui')>()),
  writeClipboardText: vi.fn(async () => {})
}))

describe('DeviceLinkWindow', () => {
  it('shows the page address as a QR code and what it offers, without live reload', async () => {
    const stop = vi.fn()
    const link = testModel<DeviceDependencies['deviceLink']>(
      () => ({
        open: true,
        busy: false,
        error: null,
        status: {
          running: true,
          url: 'http://192.168.1.5:19150/abcdefabcdef/',
          qr: { size: 21, modules: '1'.repeat(21 * 21) },
          requested: false,
          export: {
            label: 'dev 1.0.3',
            files: [{ name: 'demo-dev-v1_0_3.mcaddon', bytes: 3 }],
            revision: 2,
            at: 0
          }
        }
      }),
      { stop }
    )
    const view = render(() => <DeviceLinkWindow link={link} />)
    expect(view.getByRole('img', { name: 'Address of the download page' })).toBeTruthy()
    expect(view.queryByText(/connect|reload/i)).toBeNull()
    expect(view.getByText(/Offering demo-dev-v1_0_3\.mcaddon\./)).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'Copy address' }))
    expect(writeClipboardText).toHaveBeenCalledWith('http://192.168.1.5:19150/abcdefabcdef/')
    vi.mocked(writeClipboardText).mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(view.getByRole('button', { name: 'Copy address' }))
    expect((await view.findByRole('alert')).textContent).toContain('Could not copy')
    fireEvent.click(view.getByRole('button', { name: 'Stop' }))
    expect(stop).toHaveBeenCalledOnce()
  })
})
