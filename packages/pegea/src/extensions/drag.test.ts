// @vitest-environment jsdom
import { beforeAll, expect, it } from 'vite-plus/test'
import { createEditor, stubPage } from '../testPage'
import { singleSelection } from '../model/selection'
import { dropText } from './drag'
import { linkedEditing } from './linkedEditing'
beforeAll(() => stubPage())
it('moves disjoint selections with one history entry, rejecting a drop inside', () => {
  const { model, view } = createEditor('abc DEF ghi')
  model.select({
    ranges: [
      { anchor: 0, head: 3 },
      { anchor: 7, head: 4 }
    ],
    main: 1
  })
  expect(dropText(view, view, 5, false)).toBe(false)
  expect(dropText(view, view, 11, false)).toBe(true)
  expect(model.text.toString()).toBe('  ghiabc\nDEF')
  expect(model.undo()).toBe(true)
  expect(model.text.toString()).toBe('abc DEF ghi')
  expect(model.undo()).toBe(false)
  expect(dropText(view, view, 11, true)).toBe(true)
  expect(model.text.toString()).toBe('abc DEF ghiabc\nDEF')
  view.dispose()
})
it('protects both documents and uses their own undo stacks', () => {
  const a = createEditor('abc')
  const b = createEditor('DEF', { readOnly: true })
  a.model.select(singleSelection(0, 3))
  b.model.select(singleSelection(0, 3))
  expect(dropText(a.view, b.view, 0, false)).toBe(false)
  expect(dropText(b.view, a.view, 3, false)).toBe(true)
  expect(b.model.text.toString()).toBe('DEF')
  expect(a.model.text.toString()).toBe('abcDEF')
  a.model.undo()
  b.view.setOptions({ readOnly: false })
  expect(dropText(a.view, b.view, 0, false)).toBe(true)
  expect(a.model.text.length).toBe(0)
  expect(b.model.text.toString()).toBe('abcDEF')
  a.model.undo()
  b.model.undo()
  expect(a.model.text.toString()).toBe('abc')
  expect(b.model.text.toString()).toBe('DEF')
  a.view.dispose()
  b.view.dispose()
})

it('moves only the dragged range when both documents have linked names', () => {
  const a = createEditor('t.foo + t.foo')
  const b = createEditor('t.bar + t.bar')
  a.model.select(singleSelection(2, 5))
  b.model.select(singleSelection(5))
  for (const { view } of [a, b]) linkedEditing(Int32Array.of(2, 10), 3, () => false)(view)
  expect(dropText(a.view, b.view, 5, false)).toBe(true)
  expect(a.model.text.toString()).toBe('t. + t.foo')
  expect(b.model.text.toString()).toBe('t.barfoo + t.bar')
  a.view.dispose()
  b.view.dispose()
})
