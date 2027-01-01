// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import {
  FRAME,
  Graph,
  heightOf,
  leftPin,
  MOST_WIRES_SHOWN,
  NONE,
  rightPin,
  rowBits,
  SELECTED
} from './graph'
import { Minimap } from './minimap'
import type { Theme } from './scene'
import { GraphView, type Host } from './view'

const createGpuSurface = vi.hoisted(() => vi.fn())
vi.mock('./gpu/gpuSurface', () => ({ createGpuSurface }))

const IN = 1
const OUT = 2
let views: GraphView[] = []

beforeEach(() => {
  vi.stubGlobal('devicePixelRatio', 1)
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800)
  // Only real pointers can be captured.
  vi.spyOn(HTMLElement.prototype, 'setPointerCapture').mockImplementation(() => {})
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})
afterEach(() => {
  for (const view of views) view.dispose()
  views = []
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function open(host: Partial<Host> = {}) {
  const graph = new Graph()
  const card = (x: number, y: number, flags = 0, parent = NONE) => {
    const node = graph.addNode(0, flags, parent)
    graph.setRowCount(node, 2)
    graph.setRow(graph.firstRow[node]!, rowBits(IN, OUT))
    graph.setRow(graph.firstRow[node]! + 1, rowBits(0, OUT))
    graph.sizeNode(node, 200, flags & FRAME ? 400 : heightOf(2))
    graph.moveNode(node, x, y)
    return node
  }
  const calls = {
    legalTypes: vi.fn((pin: number) => (pin & 1 ? 1 << IN : 1 << OUT)),
    connect: vi.fn(),
    dropWire: vi.fn(),
    moveWire: vi.fn(),
    disconnect: vi.fn(),
    moved: vi.fn(),
    menu: vi.fn()
  }
  const texts = { label: vi.fn((_row: number) => ''), detail: () => '' }
  const view = new GraphView(graph, texts, { ...calls, ...host })
  views.push(view)
  document.body.append(view.element)
  view.measure()
  const send = (type: string, x: number, y: number, more: PointerEventInit = {}) => {
    const event = new MouseEvent(type, {
      clientX: x,
      clientY: y,
      bubbles: true,
      cancelable: true,
      ...more
    })
    Object.assign(event, {
      pointerId: more.pointerId ?? 1,
      pointerType: more.pointerType ?? 'mouse'
    })
    view.element.dispatchEvent(event)
    view.draw()
  }
  const drag = (from: [number, number], to: [number, number], more: PointerEventInit = {}) => {
    send('pointermove', ...from, more)
    send('pointerdown', ...from, more)
    send('pointermove', ...to, more)
    send('pointerup', ...to, more)
  }
  return { graph, view, texts, card, calls, send, drag }
}

it('connects two cards from either end, and offers a wire that ends on the canvas', () => {
  const { graph, card, calls, drag } = open()
  const a = card(100, 100)
  const b = card(500, 100)
  const out = rightPin(graph.firstRow[a]!)
  const into = leftPin(graph.firstRow[b]!)
  drag([300, 115], [500, 115])
  drag([500, 115], [300, 115])
  // Anywhere on a card is enough.
  drag([300, 115], [600, 130])
  expect(calls.connect.mock.calls.map(call => call.slice(0, 2))).toEqual([
    [out, into],
    [out, into],
    [out, into]
  ])
  drag([300, 115], [400, 400])
  expect(calls.dropWire).toHaveBeenCalledWith(out, 400, 400, expect.anything())
})

it('keeps the loose end of a wire at the pointer, except next to a pin', () => {
  const { graph, view, card, calls, send } = open()
  const frame = card(80, 60, FRAME)
  const out = rightPin(graph.firstRow[card(90, 100, 0, frame)]!)
  const other = card(500, 100)
  const into = leftPin(graph.firstRow[other]!)
  const { scene } = view
  const end = () => view.element.querySelector('path')!.getAttribute('d')!.split(' ').slice(-2)
  send('pointermove', 290, 115)
  send('pointerdown', 290, 115)
  // Inside of its own frame, whose pin is far to the left.
  send('pointermove', 270, 300)
  expect([scene.wireTarget, ...end()]).toEqual([NONE, '270', '300'])
  send('pointermove', 600, 130)
  expect([scene.wireTarget, scene.hoveredNode, ...end()]).toEqual([into, other, '600', '130'])
  send('pointermove', 505, 118)
  expect([scene.wireTarget, ...end()]).toEqual([into, `${graph.pinX(into)}`, `${graph.pinY(into)}`])
  send('pointermove', 270, 300)
  send('pointerup', 270, 300)
  expect(calls.connect).not.toHaveBeenCalled()
  expect(calls.dropWire).toHaveBeenCalledWith(out, 270, 300, expect.anything())
})

it('moves one end of a wire, and removes the wire if it ends nowhere', () => {
  const { graph, card, calls, drag } = open()
  const [a, b, c] = [card(100, 100), card(500, 100), card(500, 400)]
  const out = rightPin(graph.firstRow[a]!)
  const wire = graph.connect(out, leftPin(graph.firstRow[b]!))
  drag([500, 115], [500, 415], { metaKey: true })
  expect(calls.moveWire).toHaveBeenCalledWith(
    wire,
    out,
    leftPin(graph.firstRow[c]!),
    expect.anything()
  )
  drag([500, 115], [300, 600], { ctrlKey: true })
  expect(calls.disconnect).toHaveBeenCalledWith(wire)
  expect(calls.connect).not.toHaveBeenCalled()
})

it('shows no wire where the pointer was before while a pin is only pressed', () => {
  const { graph, card, view, calls, send, drag } = open()
  const [from, to] = [card(100, 100), card(600, 100)]
  const wire = graph.connect(rightPin(graph.firstRow[from]!), leftPin(graph.firstRow[to]!))
  drag([150, 110], [150, 510])
  const path = () => {
    view.draw()
    return view.element.querySelector('svg path')!.getAttribute('d') ?? ''
  }
  const [x, y] = [600, graph.pinY(leftPin(graph.firstRow[to]!))]
  send('pointerdown', x, y)
  expect(path()).toBe('')
  send('pointermove', x - 50, y + 60)
  expect(path()).toMatch(new RegExp(` ${x - 50} ${y + 60}$`))
  view.cancel()
  // The end of a wire that is there stays on its pin until the pointer takes it along.
  send('pointerdown', x, y, { metaKey: true })
  expect(view.scene.movedWire).toBe(wire)
  expect(path()).toMatch(new RegExp(` ${x} ${y}$`))
  send('pointerup', x, y)
  expect(calls.moveWire).not.toHaveBeenCalled()
  expect(calls.connect).not.toHaveBeenCalled()
  expect(path()).toBe('')
})

it('snaps cards to the grid unless Alt is held, and puts them back on cancel', () => {
  const { graph, card, view, calls, send, drag } = open()
  const node = card(100, 100)
  drag([150, 110], [187, 142])
  expect([...graph.box.slice(node * 4, node * 4 + 2)]).toEqual([140, 140])
  expect(calls.moved).toHaveBeenCalledOnce()
  drag([190, 150], [197, 153], { altKey: true })
  expect([...graph.box.slice(node * 4, node * 4 + 2)]).toEqual([147, 143])
  send('pointerdown', 190, 150)
  send('pointermove', 400, 400)
  expect(view.cancel()).toBe(true)
  expect([...graph.box.slice(node * 4, node * 4 + 2)]).toEqual([147, 143])
  expect(calls.moved).toHaveBeenCalledTimes(2)
})

it('draws only the ends of many wires at one pin until somebody looks at them', () => {
  const { graph, card, view } = open()
  const group = card(500, 100)
  const into = leftPin(graph.firstRow[group]!)
  const wires: number[] = []
  for (let at = 0; at <= MOST_WIRES_SHOWN; at++) {
    const node = card(100, at * 100)
    if (at) expect(graph.isBusy(wires[0]!)).toBe(false)
    wires.push(graph.connect(rightPin(graph.firstRow[node]!), into))
  }
  expect(graph.isBusy(wires[0]!)).toBe(true)
  expect(view.scene.isActive(wires[0]!)).toBe(false)
  view.scene.hoveredNode = group
  expect(view.scene.isActive(wires[0]!)).toBe(true)
  // The count survives when rows get another place in memory.
  graph.setRowCount(group, 9)
  graph.disconnect(wires.pop()!)
  expect(graph.isBusy(wires[0]!)).toBe(false)
})

it('opens the menu when the right button goes up, unless it moved the canvas', () => {
  const { view, card, calls, drag } = open()
  const node = card(100, 100)
  drag([150, 110], [150, 110], { button: 2 })
  expect(calls.menu).toHaveBeenCalledOnce()
  expect(calls.menu.mock.calls[0]![1]).toBe(node)
  drag([150, 110], [250, 160], { button: 2 })
  expect(calls.menu).toHaveBeenCalledOnce()
  expect([view.scene.x, view.scene.y]).toEqual([-100, -50])
})

it('pans with one finger and zooms with two', () => {
  const { view, send } = open()
  const touch = (pointerId: number) => ({ pointerId, pointerType: 'touch' })
  send('pointerdown', 400, 400, touch(1))
  send('pointermove', 450, 400, touch(1))
  expect(view.scene.x).toBe(-50)
  send('pointerdown', 550, 400, touch(2))
  const middle = view.scene.x + 500 / view.scene.scale
  send('pointermove', 650, 400, touch(2))
  expect(view.scene.scale).toBeCloseTo(2)
  expect(view.scene.x + 550 / view.scene.scale).toBeCloseTo(middle)
})

it('zooms at the pointer with two fingers on a trackpad', () => {
  const { view, send } = open()
  const gesture = (type: string, scale: number) => {
    const event = new MouseEvent(type, { clientX: 500, clientY: 300, cancelable: true })
    view.element.dispatchEvent(Object.assign(event, { scale }))
    // Or else the browser zooms the whole page.
    expect(event.defaultPrevented).toBe(true)
  }
  const place = () => [500, 300].map((at, i) => view.scene[i ? 'y' : 'x'] + at / view.scene.scale)
  const before = place()
  gesture('gesturestart', 1)
  gesture('gesturechange', 1.2)
  gesture('gesturechange', 1.5)
  expect(view.scene.scale).toBeCloseTo(1.5)
  place().forEach((at, i) => expect(at).toBeCloseTo(before[i]!))
  // The next one goes on from there.
  gesture('gesturestart', 1)
  gesture('gesturechange', 0.5)
  expect(view.scene.scale).toBeCloseTo(0.75)
  // Fingers on a screen send these events as well.
  const touch = (pointerId: number) => ({ pointerId, pointerType: 'touch' })
  send('pointerdown', 400, 400, touch(1))
  send('pointerdown', 550, 400, touch(2))
  const { scale } = view.scene
  gesture('gesturechange', 2)
  expect(view.scene.scale).toBe(scale)
})

it('lets go of a wire whose card disappears', () => {
  const { graph, view, card, calls, send } = open()
  const node = card(100, 100)
  send('pointermove', 300, 115)
  send('pointerdown', 300, 115)
  send('pointermove', 400, 300)
  graph.removeNode(node)
  view.draw()
  send('pointerup', 400, 300)
  expect(view.scene.wirePin).toBe(NONE)
  expect(calls.dropWire).not.toHaveBeenCalled()
})

it('selects cards with a rectangle, but not the frame around them', () => {
  const { graph, card, drag } = open()
  const frame = card(100, 100, FRAME)
  const inside = card(120, 200, 0, frame)
  drag([110, 180], [330, 300])
  expect(graph.hasFlag(inside, SELECTED)).toBe(true)
  expect(graph.hasFlag(frame, SELECTED)).toBe(false)
})

it('shows everything without putting a node under the corner', () => {
  const { graph, view, card } = open()
  card(0, 0)
  const last = card(2000, 1500)
  view.corner = { width: 300, height: 200 }
  view.fit(false, false)
  const { scene } = view
  const right = (graph.box[last * 4]! + graph.box[last * 4 + 2]! - scene.x) * scene.scale
  const bottom = (graph.box[last * 4 + 1]! + graph.box[last * 4 + 3]! - scene.y) * scene.scale
  expect(right <= 700 || bottom <= 600).toBe(true)
  view.corner = { width: 0, height: 0 }
  const { scale } = scene
  view.fit(false, false)
  expect(scene.scale).toBeGreaterThan(scale)
})

it('keeps what is dragged below the pointer while the zoom changes', () => {
  const { graph, card, view, send } = open()
  const node = card(100, 100)
  send('pointermove', 150, 110)
  send('pointerdown', 150, 110)
  send('pointermove', 250, 210, { altKey: true })
  view.zoom(2, 250, 210)
  send('pointermove', 250, 210, { altKey: true })
  expect([...graph.box.slice(node * 4, node * 4 + 2)]).toEqual([200, 200])
})

it('adds to a selection with Shift, but not what is in a selected frame', () => {
  const { graph, card, send } = open()
  const frame = card(100, 100, FRAME)
  const inside = card(110, 200, 0, frame)
  const [other, last] = [card(600, 100), card(600, 400)]
  graph.setFlag(frame, SELECTED, true)
  graph.setFlag(other, SELECTED, true)
  const shift = { shiftKey: true }
  send('pointermove', 580, 380, shift)
  send('pointerdown', 580, 380, shift)
  send('pointermove', 700, 500, shift)
  send('pointerup', 700, 500, shift)
  const isSelected = (node: number) => graph.hasFlag(node, SELECTED)
  expect([frame, other, last].every(isSelected)).toBe(true)
  expect(isSelected(inside)).toBe(false)
})

it('snaps the pressed card and preserves the offset of an earlier selected card', () => {
  const { graph, card, drag } = open()
  const other = card(603, 109, SELECTED)
  const pressed = card(100, 100, SELECTED)
  drag([150, 110], [187, 142])
  const place = (node: number) => [...graph.box.slice(node * 4, node * 4 + 2)]
  expect(place(pressed)).toEqual([140, 140])
  expect(place(other)).toEqual([643, 149])
})

it('moves the others by whole steps when Shift took the pressed card out of the selection', () => {
  const { graph, card, drag } = open()
  const [other, pressed] = [card(600, 100), card(100, 100)]
  graph.setFlag(pressed, SELECTED, true)
  graph.setFlag(other, SELECTED, true)
  drag([150, 110], [187, 142], { shiftKey: true })
  const place = (node: number) => [...graph.box.slice(node * 4, node * 4 + 2)]
  expect([place(pressed), place(other)]).toEqual([
    [100, 100],
    [640, 140]
  ])
})

it('stacks elements as the graph does, also those that come into view later', () => {
  const { graph, card, view } = open()
  const first = card(100, 100)
  const inside = card(1300, 200)
  const other = card(1350, 210)
  view.setTheme({ kinds: [], pins: [], wires: [], dashed: [] } as unknown as Theme)
  graph.raise(first)
  view.draw()
  view.draw()
  view.lookAt(600, 0)
  view.draw()
  graph.moveNode(first, 1360, 220)
  view.draw()
  view.draw()
  const level = (node: number) => {
    const { box } = graph
    const place = `translate(${box[node * 4]}px,${box[node * 4 + 1]}px)`
    const cards = [...view.element.querySelectorAll<HTMLElement>('.catena-card')]
    return Number(
      cards.find(({ style }) => style.transform.replace(' ', '') === place)!.style.zIndex
    )
  }
  expect(level(inside)).toBeLessThan(level(other))
  expect(level(other)).toBeLessThan(level(first))
})

it('shows on the small map how much of the graph is visible', () => {
  const { view, card } = open()
  card(0, 0)
  const colors = { kinds: [], pins: [], wires: [], accent: '', border: '' } as unknown as Theme
  const map = new Minimap(view, colors)
  map.update()
  const frame = map.element.lastElementChild as HTMLElement
  const before = parseFloat(frame.style.width)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(500)
  view.measure()
  map.update()
  expect(parseFloat(frame.style.width)).toBeCloseTo(before / 2)
})

it('puts the other cards back when one of them disappears during a drag', () => {
  const { graph, view, card, send } = open()
  const [first, second] = [card(0, 0), card(400, 0)]
  view.lookAt(-100, -100, 1)
  for (const node of [first, second]) graph.setFlag(node, SELECTED, true)
  send('pointerdown', 150, 105)
  send('pointermove', 350, 305)
  view.draw()
  expect(graph.box[second * 4]).not.toBe(400)
  graph.removeNode(first)
  view.draw()
  expect(graph.box[second * 4]).toBe(400)
})

it('says where it is after the canvas was dragged, and undoes a rectangle with its selection', () => {
  const selected = vi.fn()
  const { graph, view, card, send } = open({ selected })
  const node = card(0, 0)
  view.lookAt(-100, -100, 1)
  view.scene.isMoving = false
  send('pointerdown', 700, 700, { button: 1 })
  send('pointermove', 600, 600, { button: 1 })
  view.draw()
  expect(view.scene.isMoving).toBe(true)
  send('pointerup', 600, 600, { button: 1 })
  send('pointerdown', 700, 700)
  send('pointermove', 10, 10)
  view.draw()
  expect(graph.hasFlag(node, SELECTED)).toBe(true)
  selected.mockClear()
  view.cancel()
  expect(graph.hasFlag(node, SELECTED)).toBe(false)
  expect(selected).toHaveBeenCalled()
})

it('has the colors of a new theme at once, so that a view transition fades to them', () => {
  const drawn = vi.fn()
  const { view } = open({ drawn })
  view.draw()
  drawn.mockClear()
  view.setTheme({ kinds: [], wires: [], pins: [], dashed: [] } as unknown as Theme)
  expect(drawn).toHaveBeenCalledOnce()
})

it('repeats the last frame as long as the surface asks, and says what is a change', async () => {
  let frame: (() => void) | undefined
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
    frame = callback
    return 1
  })
  const next = () => {
    const callback = frame
    frame = undefined
    callback?.()
  }
  const { view } = open()
  let left = 0
  const draw = vi.fn((_scene: unknown, isRepeat: boolean) => {
    if (!isRepeat) left = 3
    return --left > 0
  })
  const element = document.createElement('div')
  createGpuSurface.mockResolvedValue({ element, draw, resize() {}, dispose() {} })
  await view.useGpu()
  for (let index = 0; index < 5; index++) next()
  draw.mockClear()
  view.invalidate()
  next()
  next()
  view.invalidate()
  for (let index = 0; index < 5; index++) next()
  expect(draw.mock.calls.map(([, isRepeat]) => isRepeat)).toEqual([false, true, false, true, true])
  expect(frame).toBeUndefined()
})

it('has no elements for cards that are far away and writes their labels again after zooming in', () => {
  const { view, card, graph, texts } = open()
  const node = card(0, 0)
  card(50_000, 50_000)
  view.setTheme({ kinds: [], wires: [], pins: [], dashed: [] } as unknown as Theme)
  const shown = () =>
    [...view.element.querySelectorAll<HTMLElement>('.catena-card')].filter(
      ({ style }) => style.display !== 'none'
    )
  view.lookAt(0, 0, 1)
  view.draw()
  view.draw()
  expect(shown()).toHaveLength(1)
  view.lookAt(0, 0, 0.1)
  view.draw()
  expect(shown()).toHaveLength(0)
  texts.label.mockReturnValue('updated')
  graph.rewrite(node)
  view.draw()
  view.lookAt(0, 0, 1)
  view.draw()
  expect(shown()).toHaveLength(1)
  expect(shown()[0]!.childElementCount).toBe(2)
  expect(shown()[0]!.lastElementChild!.textContent).toBe('updated')
  // Nobody asks what is on a card that nobody sees.
  expect(new Set(texts.label.mock.calls.map(([row]) => graph.nodeOfRow(row)))).toEqual(
    new Set([node])
  )
})

it('gives cards their elements over several frames, first those in the view', () => {
  const { view, card } = open()
  view.setTheme({ kinds: [], wires: [], pins: [], dashed: [] } as unknown as Theme)
  // Beside the view, but close enough to be drawn.
  for (let at = 0; at < 30; at++) card(-250, at * 20)
  for (let at = 0; at < 30; at++) card(200, at * 20)
  view.lookAt(0, 0, 1)
  view.draw()
  const shown = () => [...view.element.querySelectorAll<HTMLElement>('.catena-card')]
  const counts: number[] = []
  for (let frame = 0; frame < 8; frame++) {
    view.draw()
    counts.push(shown().length)
    if (shown().length <= 30)
      expect(shown().every(({ style }) => style.transform.includes('200px'))).toBe(true)
  }
  expect(counts[0]).toBeLessThan(30)
  expect(counts.at(-1)).toBe(60)
})

it('keeps the DOM camera aligned through fractional pans, zoom and layer boundaries', () => {
  const { view, card } = open()
  view.setTheme({ kinds: [], wires: [], pins: [], dashed: [] } as unknown as Theme)
  card(0, 0)
  view.draw()
  const world = view.element.querySelector<HTMLElement>('.catena-world')!
  const layer = world.parentElement!
  const start = world.style.transform
  view.pan(30.25, 10.5)
  view.draw()
  expect(world.style.transform).toBe(start)
  expect(layer.style.transform).toContain('translate(-30.25px, -10.5px)')
  view.zoom(1.1, 200, 200)
  view.draw()
  expect(layer.style.transform).toContain('scale(1.1)')
  view.pan(300, -230)
  view.draw()
  expect(layer.style.transform).toBe('')
  const { x, y, scale } = view.scene
  expect(world.style.transform).toBe(`translate(${-x * scale}px, ${-y * scale}px) scale(${scale})`)
})

it('keeps both touches when a pinch replaces a card drag', () => {
  const { graph, view, card, send } = open()
  const node = card(100, 100)
  const first = { pointerId: 1, pointerType: 'touch' }
  const second = { pointerId: 2, pointerType: 'touch' }
  send('pointerdown', 150, 110, first)
  send('pointermove', 200, 110, first)
  send('pointerdown', 300, 110, second)
  expect(graph.box[node * 4]).toBe(100)
  send('pointermove', 100, 110, first)
  expect(view.scene.scale).toBeCloseTo(2)
  send('pointercancel', 300, 110, second)
  send('pointermove', 400, 110, second)
  expect(view.scene.scale).toBeCloseTo(2)
})

it('glides the viewport center while zooming and stops on a pointer press', () => {
  const { view, send } = open()
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
  view.glideTo(100, 50, 2)
  clock.mockReturnValue(180)
  view.draw()
  const { scene } = view
  expect(scene.scale).toBeCloseTo(2 ** 0.875)
  expect(scene.x + 500 / scene.scale).toBeCloseTo(500 + (350 - 500) * 0.875)
  expect(scene.y + 400 / scene.scale).toBeCloseTo(400 + (250 - 400) * 0.875)
  send('pointerdown', 200, 200)
  clock.mockReturnValue(300)
  view.draw()
  expect(scene.scale).toBeCloseTo(2 ** 0.875)
})
