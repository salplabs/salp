import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { Combobox } from './controls'
import { ContextMenu, Dialog, Menu, Popover, Tooltip } from './overlays'
import { Button, IconButton } from './button'
import { Card } from './card'
import { ToolbarButton } from './toolbar'

const viewport = { width: 1024, height: 768 }
const popup = { width: 240, height: 120 }
const bounds = new Map<string, DOMRect>()
const rect = (x: number, y: number, width: number, height: number) =>
  new DOMRect(x, y, width, height)

function installLayout() {
  vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(viewport.width)
  vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(viewport.height)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this === document.documentElement) return rect(0, 0, viewport.width, viewport.height)
    if (this.classList.contains('salp-dialog')) return rect(300, 100, 400, 480)
    if (
      this.hasAttribute('data-popper-positioner') ||
      this.matches('[data-slot$="-content"][popover]')
    )
      return rect(0, 0, popup.width, popup.height)
    return bounds.get(this.getAttribute('aria-label') ?? this.textContent ?? '') ?? rect(0, 0, 0, 0)
  })
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.getBoundingClientRect().width
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.getBoundingClientRect().height
  })
  vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.parentElement?.closest('.salp-dialog') ?? document.body
  })
}

afterEach(() => {
  bounds.clear()
  vi.restoreAllMocks()
})

async function position(content: HTMLElement) {
  const wrapper = content.closest<HTMLElement>('[data-popper-positioner]')
  if (!wrapper) {
    await waitFor(() => expect(content.style.left).toMatch(/px$/))
    return {
      x: Number.parseFloat(content.style.left),
      y: Number.parseFloat(content.style.top),
      wrapper: content
    }
  }
  await waitFor(() => expect(wrapper.style.transform).toMatch(/^translate3d\(/))
  const [x, y] = wrapper.style.transform.match(/-?\d+(?:\.\d+)?(?=px)/g)!.map(Number)
  return { x: x!, y: y!, wrapper }
}

describe('floating overlay positioning', () => {
  it('keeps separate popover instances bound to the clicked trigger', async () => {
    installLayout()
    bounds.set('Top options', rect(120, 80, 100, 32))
    bounds.set('Lower options', rect(120, 400, 100, 32))
    render(() => {
      const [top, setTop] = createSignal(false)
      const [lower, setLower] = createSignal(false)
      return (
        <>
          <Card title="Actions">
            <div>
              <Popover open={top()} onOpenChange={setTop} title="Top preview" trigger="Top options">
                Top
              </Popover>
            </div>
          </Card>
          <Card title="More actions">
            <div>
              <Popover
                open={lower()}
                onOpenChange={setLower}
                title="Lower preview"
                trigger="Lower options"
              >
                Lower
              </Popover>
            </div>
          </Card>
        </>
      )
    })
    fireEvent.click(screen.getByRole('button', { name: 'Top options' }))
    flush()
    expect(screen.queryByRole('dialog', { name: 'Lower preview' })).toBeNull()
    const top = await screen.findByRole('dialog', { name: 'Top preview' })
    expect(await position(top)).toMatchObject({ x: 120, y: 118 })
    fireEvent.keyDown(top, { key: 'Escape' })
    flush()
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Top preview' })).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Lower options' }))
    flush()
    const lower = await screen.findByRole('dialog', { name: 'Lower preview' })
    expect(screen.queryByRole('dialog', { name: 'Top preview' })).toBeNull()
    expect(await position(lower)).toMatchObject({ x: 120, y: 438 })
  })

  it('positions an already-open custom trigger after presentation replacement', async () => {
    installLayout()
    bounds.set('File actions', rect(230, 52, 24, 24))
    const mount = () =>
      render(() => (
        <Popover
          open
          onOpenChange={() => {}}
          title="Retained menu"
          renderTrigger={attributes => (
            <IconButton {...attributes} icon="file" label="File actions" />
          )}
        >
          <button>Apply</button>
        </Popover>
      ))
    const first = mount()
    expect(
      await position(await screen.findByRole('dialog', { name: 'Retained menu' }))
    ).toMatchObject({ x: 230, y: 82 })
    first.unmount()
    mount()
    expect(
      await position(await screen.findByRole('dialog', { name: 'Retained menu' }))
    ).toMatchObject({ x: 230, y: 82 })
  })

  it('anchors custom button triggers to their own geometry and repositions after scrolling', async () => {
    installLayout()
    bounds.set('Options', rect(200, 100, 100, 32))
    const result = render(() => {
      const [open, setOpen] = createSignal(false)
      return (
        <Popover
          open={open()}
          onOpenChange={setOpen}
          title="Preview"
          renderTrigger={attributes => <Button {...attributes}>Options</Button>}
        >
          <button>Apply</button>
        </Popover>
      )
    })
    fireEvent.click(result.getByRole('button', { name: 'Options' }))
    flush()
    const content = await screen.findByRole('dialog', { name: 'Preview' })
    expect(await position(content)).toMatchObject({ x: 200, y: 138 })
    // ui-sdk re-reads the anchor on its own layout checks, which jsdom never runs; scroll
    // repositioning is checked in a browser.
  })

  it('flips and slides popovers and menus within the bottom-right viewport boundary', async () => {
    installLayout()
    bounds.set('Edge options', rect(980, 740, 32, 24))
    const result = render(() => {
      const [open, setOpen] = createSignal(false)
      return (
        <Popover open={open()} onOpenChange={setOpen} title="Edge preview" trigger="Edge options">
          <button>Apply</button>
        </Popover>
      )
    })
    fireEvent.click(result.getByRole('button', { name: 'Edge options' }))
    flush()
    const content = await screen.findByRole('dialog', { name: 'Edge preview' })
    const first = await position(content)
    expect(first.x).toBeGreaterThanOrEqual(8)
    expect(first.x + popup.width).toBeLessThanOrEqual(viewport.width - 8)
    expect(first.y + popup.height).toBeLessThanOrEqual(740 - 6)
    expect(
      first.wrapper.style.getPropertyValue('--available-width') || first.wrapper.style.maxWidth
    ).not.toBe('')
    expect(
      first.wrapper.style.getPropertyValue('--available-height') || first.wrapper.style.maxHeight
    ).not.toBe('')
    result.unmount()
    render(() => <Menu label="Edge menu" groups={[[{ id: 'open', label: 'Open' }]]} />)
    bounds.set('Edge menu', rect(980, 740, 32, 24))
    const trigger = screen.getByRole('button', { name: 'Edge menu' })
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    fireEvent.keyUp(trigger, { key: 'ArrowDown' })
    flush()
    const menu = await screen.findByRole('menu')
    const second = await position(menu)
    expect(second.x + popup.width).toBeLessThanOrEqual(viewport.width - 8)
    expect(second.y + popup.height).toBeLessThanOrEqual(740 - 4)
  })

  it('opens upward at the bottom edge although its height is limited to the room it has', async () => {
    installLayout()
    // Like the browser, which limits the popup to the height that its styles read.
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      const limit = Number.parseFloat(this.style.getPropertyValue('--available-height'))
      return Math.min(300, limit || 300)
    })
    bounds.set('Low menu', rect(40, 690, 80, 24))
    render(() => <Menu label="Low menu" groups={[[{ id: 'open', label: 'Open' }]]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Low menu' }))
    flush()
    const menu = await screen.findByRole('menu')
    expect(await position(menu)).toMatchObject({ y: 690 - 4 - 300 })
  })

  it('places a combobox inside a dialog below its whole control while keeping it in the dialog', async () => {
    installLayout()
    render(() => (
      <Dialog open onOpenChange={() => {}} title="Resource settings">
        <Combobox
          ariaLabel="Search resources"
          value="entity"
          query=""
          onValueChange={() => {}}
          onQueryChange={() => {}}
          options={[
            { value: 'entity', label: 'Entity' },
            { value: 'block', label: 'Block' }
          ]}
        />
      </Dialog>
    ))
    flush()
    const dialog = await screen.findByRole('dialog', { name: 'Resource settings' })
    const input = screen.getByRole('combobox', { name: 'Search resources' })
    // The popup anchors to the field's whole control, including its buttons.
    const control = input.closest<HTMLElement>('.salp-combobox-control')!
    control.setAttribute('aria-label', 'Resource control')
    bounds.set('Resource control', rect(400, 280, 220, 32))
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    flush()
    const option = await screen.findByRole('option', { name: 'Block' })
    const content = option.closest<HTMLElement>('.salp-select-content')!
    // Top-layer popups use viewport coordinates, whatever the dialog's containing block.
    const nested = await position(content)
    expect(dialog.contains(content)).toBe(true)
    expect(content.closest('[aria-hidden="true"]')).toBeNull()
    expect(nested).toMatchObject({ x: 400, y: 316 })
    expect(content.style.getPropertyValue('--anchor-width')).toBe('220px')
  })

  it('respects a composite widget keyboard context anchor and shares styled shortcut keys', async () => {
    installLayout()
    bounds.set('Row', rect(800, 500, 180, 24))
    const result = render(() => (
      <ContextMenu
        ariaLabel="Row commands"
        groups={[[{ id: 'open', label: 'Open', shortcuts: ['Ctrl', 'Enter'] }]]}
      >
        <button
          onKeyDown={event => {
            if (event.key !== 'ContextMenu') return
            event.preventDefault()
            event.currentTarget.dispatchEvent(
              new MouseEvent('contextmenu', {
                bubbles: true,
                cancelable: true,
                clientX: 810,
                clientY: 520
              })
            )
          }}
        >
          Row
        </button>
      </ContextMenu>
    ))
    fireEvent.keyDown(result.getByRole('button', { name: 'Row' }), { key: 'ContextMenu' })
    flush()
    const menu = await screen.findByRole('menu')
    // ui-sdk slides a menu at a point back inside the viewport rather than flipping it.
    const placed = await position(menu)
    expect(placed.y).toBeGreaterThanOrEqual(520)
    expect(placed.y + popup.height).toBeLessThanOrEqual(viewport.height - 8)
    expect(placed.x + popup.width).toBeLessThanOrEqual(viewport.width - 8)
    const keys = menu.querySelectorAll('kbd.salp-kbd')
    expect([...keys].map(kbd => kbd.textContent)).toEqual(['Ctrl+Enter'])
    result.unmount()
    render(() => (
      <Tooltip delay={0} content="Save file" shortcuts={['Ctrl', 'S']}>
        Save
      </Tooltip>
    ))
    flush()
    fireEvent.pointerOver(screen.getByRole('button', { name: 'Save' }), { pointerType: 'mouse' })
    const tooltip = await screen.findByRole('tooltip')
    expect([...tooltip.querySelectorAll('kbd.salp-kbd')].map(kbd => kbd.textContent)).toEqual([
      'Ctrl+S'
    ])
  })
})

it('keeps tooltip and popover anchors on a composed toolbar trigger', async () => {
  installLayout()
  bounds.set('Resource actions', rect(230, 52, 24, 24))
  const view = render(() => {
    const [open, setOpen] = createSignal(false)
    return (
      <Popover
        open={open()}
        onOpenChange={setOpen}
        title="Resource popup"
        renderTrigger={attributes => (
          <ToolbarButton {...attributes} icon="ellipsis" label="Resource actions" />
        )}
      >
        <button>Apply resource</button>
      </Popover>
    )
  })
  const button = screen.getByRole('button', { name: 'Resource actions' })
  await settled()
  // ui-sdk shows a popover trigger's tooltip on hover; pressing opens the popover.
  fireEvent.pointerOver(button, { pointerType: 'mouse' })
  const hint = await screen.findByRole('tooltip', {}, { timeout: 1500 })
  await waitFor(() => expect(hint.style.getPropertyValue('--anchor-width')).toBe('24px'))
  fireEvent.click(button)
  flush()
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
  const popup = await screen.findByRole('dialog', { name: 'Resource popup' })
  expect(await position(popup)).toMatchObject({ x: 230, y: 82 })
  expect(screen.getByRole('button', { name: 'Resource actions' })).toBe(button)
  view.unmount()
})
