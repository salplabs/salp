// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { pickBrowserFile, pickBrowserFiles } from './pickBrowserFile'

/** Answer the next picker with files, or cancel it. */
function answerPicker(files: File[] | 'cancel') {
  const create = document.createElement.bind(document)
  const inputs: HTMLInputElement[] = []
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const element = create(tag)
    if (element instanceof HTMLInputElement) {
      inputs.push(element)
      element.click = () => {
        if (files === 'cancel') element.dispatchEvent(new Event('cancel'))
        else {
          Object.defineProperty(element, 'files', { value: files })
          element.dispatchEvent(new Event('change'))
        }
      }
    }
    return element
  }) as typeof document.createElement)
  return inputs
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('pickBrowserFile', () => {
  it('asks for one file of the accepted types, without adding an input to the page', async () => {
    const log = new File(['[Scripting]'], 'ContentLog.txt')
    const inputs = answerPicker([log])
    expect(await pickBrowserFile('.txt,.log')).toBe(log)
    expect(inputs).toHaveLength(1)
    expect(inputs[0]!.type).toBe('file')
    expect(inputs[0]!.accept).toBe('.txt,.log')
    expect(inputs[0]!.multiple).toBe(false)
    expect(inputs[0]!.isConnected).toBe(false)
  })

  it('resolves null, or no files, when the picker is cancelled', async () => {
    answerPicker('cancel')
    expect(await pickBrowserFile('.mcaddon')).toBeNull()
    expect(await pickBrowserFiles('.json', { multiple: true })).toEqual([])
  })

  it('returns every chosen file when asked for several', async () => {
    const files = [new File(['{}'], 'a.json'), new File(['{}'], 'b.json')]
    const inputs = answerPicker(files)
    expect(await pickBrowserFiles('.json', { multiple: true })).toEqual(files)
    expect(inputs[0]!.multiple).toBe(true)
  })
})
