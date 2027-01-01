// @vitest-environment jsdom
import { createSignal } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { useNativeMenu } from './nativeMenu'
import type { IdeMenuGroup } from '../actions/actions'

const send = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@salplabs/ide-runtime/desktop', () => ({ updateNativeMenu: send }))
vi.mock('../actions/keyboard', () => ({ isMacPlatform: () => true }))

it('keeps equal menu publications off native IPC and sends only real availability changes', async () => {
  const scope = createLifetime()
  const state = scope.run(() => {
    const [revision, setRevision] = createSignal(0),
      [dirty, setDirty] = createSignal(false)
    const groups: IdeMenuGroup[] = [
      {
        id: 'File',
        entries: [
          {
            type: 'action',
            action: { id: 'file.save', title: 'Save', disabled: () => !dirty() }
          }
        ]
      }
    ]
    useNativeMenu({
      shell: {
        actionContext: () => ({
          hasProject: true,
          dirtyCount: dirty() ? 1 : 0,
          actionRevision: revision()
        }),
        ideActions: {
          registry: {
            menuGroups: () => groups
          }
        }
      },
      library: { workspace: { runtimeKind: () => 'tauri' } }
    })
    return { revision, setRevision, setDirty }
  })
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    for (let tick = 1; tick <= 8; tick++) {
      state.setRevision(tick)
      await whenSettled()
    }
    expect(send).toHaveBeenCalledTimes(1)
    state.setDirty(true)
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    expect(send.mock.calls.at(-1)).toEqual([
      [
        {
          label: 'File',
          entries: [
            {
              type: 'action',
              id: 'file.save',
              title: 'Save',
              accelerator: undefined,
              checked: undefined,
              icon: undefined,
              enabled: true
            }
          ]
        }
      ]
    ])
    for (let tick = 9; tick <= 16; tick++) {
      state.setRevision(tick)
      await whenSettled()
    }
    expect(send).toHaveBeenCalledTimes(2)
  } finally {
    scope.dispose()
  }
  state.setDirty(false)
  await whenSettled()
  expect(send).toHaveBeenCalledTimes(2)
})

it('resolves the latest menu only after paint and cancels pending frames on disposal', async () => {
  const frames = new Map<number, FrameRequestCallback>()
  let id = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => frames.delete(handle))
  vi.stubGlobal('requestIdleCallback', requestAnimationFrame)
  vi.stubGlobal('cancelIdleCallback', cancelAnimationFrame)
  const tick = () => {
    const callbacks = [...frames.values()]
    frames.clear()
    for (const callback of callbacks) callback(0)
  }
  const groups = vi.fn((..._: unknown[]) => [])
  const mount = () => {
    const scope = createLifetime()
    const [, setDirty] = scope.run(() => {
      const count = createSignal(0)
      useNativeMenu({
        shell: {
          actionContext: () => ({ hasProject: true, dirtyCount: count[0]() }),
          ideActions: { registry: { menuGroups: groups } }
        },
        library: { workspace: { runtimeKind: () => 'tauri' } }
      })
      return count
    })
    return { scope, setDirty }
  }
  const first = mount()
  const second = mount()
  try {
    await whenSettled()
    expect(frames.size).toBe(2)
    tick()
    first.scope.dispose()
    expect(frames.size).toBe(1)
    second.setDirty(2)
    await whenSettled()
    expect(groups).not.toHaveBeenCalled()
    tick()
    await whenSettled()
    expect(groups.mock.calls).toEqual([[{ hasProject: true, dirtyCount: 2 }]])
  } finally {
    second.scope.dispose()
    vi.unstubAllGlobals()
  }
})

it.each(['finishes', 'hangs'])('holds the menu back until the restore %s', async outcome => {
  vi.useFakeTimers()
  const [phase, setPhase] = createSignal<'opening' | 'idle'>('opening')
  const groups = vi.fn(() => [])
  const scope = createLifetime()
  scope.run(() =>
    useNativeMenu({
      shell: {
        actionContext: () => ({ hasProject: true, dirtyCount: 0 }),
        ideActions: { registry: { menuGroups: groups } },
        restorePhase: phase
      },
      library: { workspace: { runtimeKind: () => 'tauri' } }
    })
  )
  try {
    await vi.advanceTimersByTimeAsync(1500)
    expect(groups).not.toHaveBeenCalled()
    if (outcome === 'finishes') setPhase('idle')
    await vi.advanceTimersByTimeAsync(outcome === 'finishes' ? 300 : 1000)
    expect(groups).toHaveBeenCalled()
  } finally {
    scope.dispose()
    vi.useRealTimers()
  }
})
