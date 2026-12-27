import { fireEvent, render } from '@solidjs/testing-library'
import { describe, expect, it, vi } from 'vitest'
import type { DeviceSnapshot } from './deviceContracts'
import { DeviceLinkWindow } from './DeviceLinkWindow'

function model(snapshot: DeviceSnapshot) {
  const commands = {
    close: vi.fn(),
    stop: vi.fn(),
    copy: vi.fn(async () => {}),
    chooseMethod: vi.fn(),
    cancelChoice: vi.fn()
  }
  return { model: { getSnapshot: () => snapshot, subscribe: () => () => {}, commands }, commands }
}

describe('DeviceLinkWindow', () => {
  it('shows the page address as a QR code and what it offers, without live reload', async () => {
    const { model: windowModel, commands } = model({
      open: true,
      busy: false,
      error: null,
      choosing: false,
      offersMinecraft: false,
      replacesDebugger: false,
      games: [],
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
    })
    const view = render(() => <DeviceLinkWindow model={windowModel} />)
    expect(view.getByRole('img', { name: 'Address of the download page' })).toBeTruthy()
    expect(view.queryByText(/connect|reload/i)).toBeNull()
    expect(view.getByText(/Offering demo-dev-v1_0_3\.mcaddon\./)).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'Copy address' }))
    expect(commands.copy).toHaveBeenCalledWith('http://192.168.1.5:19150/abcdefabcdef/')
    commands.copy.mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(view.getByRole('button', { name: 'Copy address' }))
    expect((await view.findByRole('alert')).textContent).toContain('Could not copy')
    fireEvent.click(view.getByRole('button', { name: 'Stop' }))
    expect(commands.stop).toHaveBeenCalledOnce()
  })
})
