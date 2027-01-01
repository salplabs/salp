import { fireEvent, render } from '@solidjs/testing-library'
import { isOwnershipError } from '../test/diagnostics'
import { createSignal, createStore, flush, OBSERVE } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { Dialog } from './overlays'
import { ToastViewport, type ToastView } from './toast-viewport'

beforeEach(() => {
  document.documentElement.dataset.salpMotion = 'reduce'
})
afterEach(() => {
  delete document.documentElement.dataset.salpMotion
})

const toastOf = (text: string) =>
  document.body.querySelector<HTMLElement>('[data-slot="toast"]')
    ? ([...document.body.querySelectorAll<HTMLElement>('[data-slot="toast"]')].find(toast =>
        toast.textContent?.includes(text)
      ) ?? null)
    : null

it('retains controlled notification and action identity through live updates and current availability', async () => {
  const [items, setItems] = createSignal<ToastView<string>[]>([
    {
      id: 'save',
      title: 'Saving',
      description: 'Current resource',
      progress: 20,
      actions: [{ id: 'open', label: 'Open resource' }]
    }
  ])
  const action = vi.fn(),
    dismiss = vi.fn()
  const capture = OBSERVE!.diagnostics.capture()
  const view = render(() => <ToastViewport items={items()} onAction={action} onDismiss={dismiss} />)
  try {
    await settled()
    expect(view.getByRole('region', { name: 'Notifications' })).toBeTruthy()
    const toast = toastOf('Saving')!
    const open = view.getByRole('button', { name: 'Open resource' })
    open.focus()
    setItems([
      {
        id: 'save',
        title: 'Save failed',
        description: 'Retry the write',
        tone: 'danger',
        progress: 200,
        actions: [{ id: 'open', label: 'Retry resource', disabled: true }]
      }
    ])
    await settled()
    expect(toastOf('Save failed')).toBe(toast)
    expect(toast.dataset.type).toBe('error')
    expect(view.getByRole('button', { name: 'Retry resource' })).toBe(open)
    expect(view.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100')
    fireEvent.click(open)
    expect(action).not.toHaveBeenCalled()
    setItems([
      { id: 'save', title: 'Save failed', actions: [{ id: 'open', label: 'Retry resource' }] }
    ])
    await settled()
    fireEvent.click(open)
    expect(action).toHaveBeenCalledExactlyOnceWith('save', 'open')
    fireEvent.click(view.getByRole('button', { name: 'Dismiss Save failed' }))
    expect(dismiss).toHaveBeenCalledExactlyOnceWith('save')
    // Escape asks the owner too; the toast stays until the owner removes it.
    fireEvent.keyDown(toast, { key: 'Escape' })
    await settled()
    expect(dismiss.mock.calls).toEqual([['save'], ['save']])
    expect(toastOf('Save failed')).toBe(toast)
    setItems([])
    await vi.waitFor(() => expect(toastOf('Save failed')).toBeNull())
    expect(capture.events.filter(isOwnershipError)).toEqual([])
  } finally {
    capture.stop()
  }
})

it('gives the focus back when a toast is dismissed', async () => {
  const [items, setItems] = createSignal<ToastView<string>[]>([{ id: 'a', title: 'Not found' }])
  const view = render(() => (
    <>
      <input aria-label="Editor" />
      <ToastViewport items={items()} onDismiss={() => setItems([])} />
    </>
  ))
  await settled()
  const editor = view.getByLabelText('Editor')
  editor.focus()
  const button = view.getByRole('button', { name: 'Dismiss Not found' })
  button.focus()
  fireEvent.click(button)
  await settled()
  expect(toastOf('Not found')).toBeNull()
  expect(document.activeElement).toBe(editor)
})

it('forgets a closed editor after trying to return focus to it', async () => {
  const view = render(() => (
    <>
      <input aria-label="Editor" />
      <ToastViewport items={[{ id: 'a', title: 'Saved' }]} onDismiss={() => {}} />
    </>
  ))
  await settled()
  const editor = view.getByLabelText('Editor')
  const dismiss = view.getByRole('button', { name: 'Dismiss Saved' })
  editor.focus()
  dismiss.focus()
  editor.remove()
  const focus = vi.spyOn(editor, 'focus')
  fireEvent.click(dismiss)
  focus.mockClear()
  // The owner can keep a toast around even after a dismissal request.
  fireEvent.click(dismiss)
  expect(focus).not.toHaveBeenCalled()
})

it('leaves expiry with its owner and releases pointer/focus pauses when removed', async () => {
  vi.useFakeTimers()
  const paused = vi.fn(),
    resumed = vi.fn()
  const [items, setItems] = createSignal<ToastView<number>[]>([
    { id: 0, title: 'Controlled toast', duration: 1 }
  ])
  const view = render(() => (
    <ToastViewport items={items()} onDismiss={() => {}} onPause={paused} onResume={resumed} />
  ))
  try {
    await vi.advanceTimersByTimeAsync(10000)
    flush()
    const toast = toastOf('Controlled toast')!
    fireEvent.pointerEnter(toast)
    fireEvent.focusIn(view.getByRole('button', { name: 'Dismiss Controlled toast' }))
    expect(paused.mock.calls).toEqual([
      [0, 'pointer'],
      [0, 'focus']
    ])
    fireEvent.pointerLeave(toast)
    expect(resumed.mock.calls).toEqual([[0, 'pointer']])
    setItems([])
    await vi.advanceTimersByTimeAsync(1000)
    flush()
    expect(resumed.mock.calls).toEqual([
      [0, 'pointer'],
      [0, 'focus']
    ])
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})

it('lets a toast the owner drops leave without moving the others', async () => {
  const [items, setItems] = createSignal<ToastView<string>[]>([
    { id: 'a', title: 'First' },
    { id: 'b', title: 'Second' }
  ])
  const view = render(() => <ToastViewport items={items()} onDismiss={() => {}} />)
  await settled()
  expect(toastOf('First')).not.toBeNull()
  const second = toastOf('Second')
  expect(second).not.toBeNull()
  setItems([{ id: 'b', title: 'Second' }])
  // ui-sdk keeps a leaving toast until its transition ends; jsdom has none to wait for.
  await vi.waitFor(() => expect(toastOf('First')).toBeNull())
  expect(toastOf('Second')).toBe(second)
  view.unmount()
})

it('follows a host store that reconciles its notifications in place', async () => {
  const [store, setStore] = createStore<{ items: ToastView<string>[] }>({ items: [] })
  const view = render(() => <ToastViewport items={store.items} onDismiss={() => {}} />)
  await settled()
  setStore(state => {
    state.items.push({ id: 'build', title: 'Building' })
  })
  await settled()
  const toast = toastOf('Building')
  expect(toast).not.toBeNull()
  setStore(state => {
    state.items[0]!.title = 'Built'
  })
  await settled()
  expect(toastOf('Built')).toBe(toast)
  view.unmount()
})

it('keeps numeric and string IDs distinct for visible notifications and actions', async () => {
  const action = vi.fn()
  const items = [1, '1'].map(id => ({
    id,
    title: typeof id,
    actions: [{ id: 'open', label: 'Open ' + typeof id }]
  }))
  const view = render(() => <ToastViewport items={items} onAction={action} onDismiss={() => {}} />)
  await settled()
  for (const id of [1, '1']) {
    fireEvent.click(view.getByRole('button', { name: 'Open ' + typeof id }))
    expect(action).toHaveBeenLastCalledWith(id, 'open')
  }
})

it('lets a toast leave on time while others report their progress', async () => {
  vi.useFakeTimers()
  document.documentElement.dataset.salpMotion = 'full'
  const build = (progress: number) => ({ id: 'build', title: 'Building', progress })
  const [items, setItems] = createSignal<ToastView<string>[]>([
    { id: 'saved', title: 'Saved' },
    build(0)
  ])
  const view = render(() => <ToastViewport items={items()} onDismiss={() => {}} />)
  try {
    flush()
    for (let step = 1; step <= 4; step++) {
      setItems([build(step)])
      flush()
      await vi.advanceTimersByTimeAsync(50)
      flush()
    }
    expect(toastOf('Building')).not.toBeNull()
    expect(toastOf('Saved')).toBeNull()
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})

it('takes presses over an open dialog without closing it', async () => {
  const close = vi.fn()
  const dismiss = vi.fn()
  const view = render(() => (
    <>
      <Dialog open onOpenChange={close} title="Settings">
        Content
      </Dialog>
      <ToastViewport items={[{ id: 'saved', title: 'Saved' }]} onDismiss={dismiss} />
    </>
  ))
  await settled()
  const button = view.getByRole('button', { name: 'Dismiss Saved' })
  const press = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse', detail: 1 }
  button.dispatchEvent(new PointerEvent('pointerdown', press))
  button.dispatchEvent(new MouseEvent('click', press))
  await settled()
  expect(dismiss).toHaveBeenCalledExactlyOnceWith('saved')
  expect(close).not.toHaveBeenCalled()
  view.unmount()
})

it('comes back above a dialog that opens after it', async () => {
  const [open, setOpen] = createSignal(false)
  const view = render(() => (
    <>
      <ToastViewport items={[{ id: 'saved', title: 'Saved' }]} onDismiss={() => {}} />
      <Dialog open={open()} onOpenChange={setOpen} title="Settings">
        Content
      </Dialog>
    </>
  ))
  await settled()
  setOpen(true)
  await settled()
  const region = view.getByRole('region', { name: 'Notifications' })
  // jsdom has no top layer: what is in it, and that something else joined it, is told here.
  vi.spyOn(region, 'matches').mockImplementation(selector => selector === ':popover-open')
  const raised = vi.spyOn(region, 'showPopover')
  const opened = new Event('toggle')
  Object.assign(opened, { newState: 'open' })
  view.getByRole('dialog').parentElement!.dispatchEvent(opened)
  expect(raised).toHaveBeenCalledOnce()
  view.unmount()
})
