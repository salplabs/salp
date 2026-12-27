import { fireEvent, render } from '@solidjs/testing-library'
import { settled as settle } from '../test/settled'
import { isControlError } from '../test/diagnostics'
import { createSignal, flush, OBSERVE, onSettled } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { Collapsible, CollapsibleCard } from './collapsible'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete (Element.prototype as Partial<Element>).animate
})

describe('Collapsible', () => {
  it('links an uncontrolled native trigger to its named region and preserves drafts after lazy first mount', async () => {
    const capture = OBSERVE!.diagnostics.capture()
    const mounted = vi.fn()
    const disposed = vi.fn()
    const changed = vi.fn()
    function Draft() {
      mounted()
      onSettled(() => disposed)
      return <input aria-label="Identifier" />
    }
    const view = render(() => (
      <Collapsible label="Resource details" description="Optional settings" onOpenChange={changed}>
        <Draft />
      </Collapsible>
    ))
    await settle()
    const trigger = view.getByRole('button', {
      name: 'Resource details',
      description: 'Optional settings'
    })
    expect(mounted).not.toHaveBeenCalled()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(trigger)
    await settle()
    const region = view.getByRole('region', { name: 'Resource details' })
    const input = view.getByRole('textbox', { name: 'Identifier' }) as HTMLInputElement
    expect(trigger.getAttribute('aria-controls')).toBe(region.id)
    expect(region.getAttribute('aria-labelledby')).toBeTruthy()
    input.value = 'draft:entity'
    input.focus()
    fireEvent.click(trigger)
    await settle()
    expect(document.activeElement).toBe(trigger)
    expect(region.hidden).toBe(true)
    expect(view.queryByRole('textbox')).toBeNull()
    expect(disposed).not.toHaveBeenCalled()
    fireEvent.click(trigger)
    await settle()
    expect(view.getByRole('textbox')).toBe(input)
    expect(input.value).toBe('draft:entity')
    expect(mounted).toHaveBeenCalledOnce()
    expect(changed.mock.calls).toEqual([[true], [false], [true]])
    view.unmount()
    expect(disposed).toHaveBeenCalledOnce()
    expect(capture.events.filter(isControlError)).toEqual([])
    capture.stop()
  })

  it('requests controlled changes without changing state itself and never steals unrelated focus', async () => {
    const changed = vi.fn()
    const [open, setOpen] = createSignal(true)
    const view = render(() => (
      <>
        <button>Another action</button>
        <Collapsible label="Details" open={open()} onOpenChange={changed}>
          <input aria-label="Value" />
        </Collapsible>
      </>
    ))
    await settle()
    const trigger = view.getByRole('button', { name: 'Details' })
    fireEvent.click(trigger)
    await settle()
    expect(changed).toHaveBeenCalledExactlyOnceWith(false)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const unrelated = view.getByRole('button', { name: 'Another action' })
    unrelated.focus()
    setOpen(false)
    await settle()
    expect(document.activeElement).toBe(unrelated)
    setOpen(true)
    await settle()
    expect(document.activeElement).toBe(unrelated)
  })

  it('can eagerly retain hidden content or release it after closing', async () => {
    const [open, setOpen] = createSignal(false)
    const disposed = vi.fn()
    function Content() {
      onSettled(() => disposed)
      return <input aria-label="Advanced value" />
    }
    const view = render(() => (
      <Collapsible label="Advanced" open={open()} keepMounted={false} lazyMount={false}>
        <Content />
      </Collapsible>
    ))
    await settle()
    expect(view.container.querySelector('input')).not.toBeNull()
    expect(disposed).not.toHaveBeenCalled()
    expect(view.queryByRole('textbox')).toBeNull()
    setOpen(true)
    await settle()
    expect(view.getByRole('textbox')).toBeDefined()
    setOpen(false)
    await settle()
    expect(view.container.querySelector('input')).toBeNull()
    expect(disposed).toHaveBeenCalled()
  })

  it('presents an initially open region at its settled height so a parent morph measures it once', async () => {
    const animate = vi.fn()
    Object.defineProperty(Element.prototype, 'animate', { configurable: true, value: animate })
    const view = render(() => (
      <CollapsibleCard title="Agent changes" defaultOpen>
        <p>Three files</p>
      </CollapsibleCard>
    ))
    await settle()
    const region = view.getByRole('region')
    expect(animate).not.toHaveBeenCalled()
    expect(region.hidden).toBe(false)
    expect(region.style.height).toBe('')
    view.unmount()
  })

  it('animates its height with CSS from the measured panel size and keeps one region while reopened', async () => {
    const [open, setOpen] = createSignal(false)
    const view = render(() => (
      <Collapsible label="Animated details" open={open()}>
        <input aria-label="Animated draft" />
      </Collapsible>
    ))
    await settle()
    setOpen(true)
    await settle()
    const input = view.getByRole('textbox')
    const region = view.getByRole('region')
    expect(region.classList.contains('h-(--collapsible-panel-height)')).toBe(true)
    expect(region.classList.contains('data-ending-style:h-0')).toBe(true)
    setOpen(false)
    await settle()
    setOpen(true)
    await settle()
    expect(view.getByRole('region')).toBe(region)
    expect(view.getByRole('textbox')).toBe(input)
    expect(region.hidden).toBe(false)
    view.unmount()
    expect(view.container.childElementCount).toBe(0)
  })

  it('settles without playback when reduced motion is requested', async () => {
    const animate = vi.fn()
    Object.defineProperty(Element.prototype, 'animate', { configurable: true, value: animate })
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const [open, setOpen] = createSignal(false)
    const view = render(() => (
      <Collapsible label="Quiet details" open={open()}>
        <input aria-label="Quiet draft" />
      </Collapsible>
    ))
    await settle()
    setOpen(true)
    await settle()
    setOpen(false)
    await settle()
    expect(view.container.querySelector<HTMLElement>('[role="region"]')!.hidden).toBe(true)
    expect(animate).not.toHaveBeenCalled()
  })
})

it('composes card slots once and keeps enable/actions available independently of the disclosure', async () => {
  const capture = OBSERVE!.diagnostics.capture()
  const mounted = vi.fn()
  function Slot(props: { name: string }) {
    mounted(props.name)
    return <span>{props.name}</span>
  }
  const enabled = vi.fn()
  const changed = vi.fn()
  const [disabled, setDisabled] = createSignal(true)
  const view = render(() => (
    <CollapsibleCard
      title={<Slot name="Components" />}
      description={<Slot name="Optional behavior" />}
      icon="box"
      triggerDisabled={disabled()}
      onOpenChange={changed}
      data-form-section="components"
      density="compact"
      padding="none"
      actions={
        <button aria-label="Enable Components" onClick={enabled}>
          Enable
        </button>
      }
    >
      <input aria-label="Component identifier" />
    </CollapsibleCard>
  ))
  await settle()
  const trigger = view.getByRole('button', { name: 'Components' }) as HTMLButtonElement
  const action = view.getByRole('button', { name: 'Enable Components' })
  // ui-sdk keeps a disabled disclosure focusable.
  expect(trigger.getAttribute('aria-disabled')).toBe('true')
  expect(trigger.contains(action)).toBe(false)
  const indicator = trigger.querySelector('.salp-collapsible-indicator')!
  expect(indicator.querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('chevron-down')
  expect(indicator.classList.contains('order-2')).toBe(true)
  expect(indicator.classList.contains('ms-auto')).toBe(true)
  expect(trigger.classList.contains('self-stretch')).toBe(true)
  const header = view.container.querySelector('.salp-collapsible-header')!
  expect(header.classList.contains('items-stretch')).toBe(true)
  expect(action.parentElement?.classList.contains('ms-auto')).toBe(true)
  expect(trigger.closest('[data-form-section]')?.getAttribute('data-form-section')).toBe(
    'components'
  )
  fireEvent.click(view.container.querySelector('.salp-collapsible-header')!)
  expect(changed).not.toHaveBeenCalled()
  fireEvent.click(action)
  expect(enabled).toHaveBeenCalledOnce()
  expect(changed).not.toHaveBeenCalled()
  fireEvent.click(trigger)
  expect(changed).not.toHaveBeenCalled()
  setDisabled(false)
  await settle()
  fireEvent.click(trigger)
  await settle()
  expect(view.getByRole('textbox')).toBeDefined()
  expect(mounted.mock.calls.flat().sort()).toEqual(['Components', 'Optional behavior'])
  expect(view.container.querySelector('.salp-collapsible-card')).not.toBeNull()
  expect(
    view.container.querySelector('.salp-collapsible-body')!.classList.contains('border-t')
  ).toBe(true)
  expect(view.container.querySelector('.salp-collapsible-body')!.classList.contains('p-0')).toBe(
    true
  )
  expect(view.container.querySelector('.salp-collapsible-body')!.classList.contains('p-4')).toBe(
    false
  )
  fireEvent.click(trigger)
  await settle()
  expect(
    capture.events.filter(event => /STRICT_READ_UNTRACKED|NO_OWNER_EFFECT/.test(event.code))
  ).toEqual([])
  capture.stop()
})

// Header insets surround a comfortably padded target; sibling controls keep
// their own hit area instead of growing or repainting with the disclosure.
it.each(['compact', 'comfortable'] as const)(
  'keeps inset geometry and control height invariant across %s card states',
  density => {
    const view = render(() => (
      <CollapsibleCard title="Review" density={density} actions={<button>Keep changes</button>}>
        <p>Changed files</p>
      </CollapsibleCard>
    ))
    const trigger = view.getByRole('button', { name: 'Review' })
    const header = trigger.parentElement!
    const actions = view.getByRole('button', { name: 'Keep changes' }).parentElement!
    const positivePadding = (element: Element, axis: string) =>
      [...element.classList].some(
        token => token.startsWith(`${axis}-`) && Number(token.slice(axis.length + 1)) > 0
      )
    const card = header.parentElement!
    const geometry = {
      card: card.className,
      header: header.className,
      trigger: trigger.className,
      actions: actions.className
    }
    expect(card.classList.contains('rounded-[var(--salp-collapsible-radius)]')).toBe(true)
    expect(header.classList.contains('p-[var(--salp-collapsible-inset)]')).toBe(true)
    expect(
      [...header.classList].some(token =>
        /^\[--salp-collapsible-inset:0\.[1-9][0-9]*rem\]$/.test(token)
      )
    ).toBe(true)
    expect(positivePadding(trigger, 'px')).toBe(true)
    expect(positivePadding(trigger, 'py')).toBe(true)
    expect(trigger.classList.contains('flex-1')).toBe(true)
    expect(
      trigger.classList.contains(
        'rounded-[max(0px,calc(var(--salp-collapsible-radius)_-_var(--salp-collapsible-inset)))]'
      )
    ).toBe(true)
    expect([...trigger.classList].some(token => /^min-h-[1-9][0-9]*$/.test(token))).toBe(true)
    expect(actions.classList.contains('items-center')).toBe(true)
    expect(positivePadding(actions, 'py')).toBe(false)
    expect(trigger.contains(actions)).toBe(false)
    for (const expanded of ['true', 'false']) {
      fireEvent.click(trigger)
      flush()
      trigger.focus()
      fireEvent.pointerOver(trigger)
      expect(trigger.getAttribute('aria-expanded')).toBe(expanded)
      expect({
        card: card.className,
        header: header.className,
        trigger: trigger.className,
        actions: actions.className
      }).toEqual(geometry)
    }
    view.unmount()
  }
)
