import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { parseMinecraftText, stripMinecraftFormatting } from '../minecraft-text'
import { GradientEditor, sampleGradient } from './gradient-editor'
import { IssueList } from './issue-list'
import { layoutNodeMap, NodeMap } from './node-map'
import { OutlineNav } from './outline-nav'
import { StringListEditor } from './string-list-editor'

it('parses Bedrock formatting codes into styled runs and drops unknown codes', () => {
  expect(parseMinecraftText('§6Gold §lbold§r plain§zx')).toEqual([
    { text: 'Gold ', color: '#ffaa00' },
    { text: 'bold', color: '#ffaa00', bold: true },
    { text: ' plainx' }
  ])
  expect(stripMinecraftFormatting('§bthe §oarchive')).toBe('the archive')
  // A color code resets styles, as in game.
  expect(parseMinecraftText('§l§cRed')).toEqual([{ text: 'Red', color: '#ff5555' }])
})

it('navigates outline sections with arrow keys and marks the current one', () => {
  const change = vi.fn()
  render(() => (
    <OutlineNav
      ariaLabel="Sections"
      value="b"
      onValueChange={change}
      groups={[
        {
          id: 'g',
          label: 'Group',
          items: [
            { id: 'a', label: 'Alpha', count: 2 },
            { id: 'b', label: 'Beta', invalid: true },
            { id: 'c', label: 'Gamma', disabled: true }
          ]
        }
      ]}
    />
  ))
  const beta = screen.getByRole('button', { name: /Beta/ })
  expect(beta.getAttribute('aria-current')).toBe('page')
  expect(screen.getByLabelText('Has problems')).toBeTruthy()
  beta.focus()
  fireEvent.keyDown(beta, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(screen.getByRole('button', { name: /Alpha/ }))
  fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))
  expect(change).toHaveBeenCalledWith('a')
})

it('commits string list rows on Enter, drops empty rows and reorders with Alt+arrows', () => {
  const [value, setValue] = createSignal(['/say a', '/say b'])
  const change = vi.fn((next: string[]) => setValue(next))
  render(() => <StringListEditor itemLabel="Command" value={value()} onValueChange={change} />)
  const second = screen.getByRole('textbox', { name: 'Command 2' }) as HTMLInputElement
  fireEvent.keyDown(second, { key: 'ArrowUp', altKey: true })
  flush()
  expect(change).toHaveBeenLastCalledWith(['/say b', '/say a'], {
    previous: ['/say a', '/say b'],
    origins: [1, 0]
  })
  const first = screen.getByRole('textbox', { name: 'Command 1' })
  fireEvent.input(first, { target: { value: '/say c' } })
  fireEvent.keyDown(first, { key: 'Enter' })
  flush()
  expect(change).toHaveBeenLastCalledWith(['/say c', '/say a'], { previous: ['/say b', '/say a'] })
  expect(screen.getAllByRole('textbox')).toHaveLength(3)
  fireEvent.blur(screen.getByRole('textbox', { name: 'Command 2' }))
  flush()
  expect(value()).toEqual(['/say c', '/say a'])
})

it('moves a string list row by its grip with Space and the arrows', async () => {
  const [value, setValue] = createSignal(['/say a', '/say b', '/say c'])
  const change = vi.fn((next: string[]) => setValue(next))
  render(() => <StringListEditor itemLabel="Command" value={value()} onValueChange={change} />)
  expect(screen.getByRole('list', { name: 'Command list' })).toBeTruthy()
  const grip = screen.getByRole('button', { name: 'Move command 1' })
  grip.focus()
  fireEvent.keyDown(grip, { key: ' ' })
  fireEvent.keyDown(grip, { key: 'End' })
  await Promise.resolve()
  flush()
  expect(change).not.toHaveBeenCalled()
  fireEvent.keyDown(grip, { key: ' ' })
  await Promise.resolve()
  flush()
  expect(change).toHaveBeenLastCalledWith(['/say b', '/say c', '/say a'], {
    previous: ['/say a', '/say b', '/say c'],
    origins: [1, 2, 0]
  })
  await Promise.resolve()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move command 3' }))
})

it('renders issues with locations, row selection and fixes, or an empty state', () => {
  const select = vi.fn(),
    fix = vi.fn()
  const view = render(() => (
    <IssueList
      ariaLabel="Problems"
      items={[
        {
          id: '1',
          severity: 'error',
          message: 'Missing pool',
          location: 'demo:start',
          onSelect: select,
          actionLabel: 'Create pool',
          onAction: fix
        }
      ]}
    />
  ))
  fireEvent.click(screen.getByRole('button', { name: 'Missing pool' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create pool' }))
  expect(select).toHaveBeenCalledOnce()
  expect(fix).toHaveBeenCalledOnce()
  view.unmount()
  render(() => <IssueList ariaLabel="Problems" items={[]} emptyTitle="No problems" />)
  expect(screen.getByText('No problems')).toBeTruthy()
})

it('lays out linked nodes in columns from their nearest root, including cycles and islands', () => {
  const placed = layoutNodeMap(
    [
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B' },
      { id: 'c', label: 'C' },
      { id: 'd', label: 'D' }
    ],
    [
      { id: '1', from: 'a', to: 'b' },
      { id: '2', from: 'b', to: 'c' },
      { id: '3', from: 'c', to: 'a' },
      { id: '4', from: 'x', to: 'd' }
    ]
  )
  const depth = Object.fromEntries(placed.map(node => [node.id, node.depth]))
  expect(depth).toEqual({ a: 0, b: 1, c: 2, d: 0 })
  expect(placed.find(node => node.id === 'd')!.y).toBeGreaterThan(
    placed.find(node => node.id === 'a')!.y
  )
})

it('samples gradients between stops in sRGB, including alpha', () => {
  const stops = [
    { id: 'a', position: 0, color: '#000000ff' },
    { id: 'b', position: 1, color: '#ffffff00' }
  ]
  expect(sampleGradient(stops, 0.5)).toBe('#80808080')
  expect(sampleGradient(stops, -1)).toBe('#000000ff')
})

it('interpolates preview color independently of opacity like a newly inserted stop', () => {
  const change = vi.fn()
  const stops = [
    { id: 'a', position: 0, color: '#000000ff' },
    { id: 'b', position: 1, color: '#ffffff00' }
  ]
  render(() => <GradientEditor stops={stops} onChange={change} />)
  const bar = screen.getByRole('presentation')
  vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 24))
  fireEvent.pointerDown(bar, { button: 0, clientX: 50 })
  expect(change.mock.calls[0]?.[0][2]).toMatchObject({ position: 0.5, color: '#80808080' })
  const ramp = bar.querySelector('div') ?? bar
  expect(ramp.style.backgroundImage).toContain('rgb(255, 255, 255)')
  expect(ramp.style.maskImage).toContain('rgba(0, 0, 0, 0)')
})

it('pans the map only with the pointer that started the gesture', () => {
  render(() => <NodeMap ariaLabel="Scenes" nodes={[{ id: 'one', label: 'One' }]} edges={[]} />)
  const map = screen.getByRole('group', { name: 'Scenes' })
  map.setPointerCapture = vi.fn()
  const layer = map.firstElementChild as HTMLElement
  const start = layer.style.transform
  fireEvent.pointerDown(map, { button: 0, pointerId: 1, clientX: 10, clientY: 20 })
  const card = screen.getByText('One')
  fireEvent.pointerDown(card, { button: 0, pointerId: 2, clientX: 90, clientY: 30 })
  fireEvent.pointerMove(card, { pointerId: 2, clientX: 100, clientY: 30 })
  fireEvent.pointerUp(card, { pointerId: 2 })
  flush()
  expect.soft(layer.style.transform).toBe(start)
  fireEvent.pointerMove(map, { pointerId: 1, clientX: 20, clientY: 20 })
  flush()
  expect(layer.style.transform).not.toBe(start)
  fireEvent.pointerUp(map, { pointerId: 1 })
})

it.each(['Enter', 'Escape'])('leaves composing %s to the input method', key => {
  const change = vi.fn()
  render(() => <StringListEditor itemLabel="Command" value={['one']} onValueChange={change} />)
  const input = screen.getByRole('textbox') as HTMLInputElement
  input.focus()
  fireEvent.input(input, { target: { value: 'draft' } })
  flush()
  const allowed = fireEvent.keyDown(input, { key, isComposing: true })
  flush()
  expect(allowed).toBe(true)
  expect(change).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(input)
  expect(input.value).toBe('draft')
})
