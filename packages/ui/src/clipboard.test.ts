import { afterEach, expect, it, vi } from 'vite-plus/test'
import { writeClipboardText } from './clipboard'

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const originalCommand = Object.getOwnPropertyDescriptor(document, 'execCommand')
afterEach(() => {
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
  else Reflect.deleteProperty(navigator, 'clipboard')
  if (originalCommand) Object.defineProperty(document, 'execCommand', originalCommand)
  else Reflect.deleteProperty(document, 'execCommand')
})
it('copies the complete text through the native API', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  const raw = '22:00:00[Json][error]-Bad\r\n22:00:01[Scripting][inform]-Ready\r\n'
  await writeClipboardText(raw)
  expect(writeText).toHaveBeenCalledWith(raw)
})
it('falls back when a webview has no clipboard API and restores focus', async () => {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
  const button = document.createElement('button')
  document.body.appendChild(button)
  button.focus()
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value: vi.fn(() => {
      expect((document.activeElement as HTMLTextAreaElement).value).toBe('Complete loaded log')
      return true
    })
  })
  await writeClipboardText('Complete loaded log')
  expect(document.activeElement).toBe(button)
  expect(document.querySelector('textarea')).toBeNull()
  button.remove()
})
it('reports failure instead of pretending an unavailable clipboard copied text', async () => {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockRejectedValue(new Error('Denied')) }
  })
  Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => false) })
  await expect(writeClipboardText('text')).rejects.toThrow(
    'Clipboard access is unavailable or was denied.'
  )
  expect(document.querySelector('textarea')).toBeNull()
})
