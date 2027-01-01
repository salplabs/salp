// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { whenSettled } from '~/shared/settled'
import { CHORD_TIMEOUT_MS, createKeybindChords } from './keybindChords'
import type { ActionKeybind, KeybindTarget } from './actions'
import {
  compactKeybind,
  displayKeybindParts,
  eventMatchesKeybind,
  hasKeybindOverride,
  keybindsConflict,
  recordKeybind,
  resolveKeybinds,
  sameKeybind,
  setKeybindOverride
} from './keybinds'

const modK = { key: 'k', primary: true }
const chordS: ActionKeybind = { ...modK, second: { key: 's' } }

let stop: (() => void) | undefined
beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  stop?.()
  vi.useRealTimers()
  document.body.replaceChildren()
})

function setup(targets: KeybindTarget[]) {
  const surface = document.createElement('div')
  surface.tabIndex = 0
  document.body.append(surface)
  /** Keys the focused surface and the window's own shortcuts still see. */
  const seen: KeyboardEvent[] = []
  surface.addEventListener('keydown', event => seen.push(event))
  const chords = createKeybindChords(() => targets)
  stop = chords.listen()
  const press = (key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
    surface.dispatchEvent(event)
    return event
  }
  return { surface, seen, chords, press }
}
const target = (keybind: ActionKeybind, customized = false) => {
  const run = vi.fn()
  return { keybinds: [keybind], customized, run }
}

describe('keybind chords', () => {
  it('runs on the second stroke and keeps both strokes from the focused surface', async () => {
    const save = target(chordS)
    const { seen, chords, press } = setup([save])
    expect(press('k', { ctrlKey: true }).defaultPrevented).toBe(true)
    await whenSettled()
    expect(chords.pending()).toMatchObject(modK)
    expect(save.run).not.toHaveBeenCalled()
    expect(press('s').defaultPrevented).toBe(true)
    await whenSettled()
    expect(save.run).toHaveBeenCalledOnce()
    expect(chords.pending()).toBeNull()
    expect(seen).toEqual([])
    expect(press('s').defaultPrevented).toBe(false)
    expect(save.run).toHaveBeenCalledOnce()
  })

  it('waits through modifiers and a held first stroke', () => {
    const upper = target({ ...modK, second: { key: 's', primary: true, shift: true } })
    const { press } = setup([upper])
    press('k', { ctrlKey: true })
    press('k', { ctrlKey: true, repeat: true })
    press('Control', { ctrlKey: true })
    press('Shift', { ctrlKey: true, shiftKey: true })
    press('S', { ctrlKey: true, shiftKey: true })
    expect(upper.run).toHaveBeenCalledOnce()
  })

  it.each(['Escape', 'x'])('cancels on %s without running or typing it', key => {
    const save = target(chordS)
    const { seen, press } = setup([save])
    press('k', { ctrlKey: true })
    expect(press(key).defaultPrevented).toBe(true)
    press('s')
    expect(save.run).not.toHaveBeenCalled()
    expect(seen.map(event => event.key)).toEqual(['s'])
  })

  it.each([
    ['runs a chord', 's', 1],
    ['cancels one', 'x', 0]
  ])('never types the key that %s while it is held', (_name, key, runs) => {
    const save = target(chordS)
    const { seen, press } = setup([save])
    press('k', { ctrlKey: true })
    press(key)
    expect(press(key, { repeat: true }).defaultPrevented).toBe(true)
    expect(save.run).toHaveBeenCalledTimes(runs)
    expect(seen).toEqual([])
    press('a')
    press('a', { repeat: true })
    expect(seen.map(event => event.key)).toEqual(['a', 'a'])
  })

  it('does not run a single-stroke shortcut that matches only the second stroke', () => {
    const save = target({ key: 's', primary: true })
    const { press } = setup([save, target(chordS)])
    press('k', { ctrlKey: true })
    press('s', { ctrlKey: true })
    expect(save.run).not.toHaveBeenCalled()
  })

  it('cancels after the timeout, on a click and when focus moves', () => {
    const save = target(chordS)
    const { surface, press } = setup([save])
    for (const interrupt of [
      () => vi.advanceTimersByTime(CHORD_TIMEOUT_MS),
      () => surface.dispatchEvent(new Event('pointerdown', { bubbles: true })),
      () => surface.focus(),
      () => window.dispatchEvent(new Event('blur'))
    ]) {
      press('k', { ctrlKey: true })
      interrupt()
      expect(press('s').defaultPrevented).toBe(false)
    }
    expect(save.run).not.toHaveBeenCalled()
  })

  it.each([
    ['equal defaults', false, false, false],
    ['a customized single stroke', false, true, false],
    ['a customized chord', true, false, true]
  ])('with %s on the same first stroke, starts a chord: %3$s', (_name, chord, single, starts) => {
    const { press } = setup([target(chordS, chord), target(modK, single)])
    expect(press('k', { ctrlKey: true }).defaultPrevented).toBe(starts)
  })

  it('hands the completing event to a surface that runs its own commands', () => {
    const fold: ActionKeybind = { ...modK, second: { key: '0', primary: true } }
    const { seen, press } = setup([{ keybinds: [fold], customized: false }])
    press('k', { ctrlKey: true })
    press('0', { ctrlKey: true })
    expect(seen).toHaveLength(1)
    expect(eventMatchesKeybind(seen[0]!, fold)).toBe(true)
    expect(eventMatchesKeybind(seen[0]!, { key: '0', primary: true })).toBe(false)
  })
})

describe('chord shortcuts', () => {
  it('stores, formats and compares chords', () => {
    const chord = { key: 'k', primary: true, second: { key: 's' } }
    const first = { key: 'k', primary: true }
    const action = { id: 'chord-test' }
    setKeybindOverride(action.id, [chord, first, chord])
    expect(resolveKeybinds(action)).toEqual([chord, first])
    setKeybindOverride(action.id, null)
    expect(displayKeybindParts(chord, true)).toEqual(['⌘', 'K', 'then', 'S'])
    expect(compactKeybind(chord, true)).toBe('⌘K S')
    expect(compactKeybind(chord, false)).toBe('Ctrl+K S')
    expect(sameKeybind(chord, first)).toBe(false)
    expect(keybindsConflict(chord, first)).toBe(true)
    expect(keybindsConflict(first, chord)).toBe(true)
    expect(keybindsConflict(chord, { ...first, second: { key: 'x' } })).toBe(false)
    expect(keybindsConflict(chord, { key: 's' })).toBe(false)
  })

  it('ignores stored chords with an unreadable second stroke', () => {
    localStorage.setItem('salp-ide-keybind:chord-test', '[{"key":"k","second":{"shift":true}}]')
    expect(hasKeybindOverride('chord-test')).toBe(false)
    localStorage.removeItem('salp-ide-keybind:chord-test')
  })

  it('records a second stroke and keeps the first savable meanwhile', () => {
    const key = (type: string, init: KeyboardEventInit) => new KeyboardEvent(type, init)
    const one = recordKeybind(key('keydown', { key: 'k', metaKey: true }), undefined, true)
    expect(one).toMatchObject({ complete: true, keys: ['⌘', 'K'] })
    const held = recordKeybind(key('keydown', { key: 'Shift', shiftKey: true }), one.bind, true)
    expect(held).toEqual({ complete: false, keys: ['⌘', 'K', 'then', '⇧'], bind: one.bind })
    expect(recordKeybind(key('keyup', { key: 'Shift' }), one.bind, true)).toEqual(one)
    const two = recordKeybind(key('keydown', { key: 's' }), one.bind, true)
    expect(two).toMatchObject({
      complete: true,
      keys: ['⌘', 'K', 'then', 'S'],
      bind: { key: 'k', primary: true, second: { key: 's' } }
    })
  })
})
