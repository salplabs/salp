import { fireEvent, render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { FilePicker } from './file-picker'

const choose = (container: HTMLElement, file: File) => {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
  Object.defineProperty(input, 'files', { value: [file], configurable: true })
  fireEvent.change(input)
  flush()
}

it('hands over one accepted file and keeps nothing', () => {
  const onFile = vi.fn()
  const view = render(() => <FilePicker label="Install ZIP…" accept={['.zip']} onFile={onFile} />)
  const button = view.getByRole('button', { name: 'Install ZIP…' })
  expect(button.getAttribute('type')).toBe('button')
  const file = new File(['zip'], 'bedrock-samples-v1.21.60-full (1).zip')
  choose(view.container, file)
  expect(onFile).toHaveBeenCalledExactlyOnceWith(file)
  choose(view.container, file)
  expect(onFile).toHaveBeenCalledTimes(2)
  view.unmount()
})

it('says why a file was refused', () => {
  const onFile = vi.fn()
  const onReject = vi.fn()
  const view = render(() => (
    <FilePicker
      label="Choose icon"
      accept={['image/png']}
      maxSize={4}
      onFile={onFile}
      onReject={onReject}
    />
  ))
  choose(view.container, new File(['text'], 'notes.txt', { type: 'text/plain' }))
  expect(onReject).toHaveBeenLastCalledWith('notes.txt has the wrong type (expected image/png).', [
    'file-type'
  ])
  choose(view.container, new File(['123456'], 'icon.png', { type: 'image/png' }))
  expect(onReject).toHaveBeenLastCalledWith(expect.stringContaining('icon.png is larger than'), [
    'file-too-large'
  ])
  expect(onFile).not.toHaveBeenCalled()
  view.unmount()
})
