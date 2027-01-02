// @vitest-environment jsdom
import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { describe, expect, it, vi } from 'vite-plus/test'
import {
  createLocationHistory,
  locationMouseNavigation,
  type DocumentLocation
} from './locationHistory'
const location = (path: string, line = 1, column = 1) => ({ path, line, column })

describe('explicit location history', () => {
  it('deduplicates equivalent locations and truncates forward navigation after a new jump', async () => {
    const open = vi.fn(async () => true)
    const history = createLocationHistory({ scope: () => 'project', open })
    history.record(null, location('./a.txt', 2, 3))
    history.record(location('a.txt', 2, 3), location('b.txt', 4, 5))
    expect(await history.go(-1)).toBe(true)
    expect(open).toHaveBeenLastCalledWith(location('a.txt', 2, 3), expect.any(Function))
    expect(history.canGo(-1)).toBe(false)
    history.record(location('a.txt', 2, 3), location('c.txt'))
    expect(history.canGo(1)).toBe(false)
    expect(await history.go(-1)).toBe(true)
    expect(await history.go(1)).toBe(true)
    expect(open).toHaveBeenLastCalledWith(location('c.txt'), expect.any(Function))
  })
  it('bounds entries, removes an unavailable target and resets at project replacement', async () => {
    let scope = 'one'
    const open = vi.fn(async () => true)
    const history = createLocationHistory({ scope: () => scope, open }, 3)
    for (let index = 0; index < 6; index++) history.record(null, location(`${index}.txt`))
    open.mockResolvedValueOnce(false)
    expect(await history.go(-1)).toBe(false)
    expect(await history.go(-1)).toBe(true)
    expect(open).toHaveBeenLastCalledWith(location('3.txt'), expect.any(Function))
    expect(history.canGo(-1)).toBe(false)
    scope = 'two'
    expect(history.canGo(1)).toBe(false)
  })
  it('goes back to a file under its new name', async () => {
    const open = vi.fn(async () => true)
    const history = createLocationHistory({ scope: () => 'project', open })
    history.record(location('BP/old/a.json', 2), location('BP/older.json'))
    history.move(new WorkspaceMove('BP/old', 'BP/new'))
    expect(await history.go(-1)).toBe(true)
    expect(open).toHaveBeenLastCalledWith(location('BP/new/a.json', 2), expect.any(Function))
    expect(await history.go(1)).toBe(true)
    expect(open).toHaveBeenLastCalledWith(location('BP/older.json'), expect.any(Function))
  })
  it('captures the current cursor before traversing in either direction', async () => {
    let current = location('b', 7, 4)
    const open = vi.fn(async (target: DocumentLocation) => {
      current = target
      return true
    })
    const history = createLocationHistory({ scope: () => 'project', current: () => current, open })
    history.record(location('a', 2), location('b'))
    expect(await history.go(-1)).toBe(true)
    current = location('a', 5, 2)
    expect(await history.go(1)).toBe(true)
    expect(open).toHaveBeenLastCalledWith(location('b', 7, 4), expect.any(Function))
    expect(await history.go(-1)).toBe(true)
    expect(open).toHaveBeenLastCalledWith(location('a', 5, 2), expect.any(Function))
  })
  it('rejects late navigation after a replacement, newer jump or disposal', async () => {
    let finish!: (value: boolean) => void
    let scope = 'one'
    const open = vi.fn<(location: DocumentLocation, current: () => boolean) => Promise<boolean>>(
      () =>
        new Promise<boolean>(resolve => {
          finish = resolve
        })
    )
    const history = createLocationHistory({ scope: () => scope, open })
    history.record(location('a'), location('b'))
    const pending = history.go(-1)
    const current = open.mock.calls[0]![1] as () => boolean
    scope = 'two'
    expect(current()).toBe(false)
    finish(true)
    expect(await pending).toBe(false)
    expect(history.canGo(-1)).toBe(false)
    history.record(location('x'), location('y'))
    const second = history.go(-1)
    history.record(location('y'), location('z'))
    finish(true)
    expect(await second).toBe(false)
    history.dispose()
    expect(history.canGo(-1)).toBe(false)
  })
  it('consumes auxiliary buttons only for available in-workbench navigation', () => {
    const go = vi.fn(async () => true)
    const history = { canGo: vi.fn(() => false), go }
    let eligible = true
    const handle = locationMouseNavigation(history, () => eligible)
    const down = () => new MouseEvent('mousedown', { button: 3, cancelable: true })
    const absent = down()
    handle(absent)
    expect(absent.defaultPrevented).toBe(false)
    history.canGo.mockReturnValue(true)
    eligible = false
    const outside = down()
    handle(outside)
    expect(outside.defaultPrevented).toBe(false)
    eligible = true
    const accepted = down()
    handle(accepted)
    expect(accepted.defaultPrevented).toBe(true)
    expect(go).toHaveBeenCalledExactlyOnceWith(-1)
    const auxiliary = new MouseEvent('auxclick', { button: 3, cancelable: true })
    handle(auxiliary)
    expect(auxiliary.defaultPrevented).toBe(true)
    expect(go).toHaveBeenCalledOnce()
  })
})
