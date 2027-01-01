import { suggestions } from '../../src/extensions/suggestions'
import { codeLens } from '../../src/extensions/codeLens'
import { checkTransfer } from './transfer'
import { DiffView } from '../../src/extensions/diff'
import { peek } from '../../src/extensions/peek'
import { reserveOverview } from '../../src/features/afterPaint'
import { drag } from '../../src/extensions/drag'
import * as map from '../../src/extensions/minimap'
import { overview } from '../../src/extensions/overview'
import { Search } from '../../src/extensions/search'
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
  if (gpu) await checkTransfer(errors)
  {
    const model = new EditorModel(new EditorDocument('hello\nworld'))
    const outer = new EditorView(document.getElementById('editor')!, model)
    const preview = peek(outer, model.text, model.language, 0, 'hello\n'.length, 2, async () => ({
      document: model.document,
      release() {},
      retainUnsaved() {}
    }))
    document.body.append(preview.element)
    try {
      const stop = gpu ? drawWithGpu(outer) : undefined
      outer.flush()
      await preview.edit()
      const inner = preview.view!
      if (!!inner.renderer !== gpu || (gpu && inner.renderer === outer.renderer))
        errors.push('peek renderer')
      stop?.()
      outer.flush()
      if (inner.renderer) errors.push('peek fallback')
      if (gpu) {
        drawWithGpu(outer)
        outer.flush()
        if (!inner.renderer) errors.push('peek recovery')
      }
    } finally {
      preview.close()
      outer.dispose()
      model.dispose()
    }
  }
  {
    const base = Array.from({ length: 300 }, (_, i) => 'line ' + i)
    const next = base.map((s, i) => (i % 5 ? s : s + '!'))
    next.splice(18, 0, 'extra', 'row')
    const diff = new DiffView(
      document.getElementById('editor')!,
      base.join('\n'),
      next.join('\n'),
      { language: json }
    )
    try {
      const right = diff.view
      if (gpu) drawWithGpu(right)
      right.flush()
      right.scrollToLine(120, 3)
      right.flush()
      diff.sideBySide(true)
      const left = diff.split!.left
      left.measure()
      right.measure()
      right.flush()
      left.flush()
      if (!!left.renderer !== gpu || (gpu && left.renderer === right.renderer))
        errors.push('split renderer')
      if (left.scrollTop !== right.scrollTop || right.scrollPosition.line !== 120)
        errors.push('split initial scroll ' + left.scrollTop + ' ' + right.scrollTop)
      for (const v of [left, right]) {
        v.scrollToLine(v === left ? 160 : 60, 4)
        v.flush()
        right.flush()
        left.flush()
        if (left.scrollTop !== right.scrollTop || left.layout.height !== right.layout.height)
          errors.push('split sync')
      }
    } finally {
      diff.dispose()
    }
  }
  for (const mode of ['marks', 'map']) {
    const parent = document.getElementById('editor')!
    reserveOverview(parent, mode)
    const model = new EditorModel(new EditorDocument(''))
    const view = new EditorView(parent, model)
    try {
      if (gpu) drawWithGpu(view)
      view.flush()
      const room = Math.floor((view.width - view.gutterWidth - 2) / view.charWidth)
      if (view.width !== parent.clientWidth - (mode === 'map' ? 89 : 9))
        errors.push(mode + ' reservation')
      for (const n of [room, 1]) {
        model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('x'.repeat(n)) }] })
        view.flush()
        if (view.dom.scrollWidth > view.width !== (n === 1)) errors.push(mode + ' overflow ' + n)
      }
    } finally {
      view.dispose()
      model.dispose()
      reserveOverview(parent, '')
    }
  }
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
  const host = document.getElementById('editor')!
  {
    const model = new EditorModel(
      new EditorDocument('    "identifier": "demo:cat",\n'.repeat(100), json)
    )
    const view = new EditorView(host, model)
    const stop = gpu ? drawWithGpu(view) : undefined
    const position = model.text.lineStart(6) + 4
    const lens = codeLens(view, {
      places: async () => ({
        lines: Int32Array.of(6),
        positions: Int32Array.of(position),
        ids: Int32Array.of(7)
      }),
      counts: async () => [2],
      label: n => n + ' connected files',
      open() {}
    })
    const removeMap = view.use(overview(map))
    try {
      view.flush()
      await new Promise(resolve => setTimeout(resolve, 350))
      for (const y of [0, 7, 37, 91, 123, 32, 0]) {
        view.dom.scrollTop = y
        await new Promise(requestAnimationFrame)
        view.flush()
        const count = view.blockLayer.querySelector('button')
        const text = view.boxOf(position)
        if (!text || count?.textContent !== '2 connected files') {
          errors.push('lens missing at ' + y)
          continue
        }
        const rect = count.getBoundingClientRect()
        if (Math.abs(text.left - rect.left) > 1 || Math.abs(text.top - rect.bottom) > 2)
          errors.push('lens geometry ' + JSON.stringify({ y, rect, text }))
      }
      const [mini, ruler] = host.querySelectorAll<HTMLCanvasElement>(
        ':scope > [aria-hidden=true] > canvas'
      )
      if (
        !mini ||
        !ruler ||
        mini.getBoundingClientRect().right !== ruler.getBoundingClientRect().left ||
        getComputedStyle(mini).maskImage === 'none'
      )
        errors.push('minimap layout')
      if (view.dom.scrollHeight !== view.layout.height) errors.push('extra scroll height')
      stop?.()
      view.flush()
      const first = view.blockLayer.querySelector('button')!
      if (Math.abs(first.getBoundingClientRect().bottom - view.boxOf(position)!.top) > 2)
        errors.push('lens fallback')
    } finally {
      removeMap()
      lens.dispose()
      view.dispose()
      model.dispose()
    }
  }
  const long = new EditorModel(new EditorDocument('true false 123\n'.repeat(12000), json))
  const editor = new EditorView(host, long)
  const search = new Search(editor)
  try {
    if (gpu) drawWithGpu(editor)
    const stop = editor.use(overview(map))
    editor.layout.fold(4, 100)
    const block = document.createElement('div')
    block.style.height = '40px'
    editor.addBlock(2, true, block)
    search.query = { text: '123' }
    editor.flush()
    await new Promise(resolve => setTimeout(resolve, 210))
    const [mini, ruler] = host.querySelectorAll<HTMLCanvasElement>(
      ':scope > [aria-hidden=true] > canvas'
    )
    const painted = (canvas: HTMLCanvasElement) =>
      canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data.some(Boolean)
    if (!mini || !ruler || !painted(mini) || !painted(ruler)) errors.push('overview blank')
    else {
      let calls = 0
      const tokenize = json.tokenize
      long.document.language = {
        ...json,
        tokenize(...args) {
          calls++
          return tokenize(...args)
        }
      }
      editor.flush()
      await new Promise(requestAnimationFrame)
      calls = 0
      editor.scrollToLine(1)
      editor.flush()
      await new Promise(requestAnimationFrame)
      if (calls > 100) errors.push('minimap redrew window on scroll ' + calls)
      calls = 0
      long.edit({ changes: [{ from: 0, to: 0, insert: long.text.create('x') }] })
      editor.flush()
      await new Promise(requestAnimationFrame)
      if (calls > 8) errors.push('minimap redrew window on edit ' + calls)
      editor.scrollToLine(9000)
      editor.flush()
      await new Promise(requestAnimationFrame)
      if (!painted(mini)) errors.push('empty minimap after jump')
    }
    stop()
    if (mini?.isConnected || editor.dom.style.width) errors.push('overview cleanup')
  } finally {
    search.dispose()
    editor.dispose()
    long.dispose()
  }
  return errors
}
/** Touch keeps the focused row in the page even when it is far outside the viewport. */
async function checkSuggestion(gpu?: boolean) {
  const errors: string[] = []
  const line = 'text '.repeat(24) + '\n'
  const model = new EditorModel(new EditorDocument(line.repeat(2000)))
  const view = new EditorView(document.getElementById('editor')!, model)
  const ghost = suggestions(
    view,
    async () => 'first\n' + 'second '.repeat(30),
    () => false
  )
  try {
    if (view.nativeSelection === (gpu !== undefined)) throw new Error('Unexpected pointer')
    if (gpu) drawWithGpu(view)
    view.flush()
    if (!!view.renderer !== !!gpu) errors.push('suggestion renderer')
    const at = line.length * 10
    model.select(singleSelection(at))
    view.focus()
    await new Promise(resolve => setTimeout(resolve, 350))
    for (const [left, top] of [
      [0, 0],
      [112, 90],
      [40, 9120],
      [144, 16450],
      [0, 39]
    ] as const) {
      view.dom.scrollTo(left, top)
      await new Promise(requestAnimationFrame)
      view.flush()
      const first = view.rows.all[view.plan.firstVisible]!
      // A surface draws the numbers itself.
      if (!gpu) {
        const numbers = view.canvas.querySelector(
          '.salp-code-line-numbers > :not(.salp-code-line-number-active)'
        )!
        const gap = numbers.getBoundingClientRect().top - first.element.getBoundingClientRect().top
        if (parseInt(numbers.textContent!) !== first.line + 1 || Math.abs(gap) > 1)
          errors.push('gutter at ' + top)
      }
      const block = view.blockLayer.querySelector('.salp-code-block')
      if (top > 1000) {
        if (block) errors.push('offscreen suggestion at ' + top)
        continue
      }
      const anchor = view.boxOf(at)
      if (!block || !anchor) {
        errors.push('missing suggestion at ' + top)
        continue
      }
      const rect = block.getBoundingClientRect()
      if (Math.abs(rect.x - anchor.left) > 1 || Math.abs(rect.y - anchor.bottom) > 1)
        errors.push('detached suggestion at ' + top)
      if (left && document.elementFromPoint(16, rect.y + 5)?.closest('.salp-code-block'))
        errors.push('suggestion covers gutter')
      if (!document.elementFromPoint(370, rect.y + 10)?.closest('.salp-code-block'))
        errors.push('suggestion is cut off')
    }
  } finally {
    ghost.dispose()
    view.dispose()
    model.dispose()
  }
  return errors
}
let peeked: { outer: EditorView; block: HTMLElement; preview: ReturnType<typeof peek> }

/** Opens a preview between two lines, for the browser to scroll with a real wheel. */
async function startPeek(gpu: boolean) {
  const model = new EditorModel(new EditorDocument('[1, 2]\n'.repeat(1000), json))
  const outer = new EditorView(document.getElementById('editor')!, model)
  if (gpu) drawWithGpu(outer)
  const preview = peek(outer, model.text, json, 500, model.text.lineStart(502), 7, async () => ({
    document: model.document,
    release() {},
    retainUnsaved() {}
  }))
  const block = document.createElement('div')
  block.append(preview.element)
  outer.addBlocks([{ line: 3, isAbove: false, height: 140, render: () => block }])
  outer.flush()
  preview.element.focus()
  await new Promise(requestAnimationFrame)
  await new Promise(requestAnimationFrame)
  peeked = { outer, block, preview }
  const { x, y } = preview.element.getBoundingClientRect()
  return { x: x + 100, y: y + 70 }
}
const peekedLine = (y: number) => {
  const { outer, preview } = peeked
  const { left } = preview.element.getBoundingClientRect()
  const text = document.elementFromPoint(left + 100, y)?.closest('[data-peek]')
  return {
    outer: outer.scrollTop,
    inside: !!text,
    top: preview.element.querySelector('.salp-code')!.scrollTop
  }
}
async function endPeek() {
  const { outer, preview } = peeked
  const errors: string[] = []
  const scroller = preview.element.querySelector('.salp-code')!
  const top = scroller.scrollTop
  // It leaves the page while it is far away, and comes back as it was.
  outer.scrollToLine(900)
  outer.focus()
  outer.flush()
  if (preview.element.isConnected) errors.push('peek stays')
  await new Promise(requestAnimationFrame)
  await new Promise(requestAnimationFrame)
  outer.scrollToLine(0)
  outer.flush()
  await new Promise(requestAnimationFrame)
  await new Promise(requestAnimationFrame)
  if (scroller.scrollTop !== top) errors.push('peek lost its place ' + scroller.scrollTop)
  await preview.edit()
  const inner = preview.view!
  if (scroller.scrollTop !== top || inner.options.readOnly) errors.push('peek moved to edit')
  preview.close()
  outer.dispose()
  outer.model.dispose()
  return errors
}
Object.assign(window, { check, checkSuggestion, startPeek, peekedLine, endPeek })

function startDrag(gpu: boolean) {
  const model = new EditorModel(new EditorDocument('one two'))
  const view = new EditorView(document.getElementById('editor')!, model)
  if (gpu) drawWithGpu(view)
  view.use(drag)
  view.focus()
  model.select(singleSelection(0, 3))
  view.flush()
  const a = view.boxOf(1)!,
    b = view.boxOf(7)!
  Object.assign(window, {
    endDrag() {
      const s = model.text.toString()
      view.dispose()
      model.dispose()
      return s
    }
  })
  return { x: a.left, y: (a.top + a.bottom) / 2, to: b.left }
}
Object.assign(window, { startDrag })
