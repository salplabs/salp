import { StudioDelta } from './model/texturePixels'
import { describe, expect, it } from 'vitest'
import { makeImageData as createImage } from '@salplabs/asset-source/imageData'
import { ResourceTransactions } from '@salplabs/ide-core/workspace'
import { changedPixelRect, PixelPatchHistory, createPixelPatchHistory } from './pixelHistory'
import type { TextureResourceState } from './textureEditorResource'
import { samePixelBytes } from './textureResourceValues'
import { SPRITE_HISTORY_LIMIT } from '@salplabs/editor-texture/sprite'

function stateWith(
  image: ImageData,
  overrides: Partial<TextureResourceState> = {}
): TextureResourceState {
  return {
    imageData: image,
    ...overrides
  }
}

function fillRect(
  image: ImageData,
  x: number,
  y: number,
  width: number,
  height: number,
  value: [number, number, number, number]
) {
  for (let row = y; row < y + height; row++) {
    for (let column = x; column < x + width; column++) {
      const offset = (row * image.width + column) * 4
      image.data[offset] = value[0]
      image.data[offset + 1] = value[1]
      image.data[offset + 2] = value[2]
      image.data[offset + 3] = value[3]
    }
  }
}

function imagesEqual(left: ImageData, right: ImageData): boolean {
  return (
    left.width === right.width &&
    left.height === right.height &&
    left.data.every((value, index) => value === right.data[index])
  )
}

describe('changedPixelRect', () => {
  it('returns the bounding rect of differing pixels', () => {
    const before = createImage(8, 8)
    const after = createImage(8, 8)
    fillRect(after, 3, 5, 2, 1, [255, 0, 0, 255])
    expect(changedPixelRect(before, after)).toEqual({ x: 3, y: 5, width: 2, height: 1 })
  })

  it('returns null for identical images', () => {
    const before = createImage(4, 4)
    expect(changedPixelRect(before, createImage(4, 4))).toBeNull()
  })

  it('finds the box across rows, columns and the last pixel', () => {
    const before = createImage(7, 5)
    const after = createImage(7, 5)
    fillRect(after, 1, 1, 1, 1, [1, 1, 1, 255])
    fillRect(after, 5, 3, 1, 1, [1, 1, 1, 255])
    fillRect(after, 6, 4, 1, 1, [1, 1, 1, 255])
    expect(changedPixelRect(before, after)).toEqual({ x: 1, y: 1, width: 6, height: 4 })
  })

  it('returns null for different sizes', () => {
    expect(changedPixelRect(createImage(4, 4), createImage(2, 2))).toBeNull()
  })

  it('narrows scanning to an optional searchRect', () => {
    const before = createImage(8, 8)
    const after = createImage(8, 8)
    fillRect(after, 4, 5, 2, 1, [12, 34, 56, 255])
    expect(changedPixelRect(before, after, { x: 3, y: 4, width: 4, height: 4 })).toEqual({
      x: 4,
      y: 5,
      width: 2,
      height: 1
    })
    expect(changedPixelRect(before, after, { x: 0, y: 0, width: 3, height: 3 })).toBeNull()
  })
})

describe('samePixelBytes', () => {
  it('compares aligned, unaligned, and non-multiple-of-4 buffers accurately', () => {
    const a = new Uint8ClampedArray([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    const b = new Uint8ClampedArray(a)
    expect(samePixelBytes(a, b)).toBe(true)
    b[9] = 99
    expect(samePixelBytes(a, b)).toBe(false)
    b[9] = 10
    b[4] = 88
    expect(samePixelBytes(a, b)).toBe(false)
    // Unaligned subarray fallback
    expect(samePixelBytes(a.subarray(1, 9), new Uint8ClampedArray(a.subarray(1, 9)))).toBe(true)
  })
})

describe('PixelPatchHistory', () => {
  it('reconstructs states through undo and redo', () => {
    const history = createPixelPatchHistory()
    const base = createImage(4, 4)
    history.push({ before: stateWith(base), after: stateWith(base), label: 'noop' })

    const first = createImage(4, 4)
    fillRect(first, 0, 0, 1, 1, [1, 2, 3, 255])
    expect(history.push({ before: stateWith(base), after: stateWith(first), label: 'first' })).toBe(
      true
    )

    const second = createImage(4, 4)
    fillRect(second, 0, 0, 1, 1, [1, 2, 3, 255])
    fillRect(second, 3, 3, 1, 1, [9, 9, 9, 255])
    expect(
      history.push({ before: stateWith(first), after: stateWith(second), label: 'second' })
    ).toBe(true)

    expect(history.undoSize).toBe(2)
    const undoneSecond = history.undo()
    expect(undoneSecond).toBeDefined()
    expect(imagesEqual(history.stateAt(history.position).imageData, first)).toBe(true)
    const undoneFirst = history.undo()
    expect(undoneFirst).toBeDefined()
    expect(imagesEqual(history.stateAt(history.position).imageData, base)).toBe(true)

    const redoneFirst = history.redo()
    expect(redoneFirst).toBeDefined()
    expect(imagesEqual(history.stateAt(history.position).imageData, first)).toBe(true)
    const redoneSecond = history.redo()
    expect(redoneSecond).toBeDefined()
    expect(imagesEqual(history.stateAt(history.position).imageData, second)).toBe(true)
  })

  it('keeps metadata transitions even when pixels are unchanged', () => {
    const history = createPixelPatchHistory()
    const image = createImage(4, 4)
    const before = stateWith(image)
    const after = stateWith(createImage(4, 4), { contentRevision: 1 })
    expect(history.push({ before, after })).toBe(true)
    expect(history.undoSize).toBe(1)
  })

  it('falls back to full-image storage when dimensions change', () => {
    const history = createPixelPatchHistory()
    const small = createImage(2, 2)
    const large = createImage(4, 4)
    fillRect(large, 1, 1, 2, 2, [7, 7, 7, 255])
    expect(history.push({ before: stateWith(small), after: stateWith(large) })).toBe(true)
    const undone = history.undo()
    expect(undone).toBeDefined()
    expect(imagesEqual(history.stateAt(history.position).imageData, small)).toBe(true)
    expect(history.redo()).toBeDefined()
    expect(imagesEqual(history.stateAt(history.position).imageData, large)).toBe(true)
  })

  it('rejects no-op pushes against the reconstructed tip', () => {
    const history = createPixelPatchHistory()
    const base = createImage(4, 4)
    const next = createImage(4, 4)
    fillRect(next, 0, 0, 1, 1, [5, 5, 5, 255])
    expect(history.push({ before: stateWith(base), after: stateWith(next) })).toBe(true)
    expect(history.push({ before: stateWith(next), after: stateWith(next) })).toBe(false)
    expect(history.undoSize).toBe(1)
  })

  it('merges the last transition when the group continues', () => {
    const history = createPixelPatchHistory()
    const base = createImage(4, 4)
    const afterOne = createImage(4, 4)
    fillRect(afterOne, 0, 0, 1, 1, [1, 1, 1, 255])
    expect(history.push({ before: stateWith(base), after: stateWith(afterOne) })).toBe(true)

    const afterTwo = createImage(4, 4)
    fillRect(afterTwo, 0, 0, 1, 1, [1, 1, 1, 255])
    fillRect(afterTwo, 2, 0, 1, 1, [2, 2, 2, 255])
    expect(history.mergeLast({ before: stateWith(afterOne), after: stateWith(afterTwo) })).toBe(
      true
    )
    expect(history.undoSize).toBe(1)

    const undone = history.undo()
    expect(undone).toBeDefined()
    expect(imagesEqual(history.stateAt(history.position).imageData, base)).toBe(true)
  })

  it('keeps as many steps as the Texture Studio document by default', () => {
    // The studio undoes through this history; a smaller cap dropped the oldest
    // strokes after 100 edits while the document could still undo them.
    const history = new PixelPatchHistory()
    let current = createImage(4, 4)
    const edits = SPRITE_HISTORY_LIMIT
    for (let index = 0; index < edits; index++) {
      const next = createImage(4, 4)
      fillRect(next, index % 4, (index >> 2) % 4, 1, 1, [index % 250, 1, 0, 255])
      history.push({ before: stateWith(current), after: stateWith(next) })
      current = next
    }
    expect(history.undoSize).toBe(edits)
    while (history.canUndo) history.undo()
    expect(imagesEqual(history.stateAt(0).imageData, createImage(4, 4))).toBe(true)
  })

  /** Push `count` one-pixel edits; returns every state, oldest first. */
  function paint(history: PixelPatchHistory, from: ImageData, count: number, seed = 0) {
    const states = [from]
    for (let index = 0; index < count; index++) {
      const next = createImage(from.width, from.height)
      next.data.set(states.at(-1)!.data)
      fillRect(next, (index + seed) % 4, ((index + seed) >> 2) % 4, 1, 1, [index + 1, seed, 9, 255])
      history.push({ before: stateWith(states.at(-1)!), after: stateWith(next) })
      states.push(next)
    }
    return states
  }

  it('folds the oldest steps so undo still reaches the loaded state', () => {
    const history = new PixelPatchHistory({ limit: 3 })
    const states = paint(history, createImage(4, 4), 7)
    expect(history.undoSize).toBe(3)
    expect(history.dirty).toBe(true)
    history.undo()
    history.undo()
    expect(imagesEqual(history.stateAt(history.position).imageData, states[5]!)).toBe(true)
    // The last step spans every folded edit back to the clean state.
    history.undo()
    expect(history.canUndo).toBe(false)
    expect(imagesEqual(history.stateAt(0).imageData, states[0]!)).toBe(true)
    expect(history.dirty).toBe(false)
    while (history.canRedo) history.redo()
    expect(imagesEqual(history.stateAt(history.position).imageData, states[7]!)).toBe(true)
  })

  it('keeps a save point in the middle of history reachable past the limit', () => {
    const history = new PixelPatchHistory({ limit: 3 })
    const before = paint(history, createImage(4, 4), 2)
    history.markClean()
    const after = paint(history, before.at(-1)!, 6, 5)
    expect(history.undoSize).toBe(3)
    while (history.canUndo) history.undo()
    expect(history.dirty).toBe(false)
    expect(imagesEqual(history.stateAt(0).imageData, before.at(-1)!)).toBe(true)
    history.redo()
    expect(imagesEqual(history.stateAt(history.position).imageData, after[4]!)).toBe(true)
  })

  it('drops instead of folding a step shared with other resources', () => {
    const owner = new ResourceTransactions()
    const shared = owner.create()
    shared.members.add({} as never)
    shared.members.add({} as never)
    const history = new PixelPatchHistory({ limit: 2 })
    const base = createImage(4, 4)
    const first = createImage(4, 4)
    fillRect(first, 0, 0, 1, 1, [1, 0, 0, 255])
    history.push({ before: stateWith(base), after: stateWith(first), transaction: shared })
    paint(history, first, 2, 3)
    // Folding would make undoing the shared step revert the other edits too.
    expect(history.transactionEntries('undo')).not.toContain(shared)
    expect(history.undoSize).toBe(2)
    expect(history.dirtyPointer).toBe(-1)
  })

  it('drops steps normally once the save point is unreachable anyway', () => {
    const history = new PixelPatchHistory({ limit: 2 })
    const states = paint(history, createImage(4, 4), 2)
    history.markClean()
    history.undo()
    // A new branch from here discards the saved redo side's checkpoint.
    paint(history, states[1]!, 3, 7)
    expect(history.undoSize).toBe(2)
    while (history.canUndo) history.undo()
    expect(history.dirty).toBe(true)
  })

  it('reports dirty relative to the clean pointer across trims', () => {
    const history = createPixelPatchHistory()
    const base = createImage(2, 2)
    history.push({ before: stateWith(base), after: stateWith(base) })
    const next = createImage(2, 2)
    fillRect(next, 0, 0, 1, 1, [3, 3, 3, 255])
    history.push({ before: stateWith(base), after: stateWith(next) })
    history.markClean()
    expect(history.dirty).toBe(false)
    history.undo()
    expect(history.dirty).toBe(true)
    history.redo()
    expect(history.dirty).toBe(false)
  })

  it('folds back to the save point when a resize exceeds the byte budget', () => {
    const history = createPixelPatchHistory({ byteBudget: 24 })
    const base = createImage(2, 2)
    const first = createImage(2, 2)
    fillRect(first, 0, 0, 1, 1, [1, 0, 0, 255])
    const second = createImage(2, 2)
    second.data.set(first.data)
    fillRect(second, 1, 0, 1, 1, [2, 0, 0, 255])
    const resized = createImage(1, 1)
    history.push({ before: stateWith(base), after: stateWith(first) })
    history.markClean()
    history.push({ before: stateWith(first), after: stateWith(second) })
    history.push({ before: stateWith(second), after: stateWith(resized) })

    // The step before the save goes; the two after it fold into one.
    expect(history.undoSize).toBe(1)
    expect(history.dirtyPointer).toBe(0)
    expect(history.undo()?.before.imageData).toEqual(first)
    expect(history.dirty).toBe(false)
  })
})

it('preserves transaction identity through compact pixel merge, trim, undo, and redo', () => {
  const owner = new ResourceTransactions()
  const [first, second, third] = [owner.create(), owner.create(), owner.create()]
  const states = [0, 1, 2, 3, 4].map(value => {
    const image = createImage(1, 1)
    fillRect(image, 0, 0, 1, 1, [value, 0, 0, 255])
    return stateWith(image)
  })
  const history = createPixelPatchHistory({ limit: 2 })
  history.push({ before: states[0]!, after: states[1]!, transaction: first })
  expect(history.mergeLast({ before: states[1]!, after: states[2]! })).toBe(true)
  expect(history.peekUndo()?.transaction).toBe(first)
  expect(history.transactionEntries('undo')).toEqual([first])

  history.push({ before: states[2]!, after: states[3]!, transaction: second })
  history.push({ before: states[3]!, after: states[4]!, transaction: third })
  expect(history.transactionEntries('undo')).toEqual([second, third])
  const redoEntry = history.undo()!
  expect(redoEntry.transaction).toBe(third)
  expect(history.transactionEntries('redo')).toEqual([third])
  expect(history.peekUndo()?.transaction).toBe(second)
  expect(history.peekRedo()?.transaction).toBe(third)
  expect(history.transactionEntries('undo')).toEqual([second])
  expect(history.redo()?.transaction).toBe(third)
  expect(history.stateAt(history.position).imageData.data[0]).toBe(4)
})

describe('PixelPatchHistory cursor state', () => {
  function stroke(base: ImageData, index: number): ImageData {
    const next = createImage(base.width, base.height)
    next.data.set(base.data)
    fillRect(next, (index * 3) % 6, (index * 5) % 6, 2, 2, [index + 1, 20, 30, 255])
    return next
  }

  it('walks every retained step in both directions and matches stateAt', () => {
    const history = createPixelPatchHistory({ limit: 5 })
    const images = [createImage(8, 8)]
    for (let index = 0; index < 9; index++) {
      const next = stroke(images[index]!, index)
      history.push({ before: stateWith(images[index]!), after: stateWith(next) })
      images.push(next)
    }
    expect(history.undoSize).toBe(5)
    // The oldest retained step folds every trimmed edit back to the clean state.
    const reached = (step: number) => (step === 4 ? images[0]! : images[8 - step]!)
    for (let step = 0; step < 5; step++) {
      const expected = images[9 - step]!
      expect(imagesEqual(history.stateAt(history.position).imageData, expected)).toBe(true)
      const item = history.undo()!
      expect(imagesEqual(item.after.imageData, expected)).toBe(true)
      expect(imagesEqual(item.before.imageData, reached(step))).toBe(true)
    }
    for (let step = 0; step < 5; step++) {
      const item = history.redo()!
      expect(imagesEqual(item.before.imageData, reached(4 - step))).toBe(true)
      expect(imagesEqual(item.after.imageData, images[5 + step]!)).toBe(true)
    }
  })

  it('returns states the caller can mutate without corrupting history', () => {
    const history = createPixelPatchHistory()
    const base = createImage(4, 4)
    const next = stroke(base, 0)
    history.push({ before: stateWith(base), after: stateWith(next) })
    const undone = history.undo()!
    undone.before.imageData.data.fill(9)
    undone.after.imageData.data.fill(9)
    expect(imagesEqual(history.stateAt(0).imageData, base)).toBe(true)
    expect(imagesEqual(history.redo()!.after.imageData, next)).toBe(true)
  })

  it('discards the redo branch when pushing after an undo', () => {
    const history = createPixelPatchHistory()
    const base = createImage(6, 6)
    const first = stroke(base, 0)
    const second = stroke(first, 1)
    history.push({ before: stateWith(base), after: stateWith(first) })
    history.push({ before: stateWith(first), after: stateWith(second) })
    history.undo()
    const branch = stroke(first, 4)
    expect(history.push({ before: stateWith(first), after: stateWith(branch) })).toBe(true)
    expect(history.canRedo).toBe(false)
    expect(imagesEqual(history.stateAt(history.position).imageData, branch)).toBe(true)
    history.undo()
    expect(imagesEqual(history.stateAt(history.position).imageData, first)).toBe(true)
  })

  it('merges strokes into one entry with the exact original before pixels', () => {
    const history = createPixelPatchHistory()
    const base = createImage(8, 8)
    const first = stroke(base, 0)
    const second = stroke(first, 3)
    const third = stroke(second, 1)
    history.push({ before: stateWith(base), after: stateWith(first) })
    history.markClean()
    history.push({ before: stateWith(first), after: stateWith(second) })
    expect(history.mergeLast({ before: stateWith(second), after: stateWith(third) })).toBe(true)
    expect(history.undoSize).toBe(2)
    expect(imagesEqual(history.stateAt(2).imageData, third)).toBe(true)
    expect(imagesEqual(history.undo()!.before.imageData, first)).toBe(true)
    expect(imagesEqual(history.redo()!.after.imageData, third)).toBe(true)
  })

  it('materializes peeked states lazily and rejects them once history moves', () => {
    const history = createPixelPatchHistory()
    const base = createImage(4, 4)
    const next = stroke(base, 0)
    history.push({ before: stateWith(base), after: stateWith(next), label: 'Brush' })
    const peeked = history.peekUndo()!
    expect(peeked.label).toBe('Brush')
    expect(imagesEqual(peeked.before.imageData, base)).toBe(true)
    expect(peeked.before).toBe(peeked.before)
    expect(imagesEqual(peeked.after.imageData, next)).toBe(true)
    expect(imagesEqual(history.peekRedo() ? history.peekRedo()!.after.imageData : base, base)).toBe(
      true
    )
    const stale = history.peekUndo()!
    history.undo()
    expect(() => stale.after).toThrow('stale')
    const redo = history.peekRedo()!
    expect(imagesEqual(redo.before.imageData, base)).toBe(true)
    expect(imagesEqual(redo.after.imageData, next)).toBe(true)
  })

  it('materializes undo and redo items lazily and marks them stale after subsequent steps', () => {
    const history = createPixelPatchHistory()
    const base = createImage(6, 6)
    const first = stroke(base, 0)
    const second = stroke(first, 1)
    history.push({
      before: stateWith(base, { contentRevision: 0 }),
      after: stateWith(first, { contentRevision: 1 })
    })
    history.push({
      before: stateWith(first, { contentRevision: 1 }),
      after: stateWith(second, { contentRevision: 2 })
    })

    const undone = history.undo()!
    expect(imagesEqual(undone.before.imageData, first)).toBe(true)
    expect(undone.before).toBe(undone.before)
    expect(imagesEqual(undone.after.imageData, second)).toBe(true)

    const staleUndo = history.undo()!
    const redone = history.redo()!
    expect(() => staleUndo.before).toThrow('stale')
    expect(imagesEqual(redone.after.imageData, first)).toBe(true)
    expect(imagesEqual(redone.before.imageData, base)).toBe(true)
  })

  it('uses hintPatch when revisions match and falls back to full scan on mismatch', () => {
    const history = createPixelPatchHistory()
    const base = createImage(8, 8)
    const first = createImage(8, 8)
    fillRect(first, 5, 6, 2, 2, [20, 40, 60, 255])

    // Matching hint skips full scan and stores the exact patch.
    history.hintPatch(0, 10, { x: 5, y: 6, width: 2, height: 2 })
    expect(
      history.push({
        before: stateWith(base, { contentRevision: 0 }),
        after: stateWith(first, { contentRevision: 10 })
      })
    ).toBe(true)
    expect(imagesEqual(history.undo()!.before.imageData, base)).toBe(true)
    expect(imagesEqual(history.redo()!.after.imageData, first)).toBe(true)

    // Null hint for hidden-layer revision bump records metadata step with no pixel scan.
    history.hintPatch(10, 11, null)
    expect(
      history.push({
        before: stateWith(first, { contentRevision: 10 }),
        after: stateWith(first, { contentRevision: 11 })
      })
    ).toBe(true)
    expect(history.undoSize).toBe(2)

    // Mismatched fromRevision ignores the stale hint and falls back to full diff.
    const second = createImage(8, 8)
    second.data.set(first.data)
    fillRect(second, 1, 1, 1, 1, [99, 88, 77, 255])
    history.hintPatch(999, 12, { x: 7, y: 7, width: 1, height: 1 })
    expect(
      history.push({
        before: stateWith(first, { contentRevision: 11 }),
        after: stateWith(second, { contentRevision: 12 })
      })
    ).toBe(true)
    expect(imagesEqual(history.undo()!.before.imageData, first)).toBe(true)
    expect(imagesEqual(history.redo()!.after.imageData, second)).toBe(true)
  })
})

describe('sprite history eviction', () => {
  const state = (contentRevision: number) => stateWith(createImage(1, 1), { contentRevision })
  it('discards a folded transition across the oldest available layer state', () => {
    const history = new PixelPatchHistory({ limit: 2 })
    for (let i = 0; i < 3; i++) history.push({ before: state(i), after: state(i + 1) })
    expect(history.undoSize).toBe(2)
    history.discardBefore(1)
    expect(history.undoSize).toBe(1)
    expect(history.peekUndo()?.before.contentRevision).toBe(2)
    history.undo()
    expect(history.canUndo).toBe(false)
    expect(history.dirty).toBe(true)
  })

  it('honors eviction before queued resource commits reach the history', () => {
    const history = new PixelPatchHistory()
    history.discardBefore(2)
    for (let i = 0; i < 3; i++) history.push({ before: state(i), after: state(i + 1) })
    expect(history.undoSize).toBe(1)
    expect(history.peekUndo()?.before.contentRevision).toBe(2)
    history.undo()
    expect(history.canUndo).toBe(false)
    expect(history.dirty).toBe(true)
  })
})

it('packs linked frame rectangles without retaining the gap, including after a history fold', () => {
  const history = createPixelPatchHistory({ byteBudget: 64 })
  const start = stateWith(createImage(8, 1024))
  const edit = (before: TextureResourceState, n: number) => {
    const after = new StudioDelta(
      before,
      [0, 1023].map(y => ({
        rect: { x: 2, y, width: 1, height: 1 },
        pixels: Uint32Array.of(n)
      })),
      n
    )
    expect(history.push({ before, after })).toBe(true)
    return after
  }
  const first = edit(start, 1)
  const second = edit(first, 2)
  const third = edit(second, 3)
  expect(history.undoSize).toBe(3)
  expect(third.previous).toBe(second)
  const check = (image: ImageData, n: number) => {
    expect(image.data[8]).toBe(n)
    expect(image.data[8 + 1023 * 32]).toBe(n)
    expect(image.data[8 + 512 * 32]).toBe(0)
  }
  check(history.stateAt(1).imageData, 1)
  check(history.peekUndo()!.before.imageData, 2)
  history.undo()
  check(third.readPixels(), 3)
  check(history.peekRedo()!.after.imageData, 3)
  history.redo()
  const fourth = edit(third, 4)
  const fifth = edit(fourth, 5)
  edit(fifth, 6)
  expect(history.undoSize).toBe(4)
  check(history.stateAt(1).imageData, 3)
  check(history.stateAt(history.undoSize).imageData, 6)
  check(history.stateAt(0).imageData, 0)
})
