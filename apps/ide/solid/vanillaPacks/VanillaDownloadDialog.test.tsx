import { fireEvent, render, screen, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { formatFileSize } from '@salplabs/ui'
import type { VanillaDownloadRequest } from '~/shared/vanillaPacks'
import { VanillaDownloadDialog } from './VanillaDownloadDialog'

const releases = [
  {
    edition: 'stable' as const,
    version: '1.21.60',
    bytes: 2 * 1024 * 1024,
    downloadUrl: 'https://x/60.zip'
  },
  { edition: 'stable' as const, version: '1.21.50', bytes: 1024, downloadUrl: 'https://x/50.zip' },
  { edition: 'preview' as const, version: '1.22.0', bytes: 1024, downloadUrl: 'https://x/p.zip' }
]
const request = (patch: Partial<VanillaDownloadRequest> = {}): VanillaDownloadRequest => ({
  initial: { edition: 'stable', version: null },
  canDownload: true,
  maxArchiveBytes: () => 4 * 1024 * 1024,
  releases: vi.fn(async () => releases),
  download: vi.fn(),
  installFile: vi.fn(),
  cancel: vi.fn(),
  ...patch
})
const choose = (dialog: HTMLElement, file: File) => {
  const input = dialog.querySelector<HTMLInputElement>('input[type="file"]')!
  Object.defineProperty(input, 'files', { value: [file], configurable: true })
  fireEvent.change(input)
  flush()
}

it('downloads the preselected newest release on desktop', async () => {
  const question = request()
  const view = render(() => <VanillaDownloadDialog request={question} online />)
  try {
    const dialog = await screen.findByRole('dialog', { name: 'Install vanilla packs' })
    expect(await within(dialog).findByText(/Minecraft 1\.21\.60/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Download' }))
    expect(question.download).toHaveBeenCalledWith({ edition: 'stable', version: null })
    expect(within(dialog).getByRole('button', { name: 'Install ZIP…' })).toBeTruthy()
  } finally {
    view.unmount()
  }
})

it('links the chosen release ZIP in the browser and installs the picked file', async () => {
  const question = request({
    canDownload: false,
    initial: { edition: 'stable', version: '1.21.50' }
  })
  const view = render(() => <VanillaDownloadDialog request={question} online />)
  try {
    const dialog = await screen.findByRole('dialog', { name: 'Install vanilla packs' })
    await within(dialog).findByText(/Minecraft 1\.21\.50/)
    expect(within(dialog).queryByRole('button', { name: 'Download' })).toBeNull()
    expect(
      within(dialog).getByRole('link', { name: 'Download the release ZIP' }).getAttribute('href')
    ).toBe('https://x/50.zip')
    const file = new File([new Uint8Array([1])], 'bedrock-samples-v1.21.50-full (1).zip')
    choose(dialog, file)
    expect(question.installFile).toHaveBeenCalledWith(file)
    choose(dialog, new File(['x'], 'notes.txt'))
    expect(within(dialog).getByRole('alert').textContent).toContain('notes.txt has the wrong type')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(question.cancel).toHaveBeenCalled()
  } finally {
    view.unmount()
  }
})

it('refuses a ZIP above the service limit before reading it', async () => {
  const question = request({ canDownload: false })
  const view = render(() => <VanillaDownloadDialog request={question} online />)
  try {
    const dialog = await screen.findByRole('dialog', { name: 'Install vanilla packs' })
    const size = await within(dialog).findByText(/Minecraft 1\.21\.60/)
    expect(size.textContent).toContain(formatFileSize(releases[0]!.bytes))
    const large = new File([new Uint8Array(1)], 'bedrock-samples-v1.21.60-full.zip')
    Object.defineProperty(large, 'size', { value: 5 * 1024 * 1024 })
    choose(dialog, large)
    expect(question.installFile).not.toHaveBeenCalled()
    expect(within(dialog).getByRole('alert').textContent).toContain(
      `is larger than ${formatFileSize(4 * 1024 * 1024)}`
    )
  } finally {
    view.unmount()
  }
})

it('offers only the ZIP while offline', async () => {
  const question = request()
  const view = render(() => <VanillaDownloadDialog request={question} online={false} />)
  try {
    const dialog = await screen.findByRole('dialog', { name: 'Install vanilla packs' })
    expect(within(dialog).getByText(/You are offline/)).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Download' })).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Install ZIP…' })).toBeTruthy()
  } finally {
    view.unmount()
  }
})

it('renders nothing without an open request', () => {
  const view = render(() => <VanillaDownloadDialog request={null} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  view.unmount()
})
