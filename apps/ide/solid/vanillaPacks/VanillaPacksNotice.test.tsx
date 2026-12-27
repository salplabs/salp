import { fireEvent, render, screen } from '@solidjs/testing-library'
import { expect, it, vi } from 'vitest'
import type { VanillaPacksState } from '~/shared/vanillaPacks'
import { VanillaPacksNotice, type VanillaPacksNoticeProps } from './VanillaPacksNotice'

const idle = { kind: 'idle' } as const
const missing: VanillaPacksState = { status: { kind: 'missing' }, install: idle }

function show(state: VanillaPacksState, props: Partial<VanillaPacksNoticeProps> = {}) {
  const handlers = { onRequest: vi.fn(), onSettings: vi.fn(), onRefresh: vi.fn() }
  const view = render(() => (
    <VanillaPacksNotice
      state={state}
      canDownload
      online
      purpose="to copy vanilla features"
      {...handlers}
      {...props}
    />
  ))
  const notice = () => view.container.querySelector<HTMLElement>('[data-vanilla-packs-notice]')
  return { ...handlers, view, notice }
}

it('renders nothing once the settings release is installed', () => {
  const test = show({
    status: { kind: 'installed', version: { edition: 'stable', version: '1', revision: 'r' } },
    install: idle
  })
  expect(test.notice()).toBeNull()
  test.view.unmount()
})

it('says it is checking without offering actions', () => {
  const test = show({ status: { kind: 'checking' }, install: idle })
  expect(test.notice()?.dataset.vanillaPacksNotice).toBe('checking')
  expect(screen.getByText('Checking vanilla packs…')).toBeTruthy()
  expect(screen.queryAllByRole('button')).toHaveLength(0)
  test.view.unmount()
})

it('offers the download dialog and settings on desktop', () => {
  const test = show(missing)
  expect(screen.getByText('Download a Minecraft release to copy vanilla features.')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Download…' }))
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
  expect(test.onRequest).toHaveBeenCalledOnce()
  expect(test.onSettings).toHaveBeenCalledOnce()
  test.view.unmount()
})

it('leaves the instructions to the dialog over a viewport', () => {
  const test = show(missing, { canDownload: false, variant: 'viewport' })
  expect(test.notice()?.textContent).toBe('No vanilla packs installed yet')
  expect(screen.queryByText(/Download a Minecraft release ZIP/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Install ZIP…' }))
  expect(test.onRequest).toHaveBeenCalledOnce()
  test.view.unmount()
})

it('shows one progress bar with the install phase', () => {
  for (const variant of ['panel', 'sidebar', 'banner', 'viewport'] as const) {
    const test = show(
      {
        status: { kind: 'missing' },
        install: { kind: 'running', progress: { phase: 'download', completed: 1024, total: 4096 } }
      },
      { variant }
    )
    expect(screen.getAllByRole('progressbar')).toHaveLength(1)
    expect(screen.getByText('Downloading · 1 kB of 4.1 kB')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Download…' })).toBeNull()
    test.view.unmount()
  }
})

it('reports a failed download with retry and settings', () => {
  const retry = vi.fn()
  const test = show({
    status: { kind: 'missing' },
    install: { kind: 'failed', source: 'download', message: 'GitHub is unreachable', retry }
  })
  expect(screen.getByRole('alert').textContent).toContain('Download failed')
  expect(screen.getByText('GitHub is unreachable')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(retry).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy()
  test.view.unmount()
})

it('asks for another ZIP after a refused one instead of retrying it', () => {
  const retry = vi.fn()
  const test = show({
    status: { kind: 'missing' },
    install: { kind: 'failed', source: 'archive', message: 'Digest mismatch', retry }
  })
  expect(screen.getByRole('alert').textContent).toContain('Install failed')
  expect(screen.queryByText('Download failed')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Install ZIP…' }))
  expect(retry).toHaveBeenCalledOnce()
  test.view.unmount()
})

it('gives browsers the two ZIP steps instead of a background download', () => {
  const test = show(missing, { canDownload: false })
  expect(test.notice()?.dataset.vanillaPacksNotice).toBe('web')
  expect(test.notice()?.textContent).not.toContain('background')
  expect(screen.getAllByRole('listitem').map(item => item.textContent)).toEqual([
    'Download a Minecraft release ZIP from GitHub.',
    'Install the ZIP here to copy vanilla features.'
  ])
  fireEvent.click(screen.getByRole('button', { name: 'Install ZIP…' }))
  expect(test.onRequest).toHaveBeenCalledOnce()
  test.view.unmount()
})

it('says when it is offline and still offers a ZIP', () => {
  const test = show(missing, { online: false })
  expect(screen.getByText('You are offline')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Download…' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Install ZIP…' }))
  expect(test.onRequest).toHaveBeenCalledOnce()
  test.view.unmount()
})

it('lets an unreadable cache be checked again', () => {
  const test = show(
    { status: { kind: 'error', message: 'disk' }, install: idle },
    { variant: 'banner' }
  )
  expect(screen.getByRole('alert').textContent).toContain('disk')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(test.onRefresh).toHaveBeenCalledOnce()
  test.view.unmount()
})
