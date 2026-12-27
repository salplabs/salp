import { render, fireEvent } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { flush } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import AboutWindow from './AboutWindow'
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn(async () => '1.2.3') }))
describe('About Salp', () => {
  it('shows native version, maker and disclaimer, then opens notices in an editor tab', async () => {
    const onOpenLicenses = vi.fn(async () => {})
    const onClose = vi.fn()
    const view = render(() => (
      <AboutWindow native onClose={onClose} onOpenLicenses={onOpenLicenses} />
    ))
    await vi.waitFor(() => {
      flush()
      expect(screen.getByText('Version 1.2.3')).toBeTruthy()
    })
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    fireEvent.click(screen.getByRole('button', { name: 'Copy version' }))
    await vi.waitFor(() => {
      flush()
      expect(screen.getByRole('button', { name: 'Version copied' })).toBeTruthy()
    })
    expect(writeText).toHaveBeenCalledExactlyOnceWith('Salp 1.2.3')
    expect(screen.getAllByRole('status').map(status => status.textContent)).toContain(
      'Version copied'
    )
    Reflect.deleteProperty(navigator, 'clipboard')
    expect(screen.getByText('Made by').nextElementSibling?.textContent).toBe('solvedDev and arexon')
    expect(screen.getByText('solvedDev@gmail.com')).toBeTruthy()
    expect(screen.getByText(/Not an official Minecraft product/)).toBeTruthy()
    expect(onOpenLicenses).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Licenses & notices' }))
    await vi.waitFor(() => {
      flush()
      expect(onClose).toHaveBeenCalledOnce()
    })
    expect(onOpenLicenses).toHaveBeenCalledExactlyOnceWith('1.2.3')
    view.unmount()
  })

  it('keeps About open with a recoverable error when notices fail to open', async () => {
    const onOpenLicenses = vi
      .fn()
      .mockRejectedValueOnce(new Error('Notices unavailable (404)'))
      .mockResolvedValueOnce(undefined)
    const onClose = vi.fn()
    const view = render(() => (
      <AboutWindow native={false} onClose={onClose} onOpenLicenses={onOpenLicenses} />
    ))
    flush()
    fireEvent.click(screen.getByRole('button', { name: 'Licenses & notices' }))
    await vi.waitFor(() => {
      flush()
      expect(screen.getByRole('alert').textContent).toContain('Notices unavailable (404)')
    })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Licenses & notices' }))
    await vi.waitFor(() => {
      flush()
      expect(onClose).toHaveBeenCalledOnce()
    })
    view.unmount()
  })
})
