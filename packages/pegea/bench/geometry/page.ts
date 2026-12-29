import {
  EditorDocument,
  EditorModel,
  EditorView,
  mainRange,
  singleSelection
} from '../../src/index'
import { json } from '../../src/language/json'
import { connectGpu, drawWithGpu } from '../../src/gpu'

async function check(gpu: boolean) {
  const errors: string[] = []
  if (gpu && !(await connectGpu())) throw new Error('WebGPU unavailable')
  for (const text of [
    'abc אבגדה xyz',
    'abc مرحبا 123 xyz',
    'אבגדה',
    'abc \u2067אבגדה\u2069 xyz',
    'abc 😀 xyz'
  ]) {
    const model = new EditorModel(new EditorDocument(text))
    const view = new EditorView(document.getElementById('editor')!, model)
    if (gpu) drawWithGpu(view)
    try {
      view.focus()
      view.flush()
      const pos = text.includes('😀') ? 6 : text.indexOf('ב') >= 0 ? text.indexOf('ב') + 1 : 6
      const rect = view.boxOf(pos)!
      const hit = view.positionAt(rect.left, rect.top + 5)
      if (hit !== pos) errors.push(`${text} hit ${hit} expected ${pos}`)
      if (text.includes('😀')) continue
      const range = document.createRange()
      range.setStart(view.domNode(pos)!, view.domOffset)
      range.collapse(true)
      if (Math.abs(rect.left - range.getBoundingClientRect().left) > 1) errors.push(`${text} caret`)
      model.select(singleSelection(pos))
      view.flush()
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
      )
      if (mainRange(model.selection).head !== pos - 1) errors.push(`${text} arrow`)
      if (text.startsWith('abc אב')) {
        model.select(singleSelection(1, pos))
        view.flush()
        if (!gpu && view.dom.querySelectorAll('.salp-code-box[style*="selection"]').length < 2)
          errors.push('disjoint selection')
      }
    } finally {
      view.dispose()
      model.dispose()
    }
  }
  const model = new EditorModel(new EditorDocument('\t\t' + 'abc אבגדה 😀 '.repeat(30)))
  const view = new EditorView(document.getElementById('editor')!, model, { wraps: true })
  if (gpu) drawWithGpu(view)
  try {
    view.flush()
    const continuation = view.rows.all[1]!
    const point = continuation.from + continuation.text.indexOf('ב') + 1
    const box = view.boxOf(point)!
    if (
      continuation.firstColumn !== Math.min(8, Math.floor(view.wrapColumns / 3)) ||
      view.positionAt(box.left, box.top + 5) !== point
    )
      errors.push('wrapped hit')
  } finally {
    view.dispose()
    model.dispose()
  }
  const styledModel = new EditorModel(new EditorDocument('true false // comment', json))
  const styled = new EditorView(document.getElementById('editor')!, styledModel)
  try {
    styled.dom.style.setProperty('--salp-code-keyword-weight', 'bold')
    styled.dom.style.setProperty('--salp-code-keyword-style', 'italic')
    styled.measure()
    if (gpu) drawWithGpu(styled)
    styled.flush()
    const first = styled.boxOf(0)!
    const end = styled.boxOf(10)!
    if (styled.faces[9] !== 3 || Math.abs(end.left - first.left - 10 * styled.charWidth) > 1)
      errors.push('styled columns')
    if (!gpu) {
      const keyword = styled.content.querySelector('.salp-code-keyword')!
      const style = getComputedStyle(keyword)
      if (
        style.fontStyle !== 'italic' ||
        style.fontWeight !== '700' ||
        Math.abs(keyword.getBoundingClientRect().width - styled.charWidth * 5) > 1
      )
        errors.push('styled span')
    }
    styled.dom.style.setProperty('--salp-code-keyword-weight', 'normal')
    styled.dom.style.setProperty('--salp-code-keyword-style', 'normal')
    styled.measure()
    styled.flush()
    if (styled.faces[9]) errors.push('stale face')
  } finally {
    styled.dispose()
    styledModel.dispose()
  }
  return errors
}
Object.assign(window, { check })
