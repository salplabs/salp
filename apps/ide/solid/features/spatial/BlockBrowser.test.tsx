import { cleanup, fireEvent, render, waitFor, within } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import type { BlockIconCache } from '../../../app/features/voxel-studio/engine/blockIcons'
import { BlockBrowser, BlockIcon } from './BlockBrowser'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
it('retries an early fallback after catalog invalidation without replacing the thumbnail owner', async () => {
  const capture = OBSERVE!.diagnostics.capture()
  let refresh!: () => void
  let ready = false
  const image = 'data:image/png;base64,YQ=='
  const icon = vi.fn(async () => (ready ? image : null))
  const icons = { icon } as unknown as BlockIconCache
  const block = { name: 'minecraft:stone', states: {}, version: 1 }
  const view = render(() => {
    const [revision, setRevision] = createSignal(0)
    refresh = () => setRevision(value => value + 1)
    return <BlockIcon block={block} icons={icons} revision={revision()} />
  })
  try {
    const host = view.container.firstElementChild
    await waitFor(() => {
      flush()
      expect(icon).toHaveBeenCalledOnce()
      expect(view.container.querySelector('img')).toBeNull()
    })
    ready = true
    refresh()
    await waitFor(() => {
      flush()
      expect(view.container.querySelector('img')?.getAttribute('src')).toBe(image)
    })
    expect(view.container.firstElementChild).toBe(host)
    expect(icon).toHaveBeenCalledTimes(2)
    expect(
      capture.events.filter(event => /STRICT_READ|REACTIVE_WRITE|PRIMITIVE_IN/.test(event.code))
    ).toEqual([])
  } finally {
    capture.stop()
  }
})

it('uses one controlled inventory tab selection for categories and keyboard filtering', () => {
  const choose = vi.fn()
  const icons = { icon: vi.fn(async () => null) } as unknown as BlockIconCache
  const view = render(() => (
    <BlockBrowser
      library={null}
      used={[]}
      recent={[]}
      active={null}
      icons={icons}
      usedLabel="Used blocks"
      onChoose={choose}
    />
  ))
  const all = view.getByRole('tab', { name: 'All' })
  const building = view.getByRole('tab', { name: 'Building' })
  const nature = view.getByRole('tab', { name: 'Nature' })
  const panel = view.getByRole('tabpanel')
  expect(all.getAttribute('aria-selected')).toBe('true')
  expect(all.getAttribute('aria-controls')).toBe(panel.id)
  all.focus()
  fireEvent.keyDown(all, { key: 'ArrowRight' })
  flush()
  expect(building.getAttribute('aria-selected')).toBe('true')
  expect(document.activeElement).toBe(building)
  expect(panel.getAttribute('aria-labelledby')).toBe(building.id)
  fireEvent.click(nature)
  flush()
  expect(nature.getAttribute('aria-selected')).toBe('true')
  expect(panel.getAttribute('aria-labelledby')).toBe(nature.id)
  expect(choose).not.toHaveBeenCalled()
})

it('offers recent, used and all blocks as grids with one tab stop each, marking the active block', async () => {
  const choose = vi.fn()
  const icons = { icon: vi.fn(async () => null) } as unknown as BlockIconCache
  const stone = { name: 'minecraft:stone', states: {}, version: 1 }
  const dirt = { name: 'minecraft:dirt', states: {}, version: 1 }
  const view = render(() => (
    <div style={{ height: '400px', overflow: 'auto' }}>
      <BlockBrowser
        library={null}
        used={[stone, dirt]}
        recent={[dirt]}
        active={stone}
        icons={icons}
        usedLabel="Nearby"
        onChoose={choose}
      />
    </div>
  ))
  await Promise.resolve()
  flush()
  const recent = view.getByRole('listbox', { name: 'Recent' })
  const nearby = view.getByRole('listbox', { name: 'Nearby' })
  const all = view.getByRole('listbox', { name: 'All blocks' })
  for (const grid of [recent, nearby, all]) {
    const options = within(grid).getAllByRole('option')
    expect(options.filter(option => option.getAttribute('tabindex') === '0')).toHaveLength(1)
  }
  // Every starter block is listed at once, without paging.
  expect(view.queryByRole('button', { name: /Show more/ })).toBeNull()
  const current = within(all)
    .getAllByRole('option')
    .filter(option => option.getAttribute('aria-current') === 'true')
  expect(current.map(option => option.getAttribute('aria-description'))).toEqual([
    'minecraft:stone'
  ])
  // Narrow cards truncate the name; the hover hint keeps the full identifier.
  expect(current.map(option => option.getAttribute('title'))).toEqual(['minecraft:stone'])
  const options = within(nearby).getAllByRole('option')
  options[0]!.focus()
  fireEvent.keyDown(options[0]!, { key: 'ArrowRight' })
  flush()
  expect(document.activeElement).toBe(options[1])
  fireEvent.click(options[1]!)
  expect(choose.mock.calls.map(([block]) => block.name)).toEqual(['minecraft:dirt'])
})

it('keeps the card, the focus and the scroll position of every block that an edit leaves alone', async () => {
  const block = (name: string) => ({ name: `minecraft:${name}`, states: {}, version: 1 })
  const [used, setUsed] = createSignal([block('stone'), block('dirt')])
  const icons = { icon: vi.fn(async () => null) } as unknown as BlockIconCache
  const view = render(() => (
    <div data-testid="scroller" style={{ height: '400px', overflow: 'auto' }}>
      <BlockBrowser
        library={null}
        used={used()}
        recent={[]}
        active={null}
        icons={icons}
        usedLabel="Nearby"
        onChoose={() => {}}
      />
    </div>
  ))
  await Promise.resolve()
  flush()
  const scroller = view.getByTestId('scroller')
  scroller.scrollTop = 40
  /** The cards by block, with what is in them. */
  const cards = (label: string) =>
    new Map(
      within(view.getByRole('listbox', { name: label }))
        .getAllByRole('option')
        .map(card => [card.getAttribute('aria-description'), [card, card.firstElementChild]])
    )
  const nearby = cards('Nearby')
  const all = cards('All blocks')
  const [dirt] = nearby.get('minecraft:dirt')! as HTMLElement[]
  dirt!.focus()
  const drawn = vi.mocked(icons.icon).mock.calls.length

  // Reading the structure again makes new objects, and the block placed most often comes first.
  setUsed([block('dirt'), block('stone'), block('bedrock')])
  await Promise.resolve()
  flush()

  expect([...cards('Nearby').keys()]).toEqual([
    'minecraft:dirt',
    'minecraft:stone',
    'minecraft:bedrock'
  ])
  for (const [label, before] of Object.entries({ Nearby: nearby, 'All blocks': all })) {
    const after = cards(label)
    for (const [name, parts] of before)
      expect(parts.every((part, index) => part === after.get(name)![index])).toBe(true)
  }
  expect(document.activeElement).toBe(dirt)
  expect(scroller.scrollTop).toBe(40)
  // Bedrock, once on its shelf and once among all blocks.
  expect(vi.mocked(icons.icon).mock.calls.length - drawn).toBe(2)
})
