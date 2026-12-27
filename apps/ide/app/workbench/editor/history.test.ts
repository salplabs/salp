import { describe, expect, it } from 'vitest'
import { createSignal, createEffect } from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import { whenSettled as settledTick } from '~/runtime/settled'
import {
  createHistoryController,
  CompactStringHistory,
  History,
  type HistoryTransition
} from './history'

describe('HistoryController', () => {
  it('delegates undo and redo and reports current availability', () => {
    let undoAvailable = true
    let redoAvailable = false
    let undoCount = 0
    let redoCount = 0
    const history = createHistoryController({
      canUndo: () => undoAvailable,
      canRedo: () => redoAvailable,
      undo: () => {
        undoCount++
      },
      redo: () => {
        redoCount++
      }
    })

    expect(history.canUndo).toBe(true)
    expect(history.canRedo).toBe(false)
    history.undo()
    history.redo()
    expect(undoCount).toBe(1)
    expect(redoCount).toBe(1)
    undoAvailable = false
    redoAvailable = true
    expect(history.canUndo).toBe(false)
    expect(history.canRedo).toBe(true)
  })
})

describe('History', () => {
  it('moves reversible transitions between undo and redo', () => {
    const history = new History<string>({ limit: 4 })
    history.push({ before: 'a', after: 'b' })
    history.push({ before: 'b', after: 'c' })

    const undone = history.undo()
    expect(undone).toMatchObject({ before: 'b', after: 'c', direction: 'redo' })
    expect(history.canUndo).toBe(true)
    expect(history.canRedo).toBe(true)

    const redone = history.redo()
    expect(redone).toMatchObject({ before: 'b', after: 'c', direction: 'undo' })
  })

  it('invalidates redo after a new branch', () => {
    const history = new History<string>()
    history.push({ before: 'a', after: 'b' })
    history.push({ before: 'b', after: 'c' })
    history.undo()
    history.push({ before: 'b', after: 'd' })
    expect(history.canRedo).toBe(false)
    expect(history.peekUndo()?.after).toBe('d')
  })

  it('ignores no-op transitions without changing the cursor or redo branch', () => {
    const history = new History<string>()
    history.push({ before: 'a', after: 'b' })
    history.push({ before: 'b', after: 'c' })
    history.undo()

    expect(history.push({ before: 'b', after: 'b' })).toBe(false)
    expect(history.position).toBe(1)
    expect(history.canRedo).toBe(true)
  })

  it('merges adjacent transitions without crossing a clean checkpoint', () => {
    const history = new History<string>()
    history.push({ before: 'a', after: 'ab' })

    expect(history.mergeLast({ before: 'ab', after: 'abc' })).toBe(true)
    expect(history.position).toBe(1)
    expect(history.undo()?.after).toBe('abc')
    expect(history.redo()?.after).toBe('abc')

    history.markClean()
    expect(history.mergeLast({ before: 'abc', after: 'abcd' })).toBe(false)
    expect(history.peekUndo()?.after).toBe('abc')
    history.push({ before: 'abc', after: 'abcd' })
    expect(history.position).toBe(2)
    expect(history.dirty).toBe(true)
  })

  it('keeps the first selection before and the latest selection after a merged group', () => {
    const history = new History<string>()
    history.push({ before: 'a', after: 'ab', selectionBefore: 'first', selectionAfter: 'one' })
    history.mergeLast({
      before: 'ab',
      after: 'abc',
      selectionBefore: 'second',
      selectionAfter: 'two'
    })
    expect(history.undo()).toMatchObject({ selectionBefore: 'first', selectionAfter: 'two' })
    expect(history.redo()).toMatchObject({ selectionBefore: 'first', selectionAfter: 'two' })
  })

  it('keeps history after marking a clean checkpoint', () => {
    const history = new History<string>()
    history.push({ before: 'a', after: 'b' })
    history.markClean()
    expect(history.dirty).toBe(false)
    history.push({ before: 'b', after: 'c' })
    expect(history.dirty).toBe(true)
    history.undo()
    expect(history.dirty).toBe(false)
    expect(history.canRedo).toBe(true)
  })

  it('keeps a new branch dirty after undoing to a clean checkpoint', () => {
    const history = new History<string>()
    history.push({ before: 'a', after: 'b' })
    history.markClean()
    history.undo()
    history.push({ before: 'a', after: 'c' })

    expect(history.dirty).toBe(true)
    expect(history.canRedo).toBe(false)
  })

  it('derives dirty state from the current cursor and saved pointer', () => {
    const history = new History<string>()
    expect(history.position).toBe(0)
    expect(history.dirtyPointer).toBe(0)
    expect(history.dirty).toBe(false)

    history.push({ before: 'a', after: 'b' })
    expect(history.position).toBe(1)
    expect(history.dirtyPointer).toBe(0)
    expect(history.dirty).toBe(true)

    history.markClean()
    expect(history.dirtyPointer).toBe(1)
    expect(history.dirty).toBe(false)

    history.undo()
    expect(history.position).toBe(0)
    expect(history.dirty).toBe(true)
    history.redo()
    expect(history.dirty).toBe(false)
  })

  it('stays dirty when branching discards the saved redo position', () => {
    const history = new History<string>()
    history.push({ before: 'a', after: 'b' })
    history.push({ before: 'b', after: 'c' })
    history.markClean()
    history.undo()
    history.push({ before: 'b', after: 'd' })

    expect(history.dirtyPointer).toBe(-1)
    expect(history.dirty).toBe(true)
  })

  it('stays dirty when the saved position falls out of a bounded history', () => {
    const history = new History<string>({ limit: 2 })
    history.push({ before: 'a', after: 'b' })
    history.markClean()
    history.push({ before: 'b', after: 'c' })
    history.push({ before: 'c', after: 'd' })

    expect(history.dirtyPointer).toBe(0)
    expect(history.dirty).toBe(true)
  })

  it('clones transitions at the history boundary', () => {
    const history = new History<{ value: number }>({
      clone: value => ({ ...value })
    })
    const before = { value: 1 }
    const after = { value: 2 }
    const transition: HistoryTransition<{ value: number }> = { before, after }
    history.push(transition)
    before.value = 9
    after.value = 8
    expect(history.peekUndo()).toMatchObject({ before: { value: 1 }, after: { value: 2 } })
  })

  it('publishes history changes to the native toolbar graph when the cursor moves', async () => {
    const owner = createLifetime()
    const [version, publish] = owner.run(() => createSignal(0))
    const history = new History<string>({
      track: () => {
        version()
      },
      changed: publish
    })
    const seen: boolean[] = []
    owner.run(() =>
      createEffect(
        () => history.canUndo,
        value => {
          seen.push(value)
        }
      )
    )
    await settledTick()

    history.push({ before: 'a', after: 'b' })
    await settledTick()

    history.undo()
    await settledTick()

    expect(seen).toEqual([false, true, false])
    owner.dispose()
  })
})

describe('CompactStringHistory', () => {
  it('stores patches instead of full document copies and still undoes', () => {
    const history = new CompactStringHistory()
    const before = 'hello world'
    const after = 'hello brave world'
    history.push({ before, after })
    expect(history.peekUndo()).toMatchObject({ before, after })
    expect(history.undo()?.before).toBe(before)
    expect(history.peekRedo()?.before).toBe(before)
    expect(history.redo()?.after).toBe(after)
  })

  it('merges adjacent typing patches', () => {
    const history = new CompactStringHistory()
    history.push({ before: 'a', after: 'ab' })
    expect(history.mergeLast({ before: 'ab', after: 'abc' })).toBe(true)
    expect(history.position).toBe(1)
    expect(history.undo()?.before).toBe('a')
    expect(history.peekRedo()?.before).toBe('a')
  })

  it('keeps the first selection before and the latest selection after a merged group', () => {
    const history = new CompactStringHistory()
    history.pushEdit('a', {
      from: 1,
      deleted: '',
      inserted: 'b',
      selectionBefore: 'first',
      selectionAfter: 'one'
    })
    history.mergeLastEdit('ab', {
      from: 2,
      deleted: '',
      inserted: 'c',
      selectionBefore: 'second',
      selectionAfter: 'two'
    })
    expect(history.undo()).toMatchObject({ selectionBefore: 'first', selectionAfter: 'two' })
    expect(history.redo()).toMatchObject({ selectionBefore: 'first', selectionAfter: 'two' })
  })

  it('pushEdit records without re-diffing', () => {
    const history = new CompactStringHistory()
    expect(history.pushEdit('hello', { from: 5, deleted: '', inserted: '!' })).toBe(true)
    expect(history.peekUndo()?.after).toBe('hello!')
  })
})
