import { guides } from './extensions/guides'
import { vi } from 'vite-plus/test'
import { json } from './language/json'
import type { Language } from './language/language'
import { EditorDocument } from './model/document'
import { EditorModel } from './model/editorModel'
import { EditorView, type EditorViewOptions } from './view/editorView'
import type { Row } from './view/row'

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
  view.use(guides)
  view.measure()
  view.flush()
  const rows = () => view.rows.all.map(({ element }) => element.textContent)
  return { model, view, rows }
}

/** The line numbers from top to bottom. */
export function lineNumbers(view: EditorView): string[] {
  return [
    ...view.canvas.querySelectorAll('.salp-code-line-numbers > :not(.salp-code-line-number-active)')
  ].flatMap(({ textContent }) => textContent!.split(/\n+/))
}

/** What the DOM shows of a row, as roles and texts. */
export function rowTokens({ element }: Row): [role: string, text: string][] {
  const text = element.textContent!
  const image = element.style.backgroundImage
  if (!image)
    return [...element.childNodes].map(node => [
      (node instanceof HTMLElement ? node : element).className.split('salp-code-').at(-1)!,
      node.textContent!
    ])
  let from = 0
  return [...image.matchAll(/--salp-code-([\w-]+)\) 0(?: (\d+)ch)?/g)].map(([, role, end]) => {
    const part = text.slice(from, end ? +end : undefined)
    from += part.length
    return [role!, part]
  })
}
