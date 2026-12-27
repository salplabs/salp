import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEffect, createMemo, createRoot, flush, For, type Store } from 'solid-js'
import { render } from '@solidjs/web'
import { createWorkbenchHost, type WorkbenchShellSnapshot } from '../runtime/host'
import { useShellState } from './useShellState'

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.replaceChildren()
})

function source(initial = createWorkbenchHost().getSnapshot()) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    publish(next: WorkbenchShellSnapshot) {
      snapshot = next
      for (const listener of listeners) listener()
    },
    listeners
  }
}

function nav(id: string, label = id) {
  return { id, label, disabled: false, active: false, kbds: [] }
}

describe('useShellState', () => {
  it('updates observed leaves without invalidating unrelated consumers or replacing records', () => {
    const host = source()
    let state!: Store<WorkbenchShellSnapshot>
    const navigation = vi.fn()
    const progress = vi.fn()
    createRoot(dispose => {
      disposers.push(dispose)
      state = useShellState(host)
      createEffect(() => state.navigation.activePane, navigation)
      createEffect(() => state.build.elapsedMs, progress)
    })
    flush()
    const originalNavigation = state.navigation
    const originalBuild = state.build
    navigation.mockClear()
    progress.mockClear()
    host.publish({ ...host.getSnapshot(), build: { ...host.getSnapshot().build, elapsedMs: 123 } })
    flush()
    expect(state.navigation).toBe(originalNavigation)
    expect(state.build).toBe(originalBuild)
    expect(navigation).not.toHaveBeenCalled()
    expect(progress).toHaveBeenCalledTimes(1)
    expect(state.build.elapsedMs).toBe(123)
  })

  it('propagates stable store arrays through memo and keyed For on insert, delete and reorder', () => {
    const initial = createWorkbenchHost().getSnapshot()
    const host = source({
      ...initial,
      navigation: { ...initial.navigation, primary: [nav('a'), nav('b')] }
    })
    let state!: Store<WorkbenchShellSnapshot>
    const root = document.createElement('div')
    document.body.append(root)
    disposers.push(
      render(() => {
        state = useShellState(host)
        const rows = createMemo(() => state.navigation.primary)
        return (
          <For each={rows()} keyed={item => item.id}>
            {item => <button data-key={item().id}>{item().label}</button>}
          </For>
        )
      }, root)
    )
    flush()
    const originalArray = state.navigation.primary
    const originalA = state.navigation.primary[0]
    const originalB = state.navigation.primary[1]
    const buttonA = root.querySelector<HTMLButtonElement>('[data-key="a"]')!
    const buttonB = root.querySelector<HTMLButtonElement>('[data-key="b"]')!
    buttonB.focus()
    host.publish({
      ...host.getSnapshot(),
      navigation: { ...host.getSnapshot().navigation, primary: [nav('a'), nav('b', 'Bee')] }
    })
    flush()
    expect(document.activeElement).toBe(buttonB)
    host.publish({
      ...host.getSnapshot(),
      navigation: {
        ...host.getSnapshot().navigation,
        primary: [nav('b', 'Bee'), nav('c'), nav('a', 'Ay')]
      }
    })
    flush()
    expect(state.navigation.primary).toBe(originalArray)
    expect(state.navigation.primary[0]).toBe(originalB)
    expect(state.navigation.primary[2]).toBe(originalA)
    expect([...root.querySelectorAll('button')].map(button => button.textContent)).toEqual([
      'Bee',
      'c',
      'Ay'
    ])
    expect(root.querySelector('[data-key="b"]')).toBe(buttonB)
    expect(root.querySelector('[data-key="a"]')).toBe(buttonA)
    host.publish({
      ...host.getSnapshot(),
      navigation: { ...host.getSnapshot().navigation, primary: [nav('a', 'Final')] }
    })
    flush()
    expect(root.children).toHaveLength(1)
    expect(root.firstElementChild).toBe(buttonA)
    expect(buttonA.textContent).toBe('Final')
  })

  it('reconciles nested menu groups and removes stale optional fields and map keys', () => {
    const initial = createWorkbenchHost().getSnapshot()
    const host = source({
      ...initial,
      menus: [
        {
          id: 'file',
          label: 'File',
          items: [
            [
              {
                id: 'open',
                label: 'Open',
                disabled: false,
                checked: true,
                kbds: [],
                children: [[{ id: 'recent', label: 'Recent', disabled: false, kbds: [] }]]
              }
            ]
          ]
        }
      ],
      commandBar: {
        ...initial.commandBar,
        fileIcons: { a: { icon: 'files' }, b: { icon: 'folder' } }
      }
    })
    let state!: Store<WorkbenchShellSnapshot>
    createRoot(dispose => {
      disposers.push(dispose)
      state = useShellState(host)
      createEffect(
        () => state.menus[0]!.items[0]![0]!.children![0]![0]!.label,
        () => {}
      )
    })
    flush()
    const open = state.menus[0]!.items[0]![0]!
    const recent = open.children![0]![0]!
    host.publish({
      ...host.getSnapshot(),
      menus: [
        {
          id: 'file',
          label: 'Files',
          items: [
            [
              {
                id: 'open',
                label: 'Open file',
                disabled: false,
                kbds: [],
                children: [[{ id: 'recent', label: 'Latest', disabled: false, kbds: [] }]]
              }
            ]
          ]
        }
      ],
      commandBar: { ...host.getSnapshot().commandBar, fileIcons: { a: { icon: 'file' } } }
    })
    flush()
    expect(state.menus[0]!.items[0]![0] === open).toBe(true)
    expect(open.children![0]![0] === recent).toBe(true)
    expect(recent.label).toBe('Latest')
    expect(open.checked).toBeUndefined()
    expect('checked' in open).toBe(false)
    expect(Object.keys(state.commandBar.fileIcons)).toEqual(['a'])
  })

  it('pulls a change made during subscription and stops all callbacks with its owner', () => {
    const host = source()
    const subscribe = host.subscribe
    let lateCallback!: () => void
    host.subscribe = listener => {
      lateCallback = listener
      host.publish({ ...host.getSnapshot(), dirtyCount: 9 })
      return subscribe(listener)
    }
    let state!: Store<WorkbenchShellSnapshot>
    let dispose!: () => void
    createRoot(cleanup => {
      dispose = cleanup
      state = useShellState(host)
    })
    flush()
    expect(state.dirtyCount).toBe(9)
    expect(host.listeners.size).toBe(1)
    dispose()
    expect(host.listeners.size).toBe(0)
    host.publish({ ...host.getSnapshot(), dirtyCount: 10 })
    lateCallback()
    flush()
    expect(state.dirtyCount).toBe(9)
  })

  it('treats incoming snapshot records as immutable session data', () => {
    const initial = createWorkbenchHost().getSnapshot()
    Object.freeze(initial.build)
    Object.freeze(initial.navigation.primary)
    Object.freeze(initial.navigation)
    Object.freeze(initial)
    const host = source(initial)
    let state!: Store<WorkbenchShellSnapshot>
    createRoot(dispose => {
      disposers.push(dispose)
      state = useShellState(host)
      createEffect(
        () => state.build.elapsedMs,
        () => {}
      )
    })
    flush()
    const nextBuild = Object.freeze({ ...initial.build, elapsedMs: 300 })
    host.publish(Object.freeze({ ...initial, build: nextBuild }))
    flush()
    expect(initial.build.elapsedMs).toBe(0)
    expect(state.build.elapsedMs).toBe(300)
  })

  it('deletes top-level optional keys removed from a subsequent snapshot', () => {
    const initial = {
      ...createWorkbenchHost().getSnapshot(),
      transientBanner: 'active'
    } as WorkbenchShellSnapshot & { transientBanner?: string }
    const host = source(initial)
    let state!: Store<WorkbenchShellSnapshot & { transientBanner?: string }>
    createRoot(dispose => {
      disposers.push(dispose)
      state = useShellState(host) as Store<WorkbenchShellSnapshot & { transientBanner?: string }>
    })
    flush()
    expect(state.transientBanner).toBe('active')
    const { transientBanner: _, ...withoutBanner } = initial
    host.publish(withoutBanner)
    flush()
    expect('transientBanner' in state).toBe(false)
    expect(state.transientBanner).toBeUndefined()
  })
})
