import { render, waitFor } from '@solidjs/testing-library'
import { expectNoReactiveWarnings } from '../../../test/reactiveWarnings'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import type { GitTextureDiff } from '@salplabs/ide-runtime/protocol'
import { imageBytesToPreviewUrl } from '../../../app/shared/image/imageCodec'
import { TextureComparison } from './TextureComparison'

vi.mock('../../../app/shared/image/imageCodec', () => ({ imageBytesToPreviewUrl: vi.fn() }))
afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})
const texture = (value = new Uint8Array([97])) =>
  ({ before: value, after: value, mime: 'image/png' }) as GitTextureDiff

function stubRevoke() {
  const revoke = vi.fn()
  vi.stubGlobal(
    'URL',
    class extends URL {
      static revokeObjectURL = revoke
    }
  )
  return revoke
}

it('shows a contained loading state and releases replaced and departing image previews exactly once', async () => {
  const revoke = stubRevoke()
  let finish!: (url: string) => void
  vi.mocked(imageBytesToPreviewUrl)
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve
        })
    )
    .mockResolvedValueOnce('blob:after')
  const [input, setInput] = createSignal(texture())
  const capture = OBSERVE!.diagnostics.capture()
  const view = render(() => <TextureComparison path="image.png" texture={input()} />)
  expect(view.getByText('Preparing texture preview')).toBeDefined()
  expect(view.queryByText('No preview available')).toBeNull()
  finish('blob:before')
  await waitFor(() =>
    expect(view.getByRole('slider', { name: 'Texture comparison position' })).toBeDefined()
  )
  vi.mocked(imageBytesToPreviewUrl)
    .mockResolvedValueOnce('blob:new-before')
    .mockResolvedValueOnce('blob:new-after')
  setInput(texture(new Uint8Array([98])))
  flush()
  await waitFor(() =>
    expect(view.getByAltText('Texture after change').getAttribute('src')).toBe('blob:new-after')
  )
  expect(revoke).toHaveBeenCalledWith('blob:before')
  expect(revoke).toHaveBeenCalledWith('blob:after')
  view.unmount()
  expect(revoke.mock.calls.map(([url]) => url).sort()).toEqual([
    'blob:after',
    'blob:before',
    'blob:new-after',
    'blob:new-before'
  ])
  expectNoReactiveWarnings(capture)
  capture.stop()
})
it('releases a preview that finishes after the comparison unmounts', async () => {
  const revoke = stubRevoke()
  let finish!: (url: string) => void
  vi.mocked(imageBytesToPreviewUrl)
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve
        })
    )
    .mockResolvedValueOnce(null as never)
  const view = render(() => <TextureComparison path="image.png" texture={texture()} />)
  view.unmount()
  finish('blob:late')
  await waitFor(() => expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:late'))
})

it('keeps malformed image data local to the comparison and cleans up its successful side', async () => {
  const revoke = stubRevoke()
  // The before side fails to decode as an image; the after side succeeds.
  vi.mocked(imageBytesToPreviewUrl)
    .mockRejectedValueOnce(new Error('invalid image data'))
    .mockResolvedValueOnce('blob:valid-side')
  const view = render(() => <TextureComparison path="image.png" texture={texture()} />)
  await waitFor(() =>
    expect(view.getByRole('alert').textContent).toContain('Texture comparison unavailable')
  )
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:valid-side')
  view.unmount()
})
