import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { settled as settle } from '../test/settled'
import { createSignal, flush, Show } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { CardGrid, type CardGridScroll } from './card-grid'
import { MediaCard, MediaThumb } from './media-card'

const items = Array.from({ length: 10 }, (_, index) => ({
  id: `item-${index}`,
  name: `Item ${index}`
}))

function Grid(props: {
  layout?: 'grid' | 'list'
  virtual?: boolean
  onActivate?: (item: { id: string; name: string }) => void
  focusKey?: string | null
  currentKey?: string | null
  count?: number
}) {
  return (
    <CardGrid
      items={items.slice(0, props.count ?? items.length)}
      itemKey={item => item.id}
      itemDescription={item => `path/${item.id}`}
      itemHint={item => item.name}
      layout={props.layout}
      virtual={props.virtual}
      focusKey={props.focusKey}
      currentKey={props.currentKey}
      ariaLabel="Items"
      onActivate={props.onActivate ?? (() => {})}
    >
      {(item, state) => (
        <MediaCard
          layout={state.layout}
          media={<MediaThumb icon="box" />}
          title={item.name}
          subtitle={item.id}
        />
      )}
    </CardGrid>
  )
}

describe('CardGrid', () => {
  it('is a listbox of options with one tab stop and their positions', async () => {
    render(() => <Grid />)
    await settle()
    const options = screen.getAllByRole('option')
    expect(screen.getByRole('listbox', { name: 'Items' })).toBeTruthy()
    expect(options).toHaveLength(10)
    expect(options.filter(option => option.getAttribute('tabindex') === '0')).toHaveLength(1)
    expect(options[3]!.getAttribute('aria-posinset')).toBe('4')
    expect(options[3]!.getAttribute('aria-setsize')).toBe('10')
    expect(options[3]!.getAttribute('aria-description')).toBe('path/item-3')
    // The full name stays reachable when a narrow card truncates it.
    expect(options[3]!.getAttribute('title')).toBe('Item 3')
  })

  it('moves by card and by row with the arrows, and to the ends with Home and End', async () => {
    render(() => <Grid />)
    await settle()
    const options = () => screen.getAllByRole('option')
    options()[0]!.focus()
    fireEvent.keyDown(options()[0]!, { key: 'ArrowRight' })
    await settle()
    expect(document.activeElement).toBe(options()[1])
    // Without a measured width the grid has four columns.
    fireEvent.keyDown(options()[1]!, { key: 'ArrowDown' })
    await settle()
    expect(document.activeElement).toBe(options()[5])
    fireEvent.keyDown(options()[5]!, { key: 'End' })
    await settle()
    expect(document.activeElement).toBe(options()[7])
    fireEvent.keyDown(options()[7]!, { key: 'End', ctrlKey: true })
    await settle()
    expect(document.activeElement).toBe(options()[9])
    fireEvent.keyDown(options()[9]!, { key: 'Home', ctrlKey: true })
    await settle()
    expect(document.activeElement).toBe(options()[0])
    expect(options()[0]!.getAttribute('aria-selected')).toBe('true')
  })

  it('moves one card at a time in a list', async () => {
    render(() => <Grid layout="list" />)
    await settle()
    const options = () => screen.getAllByRole('option')
    options()[0]!.focus()
    fireEvent.keyDown(options()[0]!, { key: 'ArrowDown' })
    await settle()
    expect(document.activeElement).toBe(options()[1])
  })

  // Enter and Space activate through the native button.
  it('marks the current item apart from the tab stop', async () => {
    const [current, setCurrent] = createSignal<string | null>('item-2')
    render(() => <Grid currentKey={current()} />)
    await settle()
    const options = () => screen.getAllByRole('option')
    expect(options().filter(option => option.getAttribute('aria-current') === 'true')).toEqual([
      options()[2]
    ])
    expect(options()[2]!.getAttribute('aria-selected')).toBe('false')
    setCurrent(null)
    await settle()
    expect(options().some(option => option.hasAttribute('aria-current'))).toBe(false)
  })

  it('activates a card on click', async () => {
    const activate = vi.fn()
    render(() => <Grid onActivate={activate} />)
    await settle()
    fireEvent.click(screen.getAllByRole('option')[2]!)
    expect(activate).toHaveBeenLastCalledWith(items[2])
  })

  it('mounts rows as the document scrolls past a virtual list', async () => {
    const many = Array.from({ length: 500 }, (_, i) => String(i))
    const [virtual, setVirtual] = createSignal(false)
    render(() => (
      <CardGrid
        items={many}
        itemKey={item => item}
        ariaLabel="Many"
        layout="list"
        virtual={virtual()}
        onActivate={() => {}}
      >
        {item => <span>Row {item}</span>}
      </CardGrid>
    ))
    await settle()
    const list = screen.getByRole('listbox')
    setVirtual(true)
    await settle()
    expect(screen.queryByText('Row 300')).toBeNull()
    vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -15000, 300, 25000))
    window.dispatchEvent(new Event('scroll'))
    await settle()
    expect(screen.queryByText('Row 300')).toBeTruthy()
    expect(screen.getAllByRole('option').length).toBeLessThan(100)
  })

  it('mounts a bounded window of a virtual collection, and focuses a requested card', async () => {
    const many = Array.from({ length: 500 }, (_, index) => ({
      id: `n-${index}`,
      name: `N ${index}`
    }))
    render(() => (
      <CardGrid
        items={many}
        itemKey={item => item.id}
        ariaLabel="Many"
        virtual
        focusKey="n-300"
        onActivate={() => {}}
      >
        {item => <span>{item.name}</span>}
      </CardGrid>
    ))
    await settle()
    await new Promise(resolve => setTimeout(resolve, 0))
    const options = screen.getAllByRole('option')
    expect(options.length).toBeLessThan(100)
    expect(document.activeElement?.textContent).toBe('N 300')
  })

  it('keeps the tab stop on a card that still exists when the list shrinks', async () => {
    const [count, setCount] = createSignal(10)
    render(() => <Grid count={count()} />)
    await settle()
    const options = screen.getAllByRole('option')
    options[9]!.focus()
    await settle()
    setCount(3)
    await settle()
    await new Promise(resolve => setTimeout(resolve, 0))
    await settle()
    const left = screen.getAllByRole('option')
    expect(left).toHaveLength(3)
    expect(left.filter(option => option.getAttribute('tabindex') === '0')).toHaveLength(1)
  })
})

describe('CardGrid scroll and focus memory', () => {
  const many = Array.from({ length: 400 }, (_, index) => ({ id: `n-${index}`, name: `N ${index}` }))

  function Scrolled(props: {
    scrollKey: string
    memory: Map<string, CardGridScroll>
    focusKey?: string | null
    count?: number
  }) {
    return (
      <div data-testid="scroller" style={{ 'overflow-y': 'auto', height: '300px' }}>
        <CardGrid
          items={many.slice(0, props.count ?? many.length)}
          itemKey={item => item.id}
          ariaLabel="Many"
          virtual
          focusKey={props.focusKey}
          scrollKey={props.scrollKey}
          scrollFor={key => props.memory.get(key)}
          onScrollChange={(key, scroll) => props.memory.set(key, scroll)}
          onActivate={() => {}}
        >
          {item => <span>{item.name}</span>}
        </CardGrid>
      </div>
    )
  }
  /** jsdom lays nothing out: the scroller is 300px tall and the grid moves with its scroll. */
  const layout = { gridOffset: 0 }
  beforeEach(() => {
    layout.gridOffset = 0
    const rect = (top: number) => ({ top, bottom: top, left: 0, right: 0, width: 0, height: 0 })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      const scroller = this.closest<HTMLElement>('[data-testid="scroller"]')
      if (this.getAttribute('role') !== 'listbox' || !scroller) return rect(0) as DOMRect
      return rect(layout.gridOffset - scroller.scrollTop) as DOMRect
    })
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.dataset.testid === 'scroller' ? 300 : 0
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })
  const scrollTo = (scroller: HTMLElement, top: number) => {
    scroller.scrollTop = top
    fireEvent.scroll(scroller)
  }

  it('remembers the scroll per key and restores it on mount and when the key returns', async () => {
    const memory = new Map<string, CardGridScroll>()
    const [key, setKey] = createSignal('a')
    const [shown, setShown] = createSignal(true)
    render(() => (
      <Show when={shown()}>
        <Scrolled scrollKey={key()} memory={memory} />
      </Show>
    ))
    await settle()
    const scroller = () => screen.getByTestId('scroller')
    scrollTo(scroller(), 1200)
    expect(memory.get('a')).toEqual({ scrollTop: 1200, gridTop: 0 })
    // A key without a memory starts at the top.
    setKey('b')
    await settle()
    expect(scroller().scrollTop).toBe(0)
    scrollTo(scroller(), 300)
    setKey('a')
    await settle()
    expect(scroller().scrollTop).toBe(1200)
    expect(memory.get('b')).toEqual({ scrollTop: 300, gridTop: 0 })
    // Mounted again on a remembered key, such as back from another view.
    setShown(false)
    await settle()
    setShown(true)
    await settle()
    expect(scroller().scrollTop).toBe(1200)
  })

  it('keeps the place in the grid when content above it moved', async () => {
    const memory = new Map([['a', { scrollTop: 900, gridTop: 100 }]])
    // A row above the grid grew by 60px since.
    layout.gridOffset = 160
    render(() => <Scrolled scrollKey="a" memory={memory} />)
    await settle()
    expect(screen.getByTestId('scroller').scrollTop).toBe(960)
  })

  it('restores the scroll before focusing a returning card, and focuses each key once', async () => {
    // Card 100 is on row 25 of four columns, 6100px down: in view at this offset.
    const memory = new Map([['a', { scrollTop: 6050, gridTop: 0 }]])
    const [count, setCount] = createSignal(400)
    render(() => <Scrolled scrollKey="a" memory={memory} focusKey="n-100" count={count()} />)
    await settle()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(screen.getByTestId('scroller').scrollTop).toBe(6050)
    expect(document.activeElement?.textContent).toBe('N 100')
    // The person moves on; a change of items does not pull focus back.
    const next = screen.getByText('N 101').closest<HTMLElement>('[role="option"]')!
    next.focus()
    setCount(399)
    await settle()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(document.activeElement).toBe(next)
  })
})

describe('CardGrid card actions', () => {
  function Actions(props: { pinned: Set<string>; onActivate?: () => void }) {
    const [pinned, setPinned] = createSignal(props.pinned)
    const toggle = (id: string) => {
      const next = new Set(pinned())
      if (!next.delete(id)) next.add(id)
      setPinned(next)
    }
    return (
      <CardGrid
        items={items.slice(0, 3)}
        itemKey={item => item.id}
        ariaLabel="Items"
        onActivate={props.onActivate ?? (() => {})}
        itemAction={item => ({
          icon: pinned().has(item.id) ? 'pin-off' : 'pin',
          label: `${pinned().has(item.id) ? 'Unpin' : 'Pin'} ${item.name}`,
          tooltip: pinned().has(item.id) ? 'Unpin' : 'Pin',
          pressed: pinned().has(item.id),
          onPress: () => toggle(item.id)
        })}
        itemMenu={item => [
          [
            {
              id: 'pin',
              label: pinned().has(item.id) ? 'Unpin' : 'Pin',
              iconName: 'pin',
              onSelect: () => toggle(item.id)
            }
          ]
        ]}
      >
        {item => <span>{item.name}</span>}
      </CardGrid>
    )
  }

  it('offers a pointer toggle outside the tab order that does not choose the card', async () => {
    const activate = vi.fn()
    const view = render(() => <Actions pinned={new Set(['item-1'])} onActivate={activate} />)
    await settle()
    const toggles = [
      ...view.container.querySelectorAll<HTMLElement>('[data-slot="card-action"] button')
    ]
    expect(toggles).toHaveLength(3)
    expect(toggles.every(toggle => toggle.getAttribute('tabindex') === '-1')).toBe(true)
    expect(toggles.every(toggle => toggle.getAttribute('aria-hidden') === 'true')).toBe(true)
    expect(toggles[1]!.getAttribute('aria-pressed')).toBe('true')
    expect(toggles[1]!.getAttribute('aria-label')).toBe('Unpin Item 1')
    // Only the options are named in the listbox.
    expect(screen.queryAllByRole('button')).toHaveLength(0)
    // Pressing it never moves focus to it, so nothing hidden is ever focused.
    expect(fireEvent.pointerDown(toggles[0]!)).toBe(false)
    fireEvent.click(toggles[0]!)
    await settle()
    expect(toggles[0]!.getAttribute('aria-pressed')).toBe('true')
    expect(activate).not.toHaveBeenCalled()
    // Unpressed actions join the shared hover reveal, which also keeps them shown on touch.
    expect(toggles[2]!.closest('[data-slot="card-action"]')!.className).toContain(
      'salp-hover-actions'
    )
    expect(toggles[0]!.closest('[data-slot="card-action"]')!.className).not.toContain(
      'salp-hover-actions'
    )
  })

  it('keeps an open action and its return focus on the same card after insertion', async () => {
    const pin = vi.fn()
    const [cards, setCards] = createSignal(['A', 'B'])
    render(() => (
      <CardGrid
        items={cards()}
        itemKey={item => item}
        ariaLabel="Items"
        onActivate={() => {}}
        virtual
        itemMenu={item => [[{ id: 'pin', label: 'Pin', onSelect: () => pin(item) }]]}
      >
        {item => <span>{item}</span>}
      </CardGrid>
    ))
    await settle()
    fireEvent.contextMenu(screen.getByRole('option', { name: 'B' }))
    flush()
    const menu = await screen.findByRole('menu', { name: 'Items actions' })
    setCards([...Array.from({ length: 300 }, (_, i) => String(i)), 'A', 'B'])
    await settle()
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Pin' }))
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(pin).toHaveBeenCalledExactlyOnceWith('B')
    expect(document.documentElement.scrollTop).toBeGreaterThan(1000)
    document.documentElement.scrollTop = 0
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('option', { name: 'B' }))
    )
  })

  it.each(['keyboard', 'pointer', 'external'])(
    'returns focus to the next card after removal with the menu open (%s)',
    async mode => {
      const [cards, setCards] = createSignal(['A', 'B', 'C'])
      render(() => (
        <CardGrid
          items={cards()}
          itemKey={item => item}
          ariaLabel="Items"
          onActivate={() => {}}
          itemMenu={item => [
            [
              {
                id: 'unpin',
                label: 'Unpin',
                onSelect: () => {
                  setCards(list => list.filter(entry => entry !== item))
                }
              }
            ]
          ]}
        >
          {item => <span>{item}</span>}
        </CardGrid>
      ))
      await settle()
      const card = screen.getByRole('option', { name: 'B' })
      if (mode !== 'keyboard') fireEvent.contextMenu(card)
      else {
        card.focus()
        fireEvent.keyDown(card, { key: 'F10', shiftKey: true })
      }
      flush()
      const menu = await screen.findByRole('menu', { name: 'Items actions' })
      if (mode === 'external') setCards(['A', 'C'])
      else fireEvent.click(within(menu).getByRole('menuitem', { name: 'Unpin' }))
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
      expect(document.activeElement?.textContent).toBe('C')
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' })
      await settle()
      expect(document.activeElement?.textContent).toBe('A')
    }
  )

  it('opens a card’s menu on right-click and from the keyboard', async () => {
    render(() => <Actions pinned={new Set()} />)
    await settle()
    const options = screen.getAllByRole('option')
    fireEvent.contextMenu(options[2]!)
    flush()
    const menu = await screen.findByRole('menu', { name: 'Items actions' })
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Pin' }))
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(screen.getAllByRole('option')[2]))
    // Shift+F10 opens the focused card's menu, which names its state now.
    fireEvent.keyDown(screen.getAllByRole('option')[2]!, { key: 'F10', shiftKey: true })
    flush()
    const again = await screen.findByRole('menu', { name: 'Items actions' })
    expect(within(again).getByRole('menuitem', { name: 'Unpin' })).toBeTruthy()
  })
})

describe('MediaThumb', () => {
  it('shows an image when given one, else its icon', async () => {
    const view = render(() => <MediaThumb icon="box" src="data:image/png;base64,AA==" pixelated />)
    await settle()
    const image = view.container.querySelector('img')!
    expect(image.getAttribute('alt')).toBe('')
    expect(image.className).toContain('pixelated')
  })
})
