import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { displayKeybindParts, setKeybindOverride } from '~/utils/actions'
import { DEBUG_KEYBINDS, debuggerShortcuts, scriptDebuggerActions } from './debuggerActions'
import type { ScriptDebugger } from './scriptDebugger'

beforeEach(() => {
  vi.stubGlobal('window', new EventTarget())
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key)
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('debugger shortcuts', () => {
  it('shows the keys the user set', () => {
    expect(debuggerShortcuts().stop).toEqual(displayKeybindParts(DEBUG_KEYBINDS.stop))
    setKeybindOverride('debug.stop', [{ key: 'n', alt: true }])
    setKeybindOverride('work.debugScripts', [])
    expect(debuggerShortcuts().stop).toEqual(displayKeybindParts({ key: 'n', alt: true }))
    expect(debuggerShortcuts().start).toEqual([])
  })
})

it('reloads scripts over the Minecraft connection unless a debugger is attached', () => {
  let debugging = false
  let connected = false
  const session = {
    available: () => true,
    connected: () => debugging,
    reloadScripts: vi.fn(async () => {})
  }
  const minecraft = { connected: () => connected, reloadScripts: vi.fn() }
  const reload = scriptDebuggerActions(
    session as unknown as ScriptDebugger,
    () => {},
    minecraft
  ).find(action => action.id === 'debug.reload')!
  const context = {} as Parameters<NonNullable<typeof reload.when>>[0]
  expect(reload.when!(context)).toBe(false)
  connected = true
  expect(reload.when!(context)).toBe(true)
  void reload.run!(context)
  expect(minecraft.reloadScripts).toHaveBeenCalledOnce()
  expect(session.reloadScripts).not.toHaveBeenCalled()
  debugging = true
  void reload.run!(context)
  expect(session.reloadScripts).toHaveBeenCalledOnce()
  expect(minecraft.reloadScripts).toHaveBeenCalledOnce()
})
