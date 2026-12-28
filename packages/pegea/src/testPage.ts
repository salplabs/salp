import { vi } from 'vite-plus/test'
import { json } from './language/json'
import type { Language } from './language/language'
import { EditorDocument } from './model/document'
import { EditorModel } from './model/editorModel'
import { EditorView, type EditorViewOptions } from './view/editorView'

/** The page has no layout in tests, so every element gets a size. Lines are 20 pixels high. */
export function stubPage(width = 400, height = 200, isTouch = false): void {
  vi.stubGlobal(
    'DOMRect',
    class {
      width = 0
    }
  )
  vi.stubGlobal('matchMedia', () => ({
    matches: isTouch,
    addEventListener() {},
    removeEventListener() {}
  }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Range.prototype.getBoundingClientRect = () => new DOMRect()
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => width
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => height
  })
}

export function createEditor(
  text: string,
  options: EditorViewOptions = {},
  language: Language = json
) {
  const model = new EditorModel(new EditorDocument(text, language))
  const view = new EditorView(document.body, model, options)
  view.measure()
  view.flush()
  const rows = () => view.rows.all.map(({ element }) => element.textContent)
  return { model, view, rows }
}
