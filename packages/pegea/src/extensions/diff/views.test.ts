// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from 'vite-plus/test'
import { json } from '../../language/json'
import { singleSelection } from '../../model/selection'
import { createEditor, stubPage } from '../../testPage'
import { Text } from '../../text/text'
import { ChangeMarkers } from './changeMarkers'
import { DiffView } from './diffView'
import { LineChanges } from './lineChanges'

beforeAll(() => stubPage(600, 800))

const press = (view: { content: HTMLElement }, key: string, options: KeyboardEventInit = {}) =>
  view.content.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
  )

function mark(base: string, text: string) {
  const { model, view } = createEditor(text)
  const changes = new LineChanges(model.document)
  changes.base = Text.of(base)
  const markers = new ChangeMarkers(view, changes)
  view.flush()
  const paints = () =>
    [...view.dom.querySelectorAll<HTMLElement>('.salp-code-gutter .salp-code-box')]
      .map(box => [/code-(\w+)\)/.exec(box.style.cssText)?.[1], box.style.top])
      .filter(([paint]) => ['added', 'modified', 'deleted'].includes(paint!))
  const card = () => {
    view.flush()
    return view.dom.querySelector<HTMLElement>('.salp-code-panel')
  }
  return { model, view, changes, markers, paints, card }
}

it('marks changes next to their lines', () => {
  const { model, view, paints, markers } = mark('a\nb\nc\nd\ne', 'a\nB\nc\ne\nf')
  expect(paints()).toEqual([
    ['modified', '20px'],
    ['deleted', '58.5px'],
    ['added', '80px']
  ])
  model.edit({ changes: [{ from: 0, to: 0, insert: Text.of('new\n') }] })
  view.flush()
  expect(paints()[0]).toEqual(['added', '0px'])
  expect(paints()[1]).toEqual(['modified', '40px'])
  markers.dispose()
  view.flush()
  expect(paints()).toEqual([])
})

it('goes from change to change', () => {
  const { model, view, markers } = mark('a\nb\nc\nd\ne', 'a\nB\nc\ne\nf')
  const line = () => model.text.lineAt(model.selection.ranges[0]!.head)
  const lines = [1, 1, 1, -1].map(direction => {
    markers.go(direction as 1 | -1)
    return line()
  })
  expect(lines).toEqual([1, 3, 4, 3])
  press(view, 'F5', { altKey: true })
  press(view, 'F5', { altKey: true })
  expect(line()).toBe(1)
})

it('updates an open change when the same lines have a new base', () => {
  const { changes, markers, card } = mark('old', 'current')
  markers.toggle()
  expect(card()?.textContent).toContain('old')
  changes.base = Text.of('other')
  expect(card()?.textContent).toContain('other')
})

it('shows what a change replaced, and takes it back', () => {
  const { model, view, markers, card } = mark(
    '{\n  "a": 10,\n  "b": 2\n}',
    '{\n  "a": 25,\n  "b": 2\n}'
  )
  expect(markers.toggle()).toBe(false)
  model.select(singleSelection(4))
  expect(markers.toggle()).toBe(true)
  expect(card()?.textContent).toContain('Modified1 of 1+1−1')
  expect(card()?.querySelector('.salp-code-removed-line')?.textContent).toContain('"a": 10,')
  expect(card()?.querySelector('mark')?.textContent).toBe('10')
  // Typing inside of the change keeps it open.
  model.edit({ changes: [{ from: 11, to: 11, insert: Text.of('7') }] })
  expect(card()).not.toBeNull()
  press(view, 'Escape')
  expect(card()).toBeNull()
  markers.toggle()
  card()!.querySelector<HTMLElement>('[title=Revert]')!.click()
  expect(model.text.toString()).toBe('{\n  "a": 10,\n  "b": 2\n}')
  expect(card()).toBeNull()
  model.undo()
  expect(model.text.toString()).toContain('257')
})

it('has marks that are easy to hit, and say so', () => {
  const { view, card } = mark('a\nb\nc\nd\ne', 'a\nB\nc\ne\nf')
  const at = (type: string, clientX: number, clientY: number) => {
    view.canvas.dispatchEvent(new MouseEvent(type, { clientX, clientY, bubbles: true }))
    return view.canvas.style.cursor
  }
  // Everything up to the numbers, but not the numbers, which select lines.
  expect([1, 14, 18].map(x => at('pointermove', x, 30))).toEqual(['pointer', 'pointer', ''])
  // The mark of removed lines is between the third and the fourth line, and lines are 20 high.
  expect([45, 55, 65].map(y => at('pointermove', 1, y))).toEqual(['', 'pointer', 'pointer'])
  // The mark below the pointer is wider.
  at('pointermove', 1, 30)
  view.flush()
  const widths = () =>
    [...view.dom.querySelectorAll<HTMLElement>('.salp-code-gutter .salp-code-box')]
      .filter(box => box.style.cssText.includes('modified'))
      .map(box => box.style.width)
  expect(widths()).toEqual(['3px', '6px'])
  expect(at('pointerleave', 1, 30)).toBe('')
  view.flush()
  expect(widths()).toEqual(['3px'])
  // That of removed lines is wide already, and gets higher.
  const heights = () =>
    [...view.dom.querySelectorAll<HTMLElement>('.salp-code-gutter .salp-code-box')]
      .filter(box => box.style.cssText.includes('deleted'))
      .map(box => box.style.height)
  expect(heights()).toEqual(['3px'])
  at('pointermove', 1, 60)
  view.flush()
  expect(heights()).toEqual(['3px', '6px'])
  const click = (y: number) =>
    view.gutterHandlers.at(-1)!(0, 'icon', new MouseEvent('mousedown', { clientX: 14, clientY: y }))
  expect(click(55)).toBe(true)
  expect(card()?.textContent).toContain('Removed')
  // In a script, breakpoints have the room next to the marks.
  view.gutterHint = { paint: 0, icon: '●' }
  expect(click(30)).toBe(false)
})

function compare(old: string, next: string, onComment?: (line: number, text: string) => void) {
  const diff = new DiffView(document.body, old, next, { language: json, onComment })
  diff.view.measure()
  diff.view.flush()
  const { view } = diff
  const flushed =
    <T>(read: () => T) =>
    () => {
      view.flush()
      return read()
    }
  return {
    diff,
    rows: flushed(() => view.rows.all.map(({ element }) => element.textContent)),
    removed: flushed(() =>
      [...view.dom.querySelectorAll('.salp-code-removed-line')].map(row => row.textContent)
    ),
    divider: flushed(() => view.dom.querySelector<HTMLElement>('.salp-code-divider'))
  }
}

it('compares two texts in one', () => {
  const lines = Array.from({ length: 40 }, (_, at) => `line ${at}`)
  const old = lines.join('\n')
  const next = lines.with(20, 'changed 20').join('\n')
  const { diff, rows, removed, divider } = compare(old, next)
  expect(rows()).toEqual(['line 0', ...lines.slice(17, 20), 'changed 20', ...lines.slice(21, 24)])
  expect(removed()).toEqual(['line 20line'])
  expect(divider()?.textContent).toBe('⋯ 16 unchanged lines')
  divider()!.click()
  expect(rows().slice(0, 24)).toEqual([...lines.slice(0, 20), 'changed 20', ...lines.slice(21, 24)])

  // What was opened stays open.
  diff.update(old, lines.with(20, 'other').with(39, 'last').join('\n'))
  expect(rows()).toContain('line 5')
  expect(rows()).toContain('other')
  expect(diff.view.model.text.toString()).toContain('last')
  diff.update('', 'new\nfile')
  expect(removed()).toEqual([])
  expect(rows()).toEqual(['new', 'file'])
  diff.dispose()
})

it('compares the words of only those lines that are close to the screen', () => {
  const lines = Array.from({ length: 4000 }, (_, at) => `line ${at} ends`)
  const next = lines.map((line, at) => (at % 2 ? line : `${line} here`))
  const read = vi.spyOn(Text.prototype, 'slice')
  const { diff } = compare(lines.join('\n'), next.join('\n'))
  const { view } = diff
  const words = () => {
    view.flush()
    return view.dom.querySelectorAll('[style*="inserted-text"]').length
  }
  expect(words()).toBeGreaterThan(5)
  expect(read.mock.calls.length).toBeLessThan(1000)
  read.mockRestore()
  view.scrollToLine(3000)
  view.flush()
  expect(words()).toBeGreaterThan(5)
  diff.dispose()
})

it('takes comments on lines', () => {
  const onComment = vi.fn()
  const { diff } = compare('a\nb', 'a\nc', onComment)
  diff.view.gutterHandlers.at(-1)!(1, 'number', new MouseEvent('mousedown'))
  const field = () => diff.view.dom.querySelector<HTMLTextAreaElement>('textarea[placeholder]')
  expect(document.activeElement).toBe(field())
  field()!.value = ' Why? '
  field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  expect(onComment).toHaveBeenCalledWith(2, 'Why?')
  diff.view.flush()
  expect(field()).toBeNull()
  diff.dispose()
})

it('edits the shared document and keeps its history across both comparisons', async () => {
  vi.useFakeTimers()
  const { view, model } = createEditor('a\nb\nc\nd')
  const diff = new DiffView(document.body, 'a\nc\nd', model.document, { language: json })
  try {
    expect(diff.view.options.readOnly).toBe(false)
    diff.sideBySide(true)
    const left = diff.split!.left
    expect(left.options.readOnly).toBe(true)
    expect(left.layout.blocks.length).toBe(1)
    expect(left.layout.height).toBe(diff.view.layout.height)
    diff.view.model.edit({ changes: [{ from: 2, to: 3, insert: Text.of('new') }] })
    expect(model.text.toString()).toBe('a\nnew\nc\nd')
    diff.update('a\nc\nd', 'stale snapshot')
    expect(model.text.toString()).toBe('a\nnew\nc\nd')
    await vi.advanceTimersByTimeAsync(200)
    expect(left.layout.height).toBe(diff.view.layout.height)
    diff.sideBySide(false)
    model.undo()
    expect(diff.view.model.text.toString()).toBe('a\nb\nc\nd')
  } finally {
    diff.dispose()
    model.dispose()
    view.dispose()
    vi.useRealTimers()
  }
})

it('restores the original wrapping choice when leaving a split comparison', () => {
  for (const wraps of [false, true]) {
    const diff = new DiffView(document.body, 'a', 'b', { language: json, wraps })
    try {
      diff.sideBySide(true)
      expect(diff.view.options.wraps).toBe(false)
      diff.sideBySide(false)
      expect(diff.view.options.wraps).toBe(wraps)
    } finally {
      diff.dispose()
    }
  }
})
