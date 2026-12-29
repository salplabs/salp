// @vitest-environment jsdom
import { expect, it, vi } from 'vite-plus/test'
import { createEditor, stubPage } from '../testPage'
import { codeLens } from './codeLens'
import { singleSelection } from '../model/selection'

it('reserves fixed rows, resolves just a window, preserves the anchor and reuses buttons', async () => {
  stubPage()
  vi.useFakeTimers()
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  const { model, view } = createEditor('abc\n'.repeat(20000))
  view.scrollToLine(12000)
  view.flush()
  const before = view.scrollPosition
  const places = vi.fn(async () => {
    const lines = Int32Array.from({ length: 10000 }, (_, i) => 2 * i)
    return { lines, positions: Int32Array.from(lines, n => model.text.lineStart(n)), ids: lines }
  })
  const counts = vi.fn(async (ids: number[]) => ids.map(() => 1))
  const open = vi.fn()
  const lens = codeLens(view, { places, counts, label: n => n + ' usage', open })
  try {
    await vi.advanceTimersByTimeAsync(35)
    view.flush()
    expect(view.scrollPosition).toEqual(before)
    const placed = view.layout.version
    await vi.advanceTimersByTimeAsync(120)
    expect(counts).toHaveBeenCalledTimes(1)
    expect(counts.mock.calls[0]![0].length).toBeLessThan(12)
    expect(view.layout.version).toBe(placed)
    const first = view.blockLayer.querySelector('button')!
    expect(first.textContent).toBe('1 usage')
    first.click()
    expect(open).toHaveBeenCalled()
    const second = view.blockLayer.querySelectorAll('button')[1]!
    const style = second.style.transform
    view.scrollToLine(12002)
    view.flush()
    expect(second.textContent).toBe('1 usage')
    expect(second.style.transform).toBe(style)
    view.scrollToLine(12000)
    view.flush()
    expect(second.style.transform).toBe(style)
    view.scrollToLine(18000)
    view.flush()
    expect(view.blockLayer.querySelector('button')).toBe(first)
    model.select(singleSelection(model.text.lineStart(18000)))
    lens.show()
    expect(open).toHaveBeenLastCalledWith(72000, 18000)
    model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('\n') }] })
    view.flush()
    expect(places).toHaveBeenCalledTimes(1)
    expect(view.layout.topOf(18001) - view.layout.outerTopOf(18001)).toBe(view.lineHeight)
    view.toggleFold(0)
  } finally {
    lens.dispose()
    expect(view.blockLayer.querySelector('button')).toBeNull()
    view.dispose()
    model.dispose()
    vi.useRealTimers()
  }
})
