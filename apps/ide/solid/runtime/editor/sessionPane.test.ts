import { createContext, createSignal, getContext, onCleanup, setContext } from '@solidjs/signals'
import { OBSERVE } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import { whenSettled } from '~/runtime/settled'
import type { EditorSession } from '~/workbench/editor/editorDefinitions'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import type { PaneContent, SessionPane } from '~/workbench/editor/paneInput'
import { showSession } from './sessionPane.fixture'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})
const sessionOf = (id: string, kind = 'probe') =>
  ({
    tab: { id, kind, path: `${id}.json` },
    resources: [],
    viewState: {}
  }) as unknown as EditorSession
const layout = () => ({}) as NonNullable<EditorSession['panels']>

/** Shows a session with an editor that does nothing, and returns the panes that it got. */
function open(
  session: EditorSession | null = sessionOf('one'),
  content: (pane: SessionPane) => PaneContent = () => ({ open: () => ({}) }),
  options?: Parameters<typeof showSession>[2]
) {
  const panes: SessionPane[] = []
  const createPane = (pane: SessionPane) => {
    panes.push(pane)
    return content(pane)
  }
  const shown = showSession({ createPane }, session, options)
  cleanups.push(shown.dispose)
  return { ...shown, panes }
}

it('keeps the editor that connected last when an earlier one disconnects', async () => {
  const session = sessionOf('one')
  const shown = open(session)
  const [pane] = shown.panes
  const handle: EditorPaneHandle = { persistTransientState: vi.fn() }
  const panels = layout()
  const old = pane!.connect(handle, panels)
  const replacement = pane!.connect(handle, panels)
  old()
  expect(session.panels).toBe(panels)
  await whenSettled()
  expect(shown.handle()).toBe(handle)
  expect(handle.persistTransientState).not.toHaveBeenCalled()
  replacement()
  expect(session.panels).toBeUndefined()
  await whenSettled()
  expect(shown.handle()).toBeNull()
  // Its component can leave while the tab stays, and come back.
  expect(handle.persistTransientState).toHaveBeenCalledOnce()
  // One without panels takes those of the last one away.
  const release = pane!.connect({}, layout())
  const last: EditorPaneHandle = {}
  pane!.connect(last)
  expect(session.panels).toBeUndefined()
  release()
  await whenSettled()
  expect(shown.handle()).toBe(last)
})

it('saves the state of an editor when its tab leaves, and takes nothing from it afterwards', async () => {
  const session = sessionOf('one')
  const state: Record<string, unknown> = {}
  session.updateViewState = edit => edit(state)
  const shown = open(session)
  const [pane] = shown.panes
  const write = (value: string) => pane!.updateViewState(draft => void (draft.value = value))
  const persistTransientState = vi.fn(() => write(`${pane!.context().tab.path} saved`))
  const panels = layout()
  const release = pane!.connect({ persistTransientState }, panels)
  shown.select(sessionOf('two'))
  await whenSettled()
  expect(persistTransientState).toHaveBeenCalledOnce()
  expect(state.value).toBe('one.json saved')
  expect(session.panels).toBeUndefined()
  write('late')
  pane!.connect({})
  expect(state.value).toBe('one.json saved')
  expect(pane!.isCurrentNow()).toBe(false)
  expect(shown.handle()).toBeNull()
  // The same session shows again. What the closed editor still does must not reach the new one.
  shown.select(session)
  await whenSettled()
  const handle: EditorPaneHandle = {}
  shown.panes[2]!.connect(handle, panels)
  release()
  await whenSettled()
  expect(shown.handle()).toBe(handle)
  expect(session.panels).toBe(panels)
})

it('follows nothing anymore once it is closed, even if the editor fails to close', async () => {
  const [value, setValue] = createSignal(0)
  const services = vi.fn(() => ({ fontSize: value() }))
  let isClosing = false
  const shown = open(
    sessionOf('one'),
    () => ({
      open() {
        onCleanup(() => {
          if (isClosing) throw new Error('cleanup failed')
        })
        return {}
      }
    }),
    { services }
  )
  await whenSettled()
  setValue(1)
  await whenSettled()
  const [pane] = shown.panes
  expect(pane!.context().fontSize).toBe(1)
  const reads = services.mock.calls.length
  isClosing = true
  expect(shown.dispose).toThrow('cleanup failed')
  cleanups.length = 0
  expect(pane!.isCurrentNow()).toBe(false)
  setValue(2)
  await whenSettled()
  expect(services).toHaveBeenCalledTimes(reads)
})

it('creates what an editor needs for each tab, among what the workbench lends it', async () => {
  const capture = OBSERVE!.diagnostics.capture()
  cleanups.push(() => capture.stop())
  const service = createContext<string>()
  const events: string[] = []
  const shown = open(
    sessionOf('one'),
    ({ session }) => {
      expect(getContext(service)).toBe('workbench')
      return {
        open() {
          events.push(`open ${session.tab.id}`)
          onCleanup(() => void events.push(`close ${session.tab.id}`))
          return { id: session.tab.id }
        }
      }
    },
    { provide: () => setContext(service, 'workbench') }
  )
  await whenSettled()
  expect(shown.model()).toEqual({ id: 'one' })
  shown.select(sessionOf('two', 'other'))
  await whenSettled()
  expect(shown.model()).toEqual({ id: 'two' })
  expect(events).toEqual(['open one', 'close one', 'open two'])
  shown.select(null)
  await whenSettled()
  expect(shown.pane()).toBeNull()
  expect(events.at(-1)).toBe('close two')
  expect(capture.events).toEqual([])
})

it('shows the status of an editor until it is ready, and again when it no longer is', async () => {
  const [status, setStatus] = createSignal<'loading' | 'error' | null>('loading')
  const closed = vi.fn()
  const shown = open(sessionOf('one'), ({ key }) => ({
    isReady() {
      const type = status()
      return type ? { type, key, message: type } : true
    },
    open() {
      onCleanup(closed)
      return {}
    }
  }))
  expect(shown.pane()).toMatchObject({ type: 'loading' })
  setStatus('error')
  await whenSettled()
  expect(shown.pane()).toMatchObject({ type: 'error', message: 'error' })
  setStatus(null)
  await whenSettled()
  expect(shown.pane()).toMatchObject({ type: 'feature' })
  setStatus('error')
  await whenSettled()
  expect(shown.pane()).toMatchObject({ type: 'error' })
  expect(closed).toHaveBeenCalledOnce()
})

it('says while the group has no session yet, or why it got none', async () => {
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | null>(null)
  const retry = vi.fn()
  const shown = open(null, undefined, { waiting: { loading, error, retry } })
  expect(shown.pane()).toMatchObject({ type: 'loading' })
  setLoading(false)
  setError('Admission failed')
  await whenSettled()
  expect(shown.pane()).toMatchObject({ type: 'error', message: 'Admission failed', retry })
})
