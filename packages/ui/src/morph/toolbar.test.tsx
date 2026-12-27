import { cleanup, fireEvent, render, screen, within } from '@solidjs/testing-library'
import { createSignal, flush, Show } from 'solid-js'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { MorphToolbar } from './toolbar'

const { animate } = vi.hoisted(() => ({
  animate: vi.fn((_element: HTMLElement, _frames: unknown, _options: unknown) => ({
    finished: Promise.resolve(),
    stop: vi.fn()
  }))
}))
vi.mock('motion/mini', () => ({ animate }))
afterEach(() => {
  cleanup()
  animate.mockClear()
  vi.unstubAllGlobals()
  delete (Element.prototype as Partial<Element>).animate
})

const TOOLS = [
  { id: 'select', label: 'Select', icon: 'mouse-pointer-2' },
  { id: 'brush', label: 'Brush', icon: 'brush', shortcut: 'b' },
  { id: 'text', label: 'Text', icon: 'type' }
]
function mount(initial: string | null = 'select') {
  const [tool, setTool] = createSignal<string | null>(initial)
  const onValueChange = vi.fn(setTool)
  render(() => (
    <MorphToolbar
      ariaLabel="Tools"
      tools={TOOLS}
      value={tool()}
      onValueChange={onValueChange}
      actions={<button type="button">Undo</button>}
    >
      <Show when={tool() === 'brush'}>
        <button type="button">Brush size</button>
      </Show>
      <Show when={tool() === 'text'}>
        <button type="button">Bold</button>
      </Show>
    </MorphToolbar>
  ))
  flush()
  return { setTool, onValueChange }
}
const tools = () => screen.queryByRole('toolbar', { name: 'Tools' })

it('opens a tool with options into them and returns to every tool from its leading button', () => {
  const { onValueChange } = mount()
  expect(tools()).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Brush' }))
  flush()
  expect(onValueChange).toHaveBeenCalledWith('brush')
  const options = screen.getByRole('toolbar', { name: 'Brush options' })
  expect(within(options).getByRole('button', { name: 'Brush size' })).toBeTruthy()
  expect(tools()).toBeNull()
  fireEvent.click(within(options).getByRole('button', { name: 'Show all tools' }))
  flush()
  expect(tools()).not.toBeNull()
  expect(screen.queryByRole('toolbar', { name: 'Brush options' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy()
})

it('keeps the tools for a tool without options and reopens the active tool on a second click', () => {
  mount()
  fireEvent.click(screen.getByRole('button', { name: 'Select' }))
  flush()
  expect(tools()).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Brush' }))
  flush()
  fireEvent.keyDown(screen.getByRole('button', { name: 'Brush size' }), { key: 'Escape' })
  flush()
  expect(tools()).not.toBeNull()
  expect(document.querySelector('[data-slot="morph-toolbar-options-hint"]')).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Brush' }))
  flush()
  expect(screen.getByRole('toolbar', { name: 'Brush options' })).toBeTruthy()
})

it('returns to every tool on Escape from the surrounding viewport once nothing there claims it', () => {
  const claim = vi.fn((_event: KeyboardEvent) => false)
  const [tool, setTool] = createSignal<string | null>('brush')
  render(() => (
    <div
      role="application"
      aria-label="Viewport"
      tabindex={0}
      onKeyDown={event => {
        if (claim(event)) event.preventDefault()
      }}
    >
      <MorphToolbar ariaLabel="Tools" tools={TOOLS} value={tool()} onValueChange={setTool}>
        <button type="button">Brush size</button>
      </MorphToolbar>
    </div>
  ))
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Brush' }))
  flush()
  const viewport = screen.getByRole('application', { name: 'Viewport' })
  claim.mockReturnValueOnce(true)
  fireEvent.keyDown(viewport, { key: 'Escape' })
  flush()
  expect(screen.getByRole('toolbar', { name: 'Brush options' })).toBeTruthy()
  fireEvent.keyDown(document.body, { key: 'Escape' })
  flush()
  expect(screen.getByRole('toolbar', { name: 'Brush options' })).toBeTruthy()
  fireEvent.keyDown(viewport, { key: 'Escape' })
  flush()
  expect(tools()).not.toBeNull()
  expect(claim).toHaveBeenCalledTimes(2)
})

it('keeps Escape inside the options from reaching the viewport', () => {
  const viewportKey = vi.fn()
  render(() => (
    <div onKeyDown={event => !event.defaultPrevented && viewportKey(event.key)}>
      <MorphToolbar ariaLabel="Tools" tools={TOOLS} value="brush" onValueChange={() => {}}>
        <button type="button">Brush size</button>
      </MorphToolbar>
    </div>
  ))
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Brush' }))
  flush()
  fireEvent.keyDown(screen.getByRole('button', { name: 'Brush size' }), { key: 'Escape' })
  flush()
  expect(tools()).not.toBeNull()
  expect(viewportKey).not.toHaveBeenCalledWith('Escape')
})

it('follows external tool changes while open and carries focus to the matching button', () => {
  const { setTool } = mount()
  const brush = screen.getByRole('button', { name: 'Brush' })
  brush.focus()
  fireEvent.click(brush)
  flush()
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Show all tools')
  setTool('text')
  flush()
  expect(
    within(screen.getByRole('toolbar', { name: 'Text options' })).getByRole('button', {
      name: 'Bold'
    })
  ).toBeTruthy()
  setTool('select')
  flush()
  expect(tools()).not.toBeNull()
})

it('glides the shared tool, resizes the surface and staggers the new controls in', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  Object.defineProperty(Element.prototype, 'animate', { value: vi.fn(), configurable: true })
  mount()
  fireEvent.click(screen.getByRole('button', { name: 'Brush' }))
  flush()
  const surface = document.querySelector<HTMLElement>('[data-slot="morph-toolbar"]')!
  const targets = animate.mock.calls.map(([element, frames]) => ({
    element,
    frames: frames as Record<string, unknown>
  }))
  expect(targets.find(call => call.element === surface)?.frames).toHaveProperty('width')
  expect(
    targets.find(call => call.element.matches('[data-morph-toolbar-options] [data-morph-shared]'))
      ?.frames
  ).toHaveProperty('transform')
  const staggered = targets.filter(call => 'filter' in call.frames)
  expect(staggered).toHaveLength(2)
  // Hidden by the keyframes alone, so restoring styles never replays a CSS opacity transition.
  for (const { element, frames } of staggered) {
    expect(frames.opacity).toEqual([0, 0, 1])
    expect(element.style.opacity).toBe('')
  }
  await Promise.resolve()
  await Promise.resolve()
  expect(surface.style.width).toBe('')
})

it('keeps focus in the editor when tool options arrive later', () => {
  const [ready, setReady] = createSignal(false)
  render(() => (
    <>
      <input aria-label="Editor" />
      <MorphToolbar tools={TOOLS} ariaLabel="Tools" value="select" onValueChange={() => {}}>
        <Show when={ready()}>
          <button>Options</button>
        </Show>
      </MorphToolbar>
    </>
  ))
  const select = screen.getByRole('button', { name: 'Select' })
  select.focus()
  fireEvent.click(select)
  flush()
  const editor = screen.getByRole('textbox')
  editor.focus()
  setReady(true)
  flush()
  expect(screen.getByRole('button', { name: 'Show all tools' })).toBeDefined()
  expect(document.activeElement).toBe(editor)
})
