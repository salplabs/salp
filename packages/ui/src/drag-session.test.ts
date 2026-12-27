import { afterEach, expect, it, vi } from 'vite-plus/test'
import { createDragSession } from './drag-session'

const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
const at = (x: number) => ({ clientX: x, clientY: 5, pointerId: 1, button: 0, buttons: 1 })
const pointer = (type: string, init: ReturnType<typeof at>) =>
  new PointerEvent(type, { bubbles: true, cancelable: true, ...init })

afterEach(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

function setup() {
  const source = document.createElement('div')
  const outer = document.createElement('div')
  const inner = document.createElement('div')
  const leaf = document.createElement('span')
  inner.append(leaf)
  outer.append(inner)
  document.body.append(source, outer)
  let under: Element = document.body
  vi.spyOn(document, 'elementFromPoint').mockImplementation(() => under)
  const session = createDragSession<{ id: string }>()
  const press = (x = 5) => {
    const down = pointer('pointerdown', at(x))
    source.addEventListener(
      'pointerdown',
      event => session.start(event, { id: 'a' }, { source, onEnd }),
      {
        once: true
      }
    )
    source.dispatchEvent(down)
  }
  const onEnd = vi.fn()
  return { outer, inner, leaf, session, press, onEnd, hover: (el: Element) => (under = el) }
}

async function move(x: number) {
  document.dispatchEvent(pointer('pointermove', at(x)))
  await frame()
}

it('drops on the innermost target that takes the payload and tells the last one it left', async () => {
  const s = setup()
  const outer = { over: vi.fn(() => 'outer'), drop: vi.fn(), leave: vi.fn() }
  const inner = {
    over: vi.fn((_: unknown, point: { x: number }) => (point.x > 50 ? 'inner' : undefined)),
    drop: vi.fn(),
    leave: vi.fn()
  }
  s.session.bindTarget(s.outer, outer)
  s.session.bindTarget(s.inner, inner)
  s.hover(s.leaf)
  s.press()
  await move(30)
  expect(s.session.active()).toEqual({ id: 'a' })
  expect(outer.over).toHaveBeenLastCalledWith({ id: 'a' }, { x: 30, y: 5, el: s.leaf })
  await move(60)
  expect(outer.leave).toHaveBeenCalledTimes(1)
  document.dispatchEvent(pointer('pointerup', { ...at(60), buttons: 0 }))
  await frame()
  expect(inner.drop).toHaveBeenCalledWith({ id: 'a' }, 'inner', { x: 60, y: 5, el: s.leaf })
  expect(outer.drop).not.toHaveBeenCalled()
  expect(inner.leave).toHaveBeenCalledTimes(1)
  expect(s.session.active()).toBeNull()
  expect(s.onEnd).toHaveBeenCalledWith(true)
})

it('cancels on Escape and never activates for a press that does not move', async () => {
  const s = setup()
  const target = { over: vi.fn(() => true), drop: vi.fn(), leave: vi.fn() }
  s.session.bindTarget(s.outer, target)
  s.hover(s.outer)
  s.press()
  document.dispatchEvent(pointer('pointerup', { ...at(5), buttons: 0 }))
  await frame()
  expect(s.session.active()).toBeNull()
  expect(s.onEnd).not.toHaveBeenCalled()
  s.press()
  await move(40)
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await frame()
  expect(target.leave).toHaveBeenCalled()
  expect(target.drop).not.toHaveBeenCalled()
  expect(s.session.active()).toBeNull()
  expect(s.onEnd).toHaveBeenCalledWith(false)
})
