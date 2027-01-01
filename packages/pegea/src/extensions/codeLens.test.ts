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

it.each([[[]], [[3]]])('needs no frame for the first lenses without a label: %j', async found => {
  stubPage()
  vi.useFakeTimers()
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  const { model, view } = createEditor('word\n'.repeat(100))
  await vi.advanceTimersByTimeAsync(100)
  let frames = 0
  view.onRendered(() => frames++)
  const lines = Int32Array.from(found)
  const places = vi.fn(async () => ({ lines, positions: lines.map(line => line * 5), ids: lines }))
  let count = 0
  const lens = codeLens(view, {
    places,
    counts: async ids => ids.map(() => count),
    label: String,
    open: vi.fn()
  })
  const buttons = () => view.blockLayer.querySelectorAll('button:not(:empty)').length
  try {
    await vi.advanceTimersByTimeAsync(1000)
    expect(places).toHaveBeenCalledOnce()
    expect(frames).toBe(0)
    expect(buttons()).toBe(0)
    // A label needs room, and so a frame.
    count = 2
    lens.refresh()
    await vi.advanceTimersByTimeAsync(1000)
    expect(buttons()).toBe(lines.length)
    expect(frames > 0).toBe(lines.length > 0)
  } finally {
    lens.dispose()
    view.dispose()
    model.dispose()
    vi.useRealTimers()
  }
})

it('draws again after an edit only if the lenses are elsewhere', async () => {
  stubPage()
  vi.useFakeTimers()
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  const { model, view } = createEditor('word\n'.repeat(100))
  let lines = Int32Array.of()
  const counts = vi.fn(async (ids: number[]) => ids.map(() => 1))
  const lens = codeLens(view, {
    places: async () => ({
      lines,
      positions: Int32Array.from(lines, line => model.text.lineStart(line)),
      ids: lines
    }),
    counts,
    label: String,
    open: vi.fn()
  })
  let frames = 0
  view.onRendered(() => frames++)
  /** The frames after the one that shows an edit at the end of a line. */
  const framesAfterEdit = async (line: number) => {
    const at = model.text.lineEnd(line)
    model.edit({ changes: [{ from: at, to: at, insert: model.text.create('x') }] })
    view.flush()
    frames = 0
    await vi.advanceTimersByTimeAsync(1000)
    return frames
  }
  const buttons = () => view.blockLayer.querySelectorAll('button:not(:empty)').length
  try {
    await vi.advanceTimersByTimeAsync(1000)
    expect(await framesAfterEdit(0)).toBe(0)
    lines = Int32Array.of(2, 4)
    expect(await framesAfterEdit(0)).toBeGreaterThan(0)
    expect(buttons()).toBe(2)
    counts.mockClear()
    expect(await framesAfterEdit(0)).toBe(0)
    // What a lens says can change although it stays where it is.
    expect(counts).toHaveBeenCalledOnce()
    lines = Int32Array.of(2, 5)
    expect(await framesAfterEdit(0)).toBeGreaterThan(0)
    lines = Int32Array.of()
    expect(await framesAfterEdit(0)).toBeGreaterThan(0)
    expect(buttons()).toBe(0)
  } finally {
    lens.dispose()
    view.dispose()
    model.dispose()
    vi.useRealTimers()
  }
})

it('collapses empty rows and restores counts after project edits', async () => {
  stubPage()
  vi.useFakeTimers()
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  const { model, view } = createEditor('    word\n'.repeat(100))
  const lines = Int32Array.of(0, 2, 20)
  const positions = Int32Array.from(lines, n => model.text.lineStart(n) + 4)
  const label = vi.fn((n: number) => n + ' references')
  let count = 0
  const lens = codeLens(view, {
    places: async () => ({ lines, positions, ids: lines }),
    counts: async ids => ids.map(id => (id ? count : null)),
    label,
    open: vi.fn()
  })
  const reserved = (line: number) => view.layout.topOf(line) - view.layout.outerTopOf(line)
  try {
    await vi.advanceTimersByTimeAsync(180)
    view.flush()
    expect(label).not.toHaveBeenCalled()
    expect(reserved(0)).toBe(0)
    expect(reserved(2)).toBe(0)
    expect(view.blockLayer.textContent).toBe('')
    model.select(singleSelection(positions[1]!))
    expect(lens.title).toBeFalsy()
    count = 2
    lens.refresh()
    await vi.advanceTimersByTimeAsync(120)
    view.flush()
    expect(reserved(2)).toBe(view.lineHeight)
    expect(lens.title).toBe('2 references')
    view.layout.fold(0, 10)
    lens.dispose()
    view.layout.unfoldAll()
    expect(view.layout.height).toBe(model.text.lines * view.lineHeight)
  } finally {
    view.dispose()
    model.dispose()
    vi.useRealTimers()
  }
})

it('keeps the first-line lens visible when a long file opens at the top', async () => {
  stubPage()
  vi.useFakeTimers()
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  const { model, view } = createEditor('say hello\n'.repeat(100))
  const lines = Int32Array.of(0)
  let offline = false
  const places = vi.fn(async () => (offline ? undefined : { lines, positions: lines, ids: lines }))
  const open = vi.fn()
  const lens = codeLens(view, {
    places,
    counts: async () => [1],
    label: () => '1 connected file',
    open
  })
  try {
    await vi.advanceTimersByTimeAsync(180)
    view.flush()
    expect(view.layout.topOf(0)).toBe(view.lineHeight)
    expect(view.scrollTop).toBe(0)
    expect(lens.title).toBe('1 connected file')
    const first = view.blockLayer.querySelector('button')!
    for (const insert of ['a', '\n']) {
      model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create(insert) }] })
      view.flush()
      expect(view.layout.topOf(0)).toBe(view.lineHeight)
      await vi.advanceTimersByTimeAsync(545)
      view.flush()
      expect(first.textContent).toBe('1 connected file')
      expect(view.layout.topOf(0)).toBe(view.lineHeight)
      await vi.advanceTimersByTimeAsync(120)
    }
    offline = true
    model.edit({ changes: [{ from: 1, to: 1, insert: model.text.create('!') }] })
    await vi.advanceTimersByTimeAsync(650)
    first.click()
    expect(open).not.toHaveBeenCalled()
    offline = false
    lens.refresh()
    await vi.advanceTimersByTimeAsync(650)
    view.flush()
    expect(places).toHaveBeenCalledTimes(5)
    first.click()
    expect(open).toHaveBeenCalledWith(0, 0)
  } finally {
    lens.dispose()
    view.dispose()
    model.dispose()
    vi.useRealTimers()
  }
})

it('keeps visible and collapsed lenses stable until the new counts arrive', async () => {
  stubPage()
  vi.useFakeTimers()
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  const { model, view } = createEditor('first\nsecond\nthird')
  const lines = Int32Array.of(0, 1)
  let generation = 0
  let fails = false
  const open = vi.fn()
  const lens = codeLens(view, {
    places: async () => {
      if (fails) return
      generation += 2
      return {
        lines,
        positions: lines.map(line => model.text.lineStart(line)),
        ids: lines.map(line => line + generation)
      }
    },
    counts: async () => [generation, 0],
    label: n => n + ' files',
    open
  })
  try {
    await vi.advanceTimersByTimeAsync(200)
    view.flush()
    const first = view.blockLayer.querySelector('button')!
    expect(first.textContent).toBe('2 files')
    const top = view.layout.topOf(2)
    model.edit({ changes: [{ from: 14, to: 14, insert: model.text.create('!') }] })
    view.flush()
    first.click()
    expect(open).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(540)
    view.flush()
    expect(view.layout.topOf(2)).toBe(top)
    expect(first.textContent).toBe('2 files')
    await vi.advanceTimersByTimeAsync(110)
    expect(view.layout.topOf(2)).toBe(top)
    expect(first.textContent).toBe('4 files')
    first.click()
    expect(open).toHaveBeenCalledWith(0, 4)
    // Splitting the line with no connections must add only the typed newline.
    const before = view.layout.height
    model.edit({ changes: [{ from: 6, to: 6, insert: model.text.create('\n') }] })
    view.flush()
    expect(view.layout.height).toBe(before + view.lineHeight)
    expect(first.textContent).toBe('4 files')
    lines[1] = 2
    await vi.advanceTimersByTimeAsync(630)
    view.flush()
    expect(view.layout.height).toBe(before + view.lineHeight)
    expect(first.textContent).toBe('6 files')
    // After a failed request, the next change in the project asks again.
    fails = true
    model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('x') }] })
    await vi.advanceTimersByTimeAsync(1000)
    fails = false
    lens.refresh()
    await vi.advanceTimersByTimeAsync(500)
    view.flush()
    await vi.advanceTimersByTimeAsync(100)
    expect(first.textContent).toBe('8 files')
    first.click()
    expect(open).toHaveBeenCalledTimes(2)
  } finally {
    lens.dispose()
    view.dispose()
    model.dispose()
    vi.useRealTimers()
  }
})

it('retains unresolved heights and the overlapping labels while scrolling through an edit', async () => {
  stubPage()
  vi.useFakeTimers()
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  const { model, view } = createEditor('abc\n'.repeat(100))
  const ids = Int32Array.from({ length: 60 }, (_, i) => i)
  const lens = codeLens(view, {
    places: async () => {
      const lines = ids.map(id => id + model.text.lines - 101)
      return { ids, lines, positions: lines.map(line => model.text.lineStart(line)) }
    },
    counts: async rows => rows.map(id => id + 1),
    label: n => n + ' files',
    open: vi.fn()
  })
  try {
    await vi.advanceTimersByTimeAsync(50)
    view.flush()
    const before = view.layout.height
    model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('\n') }] })
    view.flush()
    expect(view.layout.height).toBe(before + view.lineHeight)
    await vi.advanceTimersByTimeAsync(700)
    view.scrollToLine(10)
    view.flush()
    await vi.advanceTimersByTimeAsync(120)
    const shown = () =>
      [...view.blockLayer.querySelectorAll('button')]
        .map(b => b.textContent)
        .filter(Boolean)
        .toSorted()
    const labels = shown()
    expect(labels.length).toBeGreaterThan(3)
    model.edit({ changes: [{ from: 1, to: 1, insert: model.text.create('!') }] })
    view.scrollToLine(11)
    view.flush()
    expect(shown()).toEqual(labels.slice(1))
    view.scrollToLine(10)
    view.flush()
    expect(shown()).toEqual(labels.slice(1))
  } finally {
    lens.dispose()
    view.dispose()
    model.dispose()
    vi.useRealTimers()
  }
})

it.each([true, false])('keeps the labels in view when scrolling far, edited: %s', async edited => {
  stubPage()
  vi.useFakeTimers()
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  const { model, view } = createEditor('abc\n'.repeat(100))
  const lines = Int32Array.from({ length: 60 }, (_, i) => i)
  const lens = codeLens(view, {
    places: async () => ({
      ids: lines,
      lines,
      positions: lines.map(line => model.text.lineStart(line))
    }),
    counts: async rows => rows.map(id => id + 1),
    label: n => n + ' files',
    open: vi.fn()
  })
  const buttons = () =>
    new Map(
      [...view.blockLayer.querySelectorAll('button')]
        .filter(button => button.textContent)
        .map(button => [button.textContent, button])
    )
  const scrollTo = async (line: number) => {
    view.scrollToLine(line)
    view.flush()
    await vi.advanceTimersByTimeAsync(120)
    view.flush()
  }
  try {
    await vi.advanceTimersByTimeAsync(700)
    for (const by of [3, -3, 2, -1]) {
      await scrollTo(20)
      const before = [...buttons()].sort(([a], [b]) => parseInt(a!) - parseInt(b!))
      expect(before.length).toBeGreaterThan(4)
      if (edited) model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('!') }] })
      view.scrollToLine(20 + by)
      view.flush()
      const after = buttons()
      const kept = by > 0 ? before.slice(by) : before.slice(0, by)
      for (const [label, button] of kept) expect(after.get(label)).toBe(button)
      await vi.advanceTimersByTimeAsync(700)
    }
  } finally {
    lens.dispose()
    view.dispose()
    model.dispose()
    vi.useRealTimers()
  }
})

/** Lenses at some lines of 100, whose places follow the text like those of a server. */
function placed(at: number[], count: (id: number) => number | null = id => id + 1) {
  stubPage()
  vi.useFakeTimers()
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  const { model, view } = createEditor(
    Array.from({ length: 100 }, (_, i) => `line ${i}\n`).join('')
  )
  const state = { online: true, firstId: 0 }
  const lens = codeLens(view, {
    places: async () => {
      if (!state.online) return undefined
      const ids: number[] = []
      const lines: number[] = []
      for (const line of at) {
        const position = model.text.toString().indexOf(`line ${line}\n`)
        if (position < 0) continue
        ids.push(state.firstId + line)
        lines.push(model.text.lineAt(position))
      }
      return {
        ids: Int32Array.from(ids),
        lines: Int32Array.from(lines),
        positions: Int32Array.from(lines, line => model.text.lineStart(line))
      }
    },
    counts: async ids => ids.map(id => count(id - state.firstId)),
    label: n => n + ' files',
    open: vi.fn()
  })
  return {
    model,
    view,
    lens,
    state,
    insert(from: number, text: string, to = from) {
      model.edit({ changes: [{ from, to, insert: model.text.create(text) }] })
      view.flush()
    },
    /** The space above the text of a line. */
    space: (line: number) => view.layout.topOf(line) - view.layout.outerTopOf(line),
    labels: () =>
      [...view.blockLayer.querySelectorAll('button')].map(b => b.textContent).filter(Boolean),
    async wait(time = 700) {
      await vi.advanceTimersByTimeAsync(time)
      view.flush()
    },
    [Symbol.dispose]() {
      lens.dispose()
      view.dispose()
      model.dispose()
      vi.useRealTimers()
    }
  }
}

it('reserves space above the right lines when an edit opens a fold', async () => {
  for (const [line, text, added] of [
    [6, 'a much longer text than before', 0],
    [5, '\n', 1]
  ] as const) {
    using editor = placed([2, 7, 9, 12])
    const { view, model } = editor
    await editor.wait()
    view.layout.fold(5, 10)
    view.requestRender()
    await editor.wait()
    editor.insert(added ? model.text.lineEnd(line) : model.text.lineStart(line), text)
    expect(view.layout.isFolded).toBe(false)
    const reserved = Array.from({ length: 20 }, (_, i) => i).filter(i => editor.space(i))
    expect(reserved).toEqual([2, 7 + added, 9 + added, 12 + added])
  }
})

it('opens no gap for a lens without space whose count is not known', async () => {
  using editor = placed([0], () => null)
  await editor.wait(50)
  expect(editor.view.blockLayer.querySelectorAll('button')).toHaveLength(1)
  expect(editor.space(0)).toBe(0)
  editor.insert(0, '\n')
  expect([editor.space(0), editor.space(1)]).toEqual([0, 0])
})

it('keeps the labels around one that comes or goes', async () => {
  using editor = placed([1, 2, 3, 4])
  const { model } = editor
  await editor.wait()
  await editor.wait()
  const all = ['2 files', '3 files', '4 files', '5 files']
  const kept = ['2 files', '4 files', '5 files']
  expect(editor.labels().toSorted()).toEqual(all)
  editor.insert(model.text.lineEnd(1), '', model.text.lineEnd(2))
  expect(editor.labels().toSorted()).toEqual(kept)
  await editor.wait()
  // The line comes back, and its lens once the places are known.
  editor.insert(model.text.lineStart(2), 'line 2\n')
  await editor.wait(545)
  expect(editor.labels().toSorted()).toEqual(kept)
  await editor.wait()
  expect(editor.labels().toSorted()).toEqual(all)
})

it('asks for the places again when the first request failed', async () => {
  using editor = placed([1, 3])
  editor.state.online = false
  await editor.wait()
  editor.state.online = true
  editor.lens.refresh()
  await editor.wait()
  await editor.wait()
  expect(editor.labels()).toEqual(['2 files', '4 files'])
})

it('keeps counts at their lines when an edit follows new places before a frame', async () => {
  using editor = placed([1, 2, 3, 4])
  const { model } = editor
  await editor.wait()
  await editor.wait()
  const all = editor.labels()
  expect(all).toHaveLength(4)
  // The server numbers its rows anew.
  editor.state.firstId = 1
  editor.insert(model.text.length, '!')
  await vi.advanceTimersByTimeAsync(500)
  editor.insert(model.text.length, '!')
  expect(editor.labels()).toEqual(all)
})

it('opens no gaps above lines without files that are off the screen', async () => {
  using editor = placed([0, 40, 50, 60], id => (id ? 0 : 1))
  const { model, view } = editor
  await editor.wait()
  for (const line of [40, 50, 60, 0]) {
    view.scrollToLine(line)
    view.flush()
    await editor.wait()
  }
  const spaces = () => [0, 40, 50, 60].map(editor.space)
  expect(spaces()).toEqual([view.lineHeight, 0, 0, 0])
  // Two edits before a frame, like quick typing with a caret at each end.
  for (let i = 0; i < 2; i++)
    model.edit({
      changes: [1, 80].map(line => {
        const from = model.text.lineEnd(line)
        return { from, to: from, insert: model.text.create('!') }
      })
    })
  view.flush()
  expect(spaces()).toEqual([view.lineHeight, 0, 0, 0])
  await editor.wait()
  view.layout.fold(35, 30)
  view.layout.unfold(35)
  expect(spaces()).toEqual([view.lineHeight, 0, 0, 0])
})

it('shows one label after joining two lines that have one', async () => {
  using editor = placed([1, 2, 3])
  await editor.wait()
  await editor.wait()
  const { text } = editor.model
  editor.insert(text.lineEnd(1), '', text.lineStart(2))
  expect(editor.labels().toSorted()).toEqual(['2 files', '4 files'])
})

it('shows no count at another line after edits in a hidden editor', async () => {
  using editor = placed([1, 2, 3, 4])
  const { model, view } = editor
  await editor.wait()
  await editor.wait()
  const edit = () => model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('!') }] })
  const { height } = view
  view.height = 0
  edit()
  editor.state.firstId = 1
  await vi.advanceTimersByTimeAsync(700)
  edit()
  view.height = height
  view.requestRender()
  view.flush()
  expect(editor.labels()).toEqual([])
  await editor.wait()
  await editor.wait()
  expect(editor.labels().toSorted()).toEqual(['2 files', '3 files', '4 files', '5 files'])
})

it('shows the count of the line that is left after deleting up to its lens', async () => {
  using editor = placed([1, 2, 3], id => (id === 1 ? 0 : id + 1))
  await editor.wait()
  await editor.wait()
  const { text } = editor.model
  editor.insert(text.lineStart(1), '', text.lineStart(2))
  expect(editor.labels().toSorted()).toEqual(['3 files', '4 files'])
  expect(editor.space(1)).toBe(editor.view.lineHeight)
})

it('keeps labels and space when text is typed in front of a lens', async () => {
  using editor = placed([1, 40, 41])
  const { model, view } = editor
  await editor.wait()
  await editor.wait()
  model.edit({
    changes: [1, 40, 41].map(line => {
      const from = model.text.lineStart(line)
      return { from, to: from, insert: model.text.create('my ') }
    })
  })
  view.flush()
  await editor.wait(520)
  expect(editor.labels()).toEqual(['2 files'])
  model.edit({
    changes: [2, 80].map(line => {
      const from = model.text.lineEnd(line)
      return { from, to: from, insert: model.text.create('\n') }
    })
  })
  view.flush()
  expect([1, 41, 42].map(editor.space)).toEqual([1, 1, 1].map(() => view.lineHeight))
})

it('does not walk the lines of a long file for an edit after unfolding', async () => {
  using editor = placed([1, 3])
  const { model, view } = editor
  await editor.wait()
  view.layout.fold(5, 3)
  view.layout.fold(20, 3)
  view.layout.unfold(5)
  view.flush()
  const walk = vi.spyOn(view.layout, 'moveBy')
  model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('!') }] })
  expect(walk).not.toHaveBeenCalled()
})
